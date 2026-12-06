/**
 * Accessible status strings for the status region (Requirement 10.4): scenario
 * changes, route availability, endpoint selection, analysis updates, and
 * critical errors.
 *
 * Every function is pure and returns plain text suitable for a live region.
 * Distances are meters taken from `ROAD.length_m`; no travel time, speed, or
 * road name is ever mentioned because the graph has none.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { IsolationDiagnosis, NoRouteResult, RouteOutcome, RouteResult } from "../analysis/analysisTypes";
import { isNoRouteResult } from "../analysis/analysisTypes";
import type { LiveKpis } from "../analysis/fragmentationKpis";
import { DETOUR_THRESHOLD_M } from "../analysis/routeImpact";
import { landmarkLabelOr } from "../data/ashevilleLandmarks";
import type { GraphRecoveryAction } from "../data/graphQueryError";
import type { ScenarioSummary } from "../scenario/scenarioController";
import { SEVERITY_MAX, SEVERITY_MIN } from "../scenario/scenarioTypes";
import type { GuidedStage, UserFacingError } from "./appState";

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const NUMBER_LOCALE = "en-US";

/** `1,234 meters`, one decimal only when the value is not whole. */
export function formatMeters(meters: number): string {
  const text = meters.toLocaleString(NUMBER_LOCALE, { maximumFractionDigits: 1 });
  return `${text} ${meters === 1 ? "meter" : "meters"}`;
}

function plural(count: number, singular: string, pluralForm: string = `${singular}s`): string {
  return `${count.toLocaleString(NUMBER_LOCALE)} ${count === 1 ? singular : pluralForm}`;
}

function formatParameter(value: number): string {
  return value.toLocaleString(NUMBER_LOCALE, { maximumFractionDigits: 2 });
}

// ---------------------------------------------------------------------------
// Scenario
// ---------------------------------------------------------------------------

/**
 * Announces an applied scenario change with the preset name or `Custom`, the
 * severity, and the two other classification parameters.
 */
export function scenarioChangedAnnouncement(summary: ScenarioSummary, clearedAnnotations = false): string {
  const parts = [
    `Scenario changed to ${summary.activeLabel}: surge severity ${formatParameter(summary.severity)} of ${SEVERITY_MAX}`,
    `node intensity ${formatParameter(summary.nodeIntensity)}, road intensity ${formatParameter(summary.roadIntensity)}.`,
  ];
  let text = parts.join(", ");
  if (summary.activePresetId === "custom" && summary.resetPreset !== null) {
    text += ` Reset option: ${summary.resetPreset.name}.`;
  }
  if (clearedAnnotations) text += " Route and isolation annotations cleared.";
  text += " Recalculating metrics and routes.";
  return text;
}

/** Message for a surge severity outside the documented range (Requirement 4.4). */
export function severityRangeAnnouncement(): string {
  return `Surge severity must be a number from ${SEVERITY_MIN} through ${SEVERITY_MAX}. The previous scenario is unchanged.`;
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

export function endpointAnnouncement(role: "origin" | "destination", intersectionId: number | null): string {
  const label = role === "origin" ? "Origin" : "Destination";
  return intersectionId === null ? `${label} cleared.` : `${label} set to ${landmarkLabelOr(intersectionId, `intersection ${intersectionId}`)}.`;
}

export function invalidEndpointAnnouncement(role: "origin" | "destination", intersectionId: unknown): string {
  const label = role === "origin" ? "Origin" : "Destination";
  return `${label} ${String(intersectionId)} is not an intersection in the validated graph. Choose another audited intersection. The previous selection is unchanged.`;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export interface RouteAnnouncementInput {
  readonly originId: number | null;
  readonly destinationId: number | null;
  readonly baselineRoute: RouteOutcome | null;
  readonly floodSafeRoute: RouteOutcome | null;
  readonly diagnosis: IsolationDiagnosis | null;
}

function describeFound(route: RouteResult): string {
  let text = `${formatMeters(route.totalDistanceM)} over ${plural(route.roadCount, "road")}`;
  const frontier = route.frontierRoadOrdinals.length;
  if (frontier > 0) text += `, including ${plural(frontier, "frontier road")} at exposed risk`;
  return text;
}

function noRouteReason(outcome: NoRouteResult): string {
  switch (outcome.reason) {
    case "missing-origin":
      return "Select an origin to compare routes.";
    case "missing-destination":
      return "Select a destination to compare routes.";
    case "unknown-origin":
      return "The origin is not an intersection in the validated graph.";
    case "unknown-destination":
      return "The destination is not an intersection in the validated graph.";
    case "no-route":
      return "No route exists.";
  }
}

function diagnosisSentence(diagnosis: IsolationDiagnosis): string {
  const origin = diagnosis.originReachable
    ? `the origin can reach ${plural(diagnosis.reachableFromOriginCount, "active intersection")}`
    : "the origin is flooded or unknown";
  const destination = diagnosis.destinationReachable ? "the destination is reachable" : "the destination is not reachable";
  const blocking =
    diagnosis.blockingRoads.length === 0
      ? "no blocking roads are listed"
      : `${plural(diagnosis.blockingRoads.length, "blocking road")} listed`;
  return `Isolation diagnosis for scenario revision ${diagnosis.scenarioRevision}: ${origin}, ${destination}, ${blocking}.`;
}

/**
 * Announces route availability: the flood-safe route distance, an explicit
 * no-route result with an isolation summary, or what is missing.
 */
export function routeAvailabilityAnnouncement(input: RouteAnnouncementInput): string {
  const { originId, destinationId, baselineRoute, floodSafeRoute, diagnosis } = input;
  if (originId === null || destinationId === null) {
    return "Select both an origin and a destination to compare routes.";
  }
  if (floodSafeRoute === null || baselineRoute === null) {
    return `Calculating routes from ${landmarkLabelOr(originId, `intersection ${originId}`)} to ${landmarkLabelOr(destinationId, `intersection ${destinationId}`)}.`;
  }

  const baselineText = isNoRouteResult(baselineRoute)
    ? "No baseline route exists."
    : `Baseline route: ${describeFound(baselineRoute)}.`;

  if (!isNoRouteResult(floodSafeRoute)) {
    return `Flood-safe route found from ${originId} to ${destinationId}: ${describeFound(floodSafeRoute)}. ${baselineText}`;
  }
  if (floodSafeRoute.code === "INVALID_ENDPOINT") {
    return `Route unavailable. ${noRouteReason(floodSafeRoute)}`;
  }
  let text = `No flood-safe route from ${originId} to ${destinationId}. ${baselineText}`;
  if (diagnosis !== null) text += ` ${diagnosisSentence(diagnosis)}`;
  return text;
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

/** One-sentence KPI update: flooded intersections, fragmentation, flooded roads. */
export function kpiUpdateAnnouncement(kpis: LiveKpis | null, unavailableReason: string | null): string {
  if (kpis === null) {
    return `Metrics unavailable${unavailableReason === null ? "." : `: ${unavailableReason}`}`;
  }
  return (
    `Metrics updated: ${plural(kpis.floodedIntersections, "flooded intersection")}, ` +
    `fragmentation index ${kpis.fragmentationIndex.toFixed(2)}, ` +
    `${plural(kpis.floodedRoadCount, "flooded road")}.`
  );
}

export function analysisFailedAnnouncement(): string {
  return "Analysis failed for the current scenario. Showing the last valid metrics, marked out of date. Retry the analysis or reload the page.";
}

// ---------------------------------------------------------------------------
// FloodLine (reducer transitions, then selector-driven messages)
//
// Priority convention (the existing `StatusRegion` split): rejected input, failed analysis, and
// critical errors are `assertive`; pending, stale, restore, reset, retry, selection, and
// unavailable-selection notices are `polite`.
// ---------------------------------------------------------------------------

const STAGE_LABELS: Readonly<Record<GuidedStage, string>> = Object.freeze({
  baseline: "Baseline",
  stress: "Stress",
  discover: "Discover",
  decide: "Decide",
});

export function stageLabel(stage: GuidedStage): string {
  return STAGE_LABELS[stage];
}

export function stageAnnouncement(stage: GuidedStage): string {
  return `Guided stage: ${stageLabel(stage)}.`;
}

/** Current-key analysis is outstanding; routes, diagnosis, chokepoints, and impacts are withheld. */
export function analysisPendingAnnouncement(scenarioRevision: number, stressRevision: number): string {
  return `Analysis for scenario revision ${scenarioRevision}, stress revision ${stressRevision} is pending.`;
}

export function intersectionDisabledAnnouncement(
  intersectionId: number,
  disabledCount: number,
  scenarioRevision: number,
  stressRevision: number,
): string {
  return (
    `${landmarkLabelOr(intersectionId, `Intersection ${intersectionId}`)} disabled. ${plural(disabledCount, "intersection")} now disabled. ` +
    analysisPendingAnnouncement(scenarioRevision, stressRevision)
  );
}

export function intersectionRestoredAnnouncement(
  intersectionId: number,
  disabledCount: number,
  scenarioRevision: number,
  stressRevision: number,
): string {
  return (
    `${landmarkLabelOr(intersectionId, `Intersection ${intersectionId}`)} restored. ${plural(disabledCount, "intersection")} still disabled. ` +
    analysisPendingAnnouncement(scenarioRevision, stressRevision)
  );
}

/** An invalid or no-op stress action: the previous disabled set and every result are unchanged. */
export function stressRejectedAnnouncement(message: string): string {
  return `${message} The disabled intersections are unchanged.`;
}

/** Restore-all scope: closures cleared, scenario and endpoints kept. */
export function restoreAllAnnouncement(removedCount: number, scenarioRevision: number, stressRevision: number): string {
  return (
    `Restore all: removed ${plural(removedCount, "disabled intersection")}. ` +
    `The current scenario and endpoints are unchanged. ${analysisPendingAnnouncement(scenarioRevision, stressRevision)}`
  );
}

export function restoreAllEmptyAnnouncement(): string {
  return "Restore all: no disabled intersections were present. Nothing changed.";
}

export interface ResetDemoAnnouncementInput {
  readonly presetName: string;
  readonly removedCount: number;
  /** Names of the demo endpoints that could not be resolved in the loaded graph (`origin`, `destination`). */
  readonly missingEndpoints: readonly string[];
  /** True when the reset changed the analysis key and fresh analysis is scheduled. */
  readonly analysisPending: boolean;
  readonly scenarioRevision: number;
  readonly stressRevision: number;
}

/** Reset-demo scope: preset, endpoints, closures, selection, and `latestResponse`; returns to Baseline. */
export function resetDemoAnnouncement(input: ResetDemoAnnouncementInput): string {
  const endpointText =
    input.missingEndpoints.length === 0
      ? "demo endpoints restored"
      : `the demo ${input.missingEndpoints.join(" and ")} could not be found in this graph and ${input.missingEndpoints.length === 1 ? "is" : "are"} left unset`;
  let text =
    `Reset demo: restored ${input.presetName}, ${endpointText}, cleared ${plural(input.removedCount, "disabled intersection")}, ` +
    "the selected candidate, the selected gauge, and the latest response, and returned to Baseline.";
  if (input.analysisPending) text += ` ${analysisPendingAnnouncement(input.scenarioRevision, input.stressRevision)}`;
  return text;
}

export function candidateSelectedAnnouncement(intersectionId: number | null): string {
  return intersectionId === null ? "Chokepoint candidate selection cleared." : `Chokepoint candidate ${landmarkLabelOr(intersectionId, String(intersectionId))} selected.`;
}

export function candidateUnavailableAnnouncement(intersectionId: number): string {
  return `${landmarkLabelOr(intersectionId, `Intersection ${intersectionId}`)} is not a chokepoint candidate in the current results. The selection is unchanged.`;
}

export function gaugeSelectedAnnouncement(gaugeId: number | null): string {
  return gaugeId === null ? "Gauge selection cleared." : `Gauge ${gaugeId} selected.`;
}

/** A requested gauge, or the selected gauge after a new result, is not in the current ranking. */
export function gaugeUnavailableAnnouncement(gaugeId: number, cleared: boolean): string {
  return cleared
    ? `Gauge ${gaugeId} is unavailable in the current ranking. The gauge selection was cleared.`
    : `Gauge ${gaugeId} is unavailable in the current ranking. The selection is unchanged.`;
}

// ---------------------------------------------------------------------------
// FloodLine selector text (status, stale, unavailable, retry, empty reasons, route impact)
// ---------------------------------------------------------------------------

/** Scenario and stress revision of a result or of the current state. */
export interface RevisionPair {
  readonly scenarioRevision: number;
  readonly stressRevision: number;
}

/** `scenario revision 2, stress revision 1`: both dimensions, always labelled separately. */
export function revisionText(revisions: RevisionPair): string {
  return `scenario revision ${revisions.scenarioRevision}, stress revision ${revisions.stressRevision}`;
}

/** Retained KPI, ranking, and route values belong to an older state than the current one. */
export function analysisStaleAnnouncement(shown: RevisionPair, current: RevisionPair): string {
  return (
    `Values shown are out of date: they were calculated for ${revisionText(shown)}. ` +
    `The current state is ${revisionText(current)}.`
  );
}

/** Retry was requested for the current key; analysis runs again and results stay withheld until it finishes. */
export function analysisRetryAnnouncement(scenarioRevision: number, stressRevision: number): string {
  return `Retrying analysis. ${analysisPendingAnnouncement(scenarioRevision, stressRevision)}`;
}

/** FloodLine cannot be used (graph not ready, failed, or disposed). */
export function floodLineUnavailableAnnouncement(reason: string): string {
  return `FloodLine is unavailable. ${reason}`;
}

export type ChokepointUnavailableKind =
  | "controls-disabled"
  | "pending"
  | "failed"
  | "no-active-lcc"
  | "no-articulation-candidates";

/** Explicit reason for an absent chokepoint list; never a zero or an invented candidate. */
export function chokepointUnavailableReason(kind: ChokepointUnavailableKind, current: RevisionPair | null): string {
  const revisions = current === null ? "" : ` for ${revisionText(current)}`;
  switch (kind) {
    case "controls-disabled":
      return "Chokepoint results are unavailable until the graph has loaded and been validated.";
    case "pending":
      return `Chokepoint results are pending${revisions}.`;
    case "failed":
      return `Chokepoint results are unavailable because analysis failed${revisions}. Retry the analysis or reload the page.`;
    case "no-active-lcc":
      return "No chokepoint candidates: there is no active largest connected component in the current network.";
    case "no-articulation-candidates":
      return "No chokepoint candidates: removing any single intersection leaves the largest connected component connected.";
  }
}

export type GaugeRankingUnavailableKind = "controls-disabled" | "pending" | "failed" | "empty";

/** Explicit reason for an absent gauge ranking. */
export function gaugeRankingUnavailableReason(kind: GaugeRankingUnavailableKind, current: RevisionPair | null): string {
  const revisions = current === null ? "" : ` for ${revisionText(current)}`;
  switch (kind) {
    case "controls-disabled":
      return "Gauge ranking is unavailable until the graph has loaded and been validated.";
    case "pending":
      return `Gauge ranking is pending${revisions}.`;
    case "failed":
      return `Gauge ranking is unavailable because analysis failed${revisions}. Retry the analysis or reload the page.`;
    case "empty":
      return "No flood gauges are ranked for the current result.";
  }
}

/** Result count beside a bounded quick list: every item when few, else `Top 3 of 12`. */
export function resultCountText(shown: number, total: number, noun: string, pluralNoun: string = `${noun}s`): string {
  if (total === 0) return `No ${pluralNoun}.`;
  if (shown >= total) return `${plural(total, noun, pluralNoun)}.`;
  return `Top ${shown} of ${plural(total, noun, pluralNoun)}.`;
}

/** Disclosure label for the complete ordered list: first ten, then the rest. */
export function disclosureText(visible: number, total: number, noun: string, pluralNoun: string = `${noun}s`): string {
  if (total <= visible) return `Showing all ${plural(total, noun, pluralNoun)}.`;
  return `Showing the first ${visible} of ${plural(total, noun, pluralNoun)}. Show all ${total.toLocaleString(NUMBER_LOCALE)} to see the complete ordered list.`;
}

export type StageDisplayStatus = "current" | "complete" | "pending" | "unavailable";

/** `Discover: pending`, plus the prerequisite when the stage is unavailable. */
export function stageStatusText(stage: GuidedStage, status: StageDisplayStatus, prerequisite: string | null): string {
  const base = `${stageLabel(stage)}: ${status}.`;
  return prerequisite === null ? base : `${base} ${prerequisite}`;
}

/** Why the Decide stage has nothing to inspect. */
export function decideUnavailableReason(chokepointReason: string): string {
  return `No chokepoint candidate is available to inspect. ${chokepointReason}`;
}

/** Leading-space stale sentence when the retained values belong to other revisions; empty otherwise. */
function retainedValuesNote(shown: RevisionPair | null, current: RevisionPair): string {
  if (shown === null) return "";
  if (shown.scenarioRevision === current.scenarioRevision && shown.stressRevision === current.stressRevision) return "";
  return ` ${analysisStaleAnnouncement(shown, current)}`;
}

/**
 * Overall FloodLine status. Retained out-of-date values are a separate flag, not a status: any
 * outdated bundle is either `pending` (analysis outstanding) or `failed` (current key failed).
 */
export type FloodLineStatusKind = "unavailable" | "failed" | "pending" | "current";

/** One sentence for the FloodLine status line. `shown` is the revision pair of the retained values, if any. */
export function floodLineStatusText(
  status: FloodLineStatusKind,
  current: RevisionPair | null,
  shown: RevisionPair | null,
): string {
  if (current === null || status === "unavailable") {
    return "FloodLine is unavailable until the graph has loaded and been validated.";
  }
  switch (status) {
    case "current":
      return `Results are current for ${revisionText(current)}.`;
    case "pending":
      return `${analysisPendingAnnouncement(current.scenarioRevision, current.stressRevision)}${retainedValuesNote(shown, current)}`;
    case "failed":
      return (
        `Analysis failed for ${revisionText(current)}. ` +
        (shown === null ? "No metrics are available. " : `Showing the last valid metrics, marked out of date.${retainedValuesNote(shown, current)} `) +
        "Retry the analysis or reload the page."
      );
  }
}

/** The 500-meter detour policy, stated beside every route-aware impact (Requirement 8.8). */
export function detourPolicyText(): string {
  return `Detour policy: a closure counts as a detour when the flood-safe route becomes at least ${DETOUR_THRESHOLD_M} meters longer.`;
}

export interface RouteImpactTextInput {
  readonly label: "hard_cut" | "detour" | "network_bridge" | "no-significant-route-impact" | "unavailable";
  readonly distanceDeltaM: number | null;
  readonly detachedCount: number;
  readonly detachedPercentage: number;
}

/** Plain-language route-aware impact; the label text carries the meaning, never color. */
export function routeImpactText(impact: RouteImpactTextInput | null): string {
  if (impact === null) return "Route impact unavailable: no route-aware result for this candidate.";
  switch (impact.label) {
    case "hard_cut":
      return "Hard cut: closing this intersection leaves no flood-safe route.";
    case "detour":
      return impact.distanceDeltaM === null
        ? "Detour: closing this intersection lengthens the flood-safe route."
        : `Detour: closing this intersection adds ${formatMeters(impact.distanceDeltaM)} to the flood-safe route.`;
    case "network_bridge":
      return `Network bridge: closing this intersection detaches ${plural(impact.detachedCount, "intersection")} (${formatParameter(impact.detachedPercentage)} percent) from the largest connected component.`;
    case "no-significant-route-impact":
      return "No significant route impact: the flood-safe route stays within the detour policy and nothing is detached.";
    case "unavailable":
      return "Route impact unavailable: there is no current flood-safe route.";
  }
}

// ---------------------------------------------------------------------------
// Graph loading and critical errors
// ---------------------------------------------------------------------------

/** Plain-language next step for a recovery action. */
export function recoveryInstruction(recovery: GraphRecoveryAction): string {
  switch (recovery) {
    case "reload":
      return "Reload the page to try again.";
    case "fresh-instance":
      return "Start a fresh graph session to try again.";
    case "retry":
      return "Retry loading the graph.";
    case "none":
      return "No automatic recovery is available.";
  }
}

export function graphReadyAnnouncement(counts: {
  readonly intersections: number;
  readonly gauges: number;
  readonly roads: number;
}): string {
  return (
    `Graph ready: ${plural(counts.intersections, "intersection")}, ${plural(counts.roads, "road")}, ` +
    `${plural(counts.gauges, "flood gauge")}. Scenario controls are enabled.`
  );
}

/** Announces a critical error, including the contract mismatch count and the recovery step. */
export function criticalErrorAnnouncement(error: UserFacingError): string {
  let text = `Critical error: ${error.title}. ${error.message}`;
  if (error.mismatches.length > 0) {
    text += ` ${plural(error.mismatches.length, "data contract mismatch", "data contract mismatches")}.`;
  }
  text += ` ${recoveryInstruction(error.recovery)} Routing and simulation controls are disabled.`;
  return text;
}
