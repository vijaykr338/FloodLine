/**
 * Selectors over `AppState` for the feature panels (design.md, "Derived data
 * is computed by memoized selectors").
 *
 * Selectors are pure and cheap. View models that are expensive to build
 * (`kpiViewModel`) are memoized on the identity of their inputs, so React
 * receives the same object while the inputs are unchanged.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { AnalysisRequest } from "../analysis/analysisCoordinator";
import type { IsolationDiagnosis, NoRouteResult, RouteResult } from "../analysis/analysisTypes";
import { isNoRouteResult } from "../analysis/analysisTypes";
import { buildKpiViewModel } from "../analysis/fragmentationKpis";
import type { KpiViewModel, LiveKpis } from "../analysis/fragmentationKpis";
import type { GaugeRankingRow } from "../analysis/gaugeRanking";
import type { ContractMismatch } from "../data/graphAssetTypes";
import { GRAPH_CONTRACT } from "../data/graphContract";
import type { GraphRecoveryAction } from "../data/graphQueryError";
import { formatIntersectionLabel, getIntersectionLandmark, landmarkLabelOr } from "../data/ashevilleLandmarks";
import type { GraphCounts, IntersectionId } from "../data/graphTypes";
import { summarizeScenario } from "../scenario/scenarioController";
import type { ScenarioSummary } from "../scenario/scenarioController";
import type { ChokepointCandidate } from "../analysis/chokepointDiscovery";
import { DEFAULT_KPI_UNAVAILABLE_REASON } from "../analysis/fragmentationKpis";
import type { RouteAwareImpact, RouteAwareImpactLabel } from "../analysis/routeImpact";
import type { ValidatedGraphSession } from "../data/validatedGraphSession";
import { formatCoordinates } from "../map/mapSelection";
import {
  chokepointUnavailableReason,
  decideUnavailableReason,
  detourPolicyText,
  disclosureText,
  floodLineStatusText,
  formatMeters,
  gaugeRankingUnavailableReason,
  recoveryInstruction,
  resultCountText,
  routeImpactText,
  stageStatusText,
} from "./announcements";
import type { ChokepointUnavailableKind, FloodLineStatusKind, RevisionPair, StageDisplayStatus } from "./announcements";
import { sameFreshnessKey } from "../analysis/freshnessKey";
import { analysisIsOutdated, currentAnalysisKey } from "./appReducer";
import { GUIDED_STAGES, isOperationalPhase } from "./appState";
import type {
  AnnouncementPriority,
  AppPhase,
  AppState,
  FloodLineError,
  GaugeDetailSurface,
  GaugeId,
  GuidedStage,
  UserFacingError,
} from "./appState";

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

/**
 * True only when the graph loaded and passed validation (`GRAPH_READY`) and
 * has not failed since. Scenario, preset, endpoint, and route controls must
 * all be disabled otherwise.
 */
export function controlsEnabled(state: AppState): boolean {
  return isOperationalPhase(state.phase) && state.graph !== null && !state.graph.disposed && state.scenarioState !== null;
}

/** Why controls are disabled, for a visible and screen-reader-readable hint; null when enabled. */
export function controlsDisabledReason(state: AppState): string | null {
  if (controlsEnabled(state)) return null;
  switch (state.phase) {
    case "error":
      return "Controls are disabled because the graph failed to load or validate.";
    case "booting":
    case "hydrating":
    case "validating":
      return "Controls are disabled until the graph has loaded and been validated.";
    default:
      return "Controls are disabled because the graph session is no longer available.";
  }
}

// ---------------------------------------------------------------------------
// Scenario
// ---------------------------------------------------------------------------

export function scenarioSummary(state: AppState): ScenarioSummary | null {
  return state.scenarioState === null ? null : summarizeScenario(state.scenarioState);
}

// ---------------------------------------------------------------------------
// KPIs
// ---------------------------------------------------------------------------

let kpiMemo: {
  readonly kpis: LiveKpis | null;
  readonly previous: LiveKpis | null;
  readonly reason: string | null;
  readonly view: KpiViewModel;
} | null = null;

/** Rows with current value, prior value, and direction; unavailable rows carry a reason. */
export function kpiViewModel(state: AppState): KpiViewModel {
  const { kpis, previousKpis: previous, kpiUnavailableReason: reason } = state;
  if (kpiMemo !== null && kpiMemo.kpis === kpis && kpiMemo.previous === previous && kpiMemo.reason === reason) {
    return kpiMemo.view;
  }
  const view =
    reason === null ? buildKpiViewModel(kpis, previous) : buildKpiViewModel(kpis, previous, reason);
  kpiMemo = { kpis, previous, reason, view };
  return view;
}

/**
 * True when the visible KPIs and ranking belong to an older scenario revision
 * than the current one (a newer analysis is pending, failed, or not started).
 * Routes and diagnosis are cleared on change, so they are never stale.
 */
export function isStale(state: AppState): boolean {
  if (state.analysisKey === null || state.scenario === null) return false;
  return (
    state.analysisKey.scenarioRevision !== state.scenario.revision ||
    state.analysisKey.stressRevision !== state.floodLine.stress.revision
  );
}

// ---------------------------------------------------------------------------
// Routes and diagnosis
// ---------------------------------------------------------------------------

export type RoutesStatus =
  /** One or both endpoints are not selected. */
  | "needs-endpoints"
  /** Both endpoints selected; results for the current scenario are not in yet. */
  | "pending"
  | "ready";

export type RouteSlotView =
  | { readonly status: "found"; readonly route: RouteResult }
  | { readonly status: "no-route"; readonly noRoute: NoRouteResult };

export interface RoutesView {
  readonly status: RoutesStatus;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  /** Scenario revision of the displayed routes; null unless `status` is `ready`. */
  readonly scenarioRevision: number | null;
  readonly baseline: RouteSlotView | null;
  readonly floodSafe: RouteSlotView | null;
  /** True when the flood-safe route is unavailable and the isolation diagnosis must be shown (Requirement 6.5). */
  readonly showDiagnosis: boolean;
  /** Visible endpoint-selection message, if any. */
  readonly endpointError: string | null;
}

function slot(outcome: RouteResult | NoRouteResult | null): RouteSlotView | null {
  if (outcome === null) return null;
  return isNoRouteResult(outcome) ? { status: "no-route", noRoute: outcome } : { status: "found", route: outcome };
}

/** Route comparison view. Route metrics are shown only when they belong to the current scenario and endpoints. */
export function routesView(state: AppState): RoutesView {
  const { originId, destinationId, endpointError } = state;
  const base = { originId, destinationId, endpointError };
  if (originId === null || destinationId === null) {
    return {
      ...base,
      status: "needs-endpoints",
      scenarioRevision: null,
      baseline: null,
      floodSafe: null,
      showDiagnosis: false,
    };
  }
  const key = state.analysisKey;
  const current =
    key !== null &&
    state.scenario !== null &&
    key.scenarioRevision === state.scenario.revision &&
    key.stressRevision === state.floodLine.stress.revision &&
    key.originId === originId &&
    key.destinationId === destinationId &&
    state.baselineRoute !== null &&
    state.floodSafeRoute !== null;
  if (!current || key === null) {
    return { ...base, status: "pending", scenarioRevision: null, baseline: null, floodSafe: null, showDiagnosis: false };
  }
  const floodSafe = slot(state.floodSafeRoute);
  return {
    ...base,
    status: "ready",
    scenarioRevision: key.scenarioRevision,
    baseline: slot(state.baselineRoute),
    floodSafe,
    showDiagnosis: floodSafe !== null && floodSafe.status === "no-route",
  };
}

export type DiagnosisStatus =
  /** The flood-safe route exists or no endpoints are selected: no diagnosis is needed. */
  | "not-needed"
  | "pending"
  | "available"
  /** The flood-safe route is unavailable but no diagnosis was produced (for example an unknown endpoint). */
  | "unavailable";

export interface DiagnosisView {
  readonly status: DiagnosisStatus;
  readonly diagnosis: IsolationDiagnosis | null;
  /** Scenario revision the diagnosis was calculated from (Requirement 7.3). */
  readonly scenarioRevision: number | null;
}

export function diagnosisView(state: AppState): DiagnosisView {
  const routes = routesView(state);
  if (routes.status === "needs-endpoints") return { status: "not-needed", diagnosis: null, scenarioRevision: null };
  if (routes.status === "pending") return { status: "pending", diagnosis: null, scenarioRevision: null };
  const diagnosis = state.diagnosis;
  if (diagnosis !== null) {
    return { status: "available", diagnosis, scenarioRevision: diagnosis.scenarioRevision };
  }
  return routes.showDiagnosis
    ? { status: "unavailable", diagnosis: null, scenarioRevision: routes.scenarioRevision }
    : { status: "not-needed", diagnosis: null, scenarioRevision: routes.scenarioRevision };
}

// ---------------------------------------------------------------------------
// Gauge ranking
// ---------------------------------------------------------------------------

/** Ranking rows in deterministic rank order; the last valid ranking while a newer analysis is pending. */
export function gaugeRankingRows(state: AppState): readonly GaugeRankingRow[] {
  return state.ranking;
}

// ---------------------------------------------------------------------------
// Graph status
// ---------------------------------------------------------------------------

export interface GraphStatusView {
  readonly phase: AppPhase;
  readonly ready: boolean;
  readonly failed: boolean;
  readonly progress: {
    readonly step: string;
    readonly processed: number;
    readonly total: number;
    /** 0 through 1; 0 when `total` is 0. */
    readonly fraction: number;
  } | null;
  /** Loaded entity counts; null until the graph is ready. */
  readonly counts: GraphCounts | null;
  readonly expectedCounts: GraphCounts;
  readonly mismatches: readonly ContractMismatch[];
  readonly error: UserFacingError | null;
  readonly recoveryAction: GraphRecoveryAction | null;
  readonly recoveryMessage: string | null;
  /** Technical diagnostic lines preserved from the failure; empty without one. */
  readonly diagnostics: readonly string[];
  /** Map omissions (Requirement 3.5); null until the graph is ready. */
  readonly mapWarnings: {
    readonly omittedIntersections: number;
    readonly omittedRoads: number;
    readonly omittedGauges: number;
    readonly totalOmitted: number;
  } | null;
}

export function graphStatus(state: AppState): GraphStatusView {
  let counts: GraphCounts | null = null;
  let mapWarnings: GraphStatusView["mapWarnings"] = null;
  const graph = state.graph;
  if (graph !== null && !graph.disposed) {
    try {
      const { intersections, gauges, roads, floods } = graph.inventory;
      counts = { intersections, gauges, roads, floods };
      const warnings = graph.mapWarnings;
      mapWarnings = {
        omittedIntersections: warnings.omittedIntersections,
        omittedRoads: warnings.omittedRoads,
        omittedGauges: warnings.omittedGauges,
        totalOmitted: warnings.totalOmitted,
      };
    } catch {
      // The session was disposed between the check and the read.
    }
  }

  const progress = state.loaderProgress;
  const error = state.error !== null && state.error.kind === "graph-load" ? state.error : null;
  return {
    phase: state.phase,
    ready: isOperationalPhase(state.phase),
    failed: state.phase === "error",
    progress:
      progress === null
        ? null
        : {
            step: progress.step,
            processed: progress.processed,
            total: progress.total,
            fraction: progress.total > 0 ? Math.min(1, Math.max(0, progress.processed / progress.total)) : 0,
          },
    counts,
    expectedCounts: GRAPH_CONTRACT.counts,
    mismatches: error === null ? [] : error.mismatches,
    error,
    recoveryAction: error === null ? null : error.recovery,
    recoveryMessage: error === null ? null : recoveryInstruction(error.recovery),
    diagnostics: error === null ? [] : error.diagnostics,
    mapWarnings,
  };
}

// ---------------------------------------------------------------------------
// Analysis scheduling and status region
// ---------------------------------------------------------------------------

/**
 * True when the app should start an analysis now: the graph is usable, no
 * request is pending, the results do not cover the current revision and
 * endpoints, and the current key has not just failed.
 */
export function needsAnalysis(state: AppState): boolean {
  if (!controlsEnabled(state) || state.pendingAnalysis !== null) return false;
  if (!analysisIsOutdated(state) || state.scenario === null) return false;
  return !sameFreshnessKey(state.failedAnalysisKey, currentAnalysisKey(state));
}

/**
 * The request to give `AnalysisCoordinator.analyze`, or null when no analysis is needed. It carries
 * the stress overlay so the result bundle includes chokepoints and route-aware impacts.
 */
export function analysisRequest(state: AppState): AnalysisRequest | null {
  if (!needsAnalysis(state) || state.scenario === null) return null;
  return {
    overlay: state.scenario,
    stress: state.floodLine.stress,
    originId: state.originId,
    destinationId: state.destinationId,
  };
}

export interface StatusMessage {
  readonly message: string;
  /** Changes with every announcement, so a repeated message is announced again. */
  readonly id: number;
  readonly priority: AnnouncementPriority;
}

export function statusMessage(state: AppState): StatusMessage {
  return { message: state.announcement, id: state.announcementId, priority: state.announcementPriority };
}

// ---------------------------------------------------------------------------
// FloodLine
//
// Pure projections of `AppState` for the FloodLine panel, the map list controls, and the
// intent response generator. They derive nothing the reducer did not accept: a number or label
// is shown only from an accepted result for the current freshness key, otherwise the view
// carries an explicit reason.
// ---------------------------------------------------------------------------

/** Items in the first page of the chokepoint disclosure (the complete list is always available). */
export const CHOKEPOINT_DISCLOSURE_LIMIT = 10;
/** Items in every quick list. */
export const QUICK_LIST_LIMIT = 3;

const COORDINATES_UNAVAILABLE = "coordinates unavailable";

interface Evidence {
  readonly enabled: boolean;
  readonly current: RevisionPair | null;
  /** Revisions of the retained (possibly out-of-date) KPI and ranking values; null before the first result. */
  readonly shown: RevisionPair | null;
  /** The visible bundle does not cover the current key. */
  readonly outdated: boolean;
  /** Analysis for the current key failed and is not retried automatically. */
  readonly failed: boolean;
  /** Analysis for the current key is outstanding or scheduled. */
  readonly pending: boolean;
}

function evidenceOf(state: AppState): Evidence {
  const enabled = controlsEnabled(state);
  const key = currentAnalysisKey(state);
  const current: RevisionPair | null =
    enabled && key !== null ? { scenarioRevision: key.scenarioRevision, stressRevision: key.stressRevision } : null;
  const shown: RevisionPair | null =
    state.analysisKey === null
      ? null
      : { scenarioRevision: state.analysisKey.scenarioRevision, stressRevision: state.analysisKey.stressRevision };
  const outdated = enabled && analysisIsOutdated(state);
  const failed = enabled && key !== null && sameFreshnessKey(state.failedAnalysisKey, key);
  return { enabled, current, shown, outdated, failed, pending: outdated && !failed };
}

/**
 * True when retained results do not cover the current state: scenario revision, stress revision,
 * origin, or destination differ from the accepted `analysisKey`, or the key matches but the
 * route/chokepoint bundle was cleared (a request is pending, scheduled, or failed). False before
 * any result exists, because nothing is retained then.
 */
export function floodLineIsStale(state: AppState): boolean {
  return state.analysisKey !== null && evidenceOf(state).outdated;
}

function chokepointsAreCurrent(state: AppState): boolean {
  const key = currentAnalysisKey(state);
  const candidates = state.floodLine.candidates;
  return controlsEnabled(state) && candidates !== null && !analysisIsOutdated(state) && sameFreshnessKey(candidates.key, key);
}

function chokepointUnavailableKind(state: AppState, evidence: Evidence): ChokepointUnavailableKind | null {
  if (!evidence.enabled) return "controls-disabled";
  if (evidence.failed) return "failed";
  if (evidence.pending || !chokepointsAreCurrent(state)) return "pending";
  const result = state.floodLine.candidates;
  if (result !== null && result.candidates.length === 0) return result.reason ?? "no-articulation-candidates";
  return null;
}

// --- Overall view -----------------------------------------------------------

export interface StageChipView {
  readonly stage: GuidedStage;
  readonly label: string;
  /** 1-based position in the stepper. */
  readonly position: number;
  /** The selected stage: `aria-current="step"`. It stays visible even when its prerequisite is unmet. */
  readonly selected: boolean;
  readonly status: StageDisplayStatus;
  /** Only an `unavailable` stage's action is disabled. */
  readonly disabled: boolean;
  /** Missing prerequisite, stated in words; null when none. */
  readonly prerequisite: string | null;
  /** `Discover: pending.` plus the prerequisite when unavailable, for text and accessible state. */
  readonly text: string;
}

export type FloodLineViewStatus = FloodLineStatusKind;

export interface FloodLineActionAvailability {
  readonly selectStage: boolean;
  readonly disableIntersection: boolean;
  readonly restoreIntersection: boolean;
  readonly restoreAll: boolean;
  readonly resetDemo: boolean;
  readonly selectCandidate: boolean;
  readonly selectGauge: boolean;
  readonly applyIntent: boolean;
  /** Analysis failed for the current key: retry re-arms it. */
  readonly retry: boolean;
  /** Recovery offered with a failure; `reload` is always offered with `retry`. */
  readonly recovery: readonly ("retry" | "reload")[];
}

export interface FloodLineView {
  readonly enabled: boolean;
  readonly disabledReason: string | null;
  readonly stage: GuidedStage;
  /** Stepper chips in the fixed order Baseline, Stress, Discover, Decide. */
  readonly stages: readonly StageChipView[];
  /** Null until a scenario exists. */
  readonly scenarioRevision: number | null;
  readonly stressRevision: number;
  /** Separately labelled badge texts (Requirement 2.2). */
  readonly revisionBadge: { readonly scenario: string; readonly stress: string };
  /** Revisions of the retained KPI/ranking values; null before the first result. */
  readonly shownRevisions: RevisionPair | null;
  readonly originId: number | null;
  readonly destinationId: number | null;
  readonly status: FloodLineViewStatus;
  readonly statusText: string;
  /** Analysis for the current key is outstanding or scheduled. */
  readonly pending: boolean;
  /** `floodLineIsStale`: retained results do not cover the current state. */
  readonly stale: boolean;
  /** `isStale`: retained scenario-wide KPI/ranking values are from another scenario or stress revision. */
  readonly scenarioWideStale: boolean;
  readonly failed: boolean;
  readonly stressCount: number;
  readonly disabledIntersectionIds: readonly number[];
  /** Last rejected, no-op, or fallback FloodLine action. */
  readonly error: FloodLineError | null;
  readonly actions: FloodLineActionAvailability;
}

function stageChips(state: AppState, evidence: Evidence): readonly StageChipView[] {
  const selectedStage = state.floodLine.stage;
  const chokepointKind = chokepointUnavailableKind(state, evidence);
  const chokepointReason =
    chokepointKind === null ? null : chokepointUnavailableReason(chokepointKind, evidence.current);
  const result = state.floodLine.candidates;
  const hasCandidates = chokepointKind === null && result !== null && result.candidates.length > 0;

  const resolve = (stage: GuidedStage): { status: StageDisplayStatus; prerequisite: string | null } => {
    const selected = stage === selectedStage;
    const available: StageDisplayStatus = selected ? "current" : "complete";
    if (!evidence.enabled) {
      return { status: "unavailable", prerequisite: controlsDisabledReason(state) };
    }
    switch (stage) {
      case "baseline":
        return { status: evidence.pending ? "pending" : available, prerequisite: null };
      case "stress":
        return { status: available, prerequisite: null };
      case "discover":
        if (chokepointKind === null || chokepointKind === "no-active-lcc" || chokepointKind === "no-articulation-candidates") {
          // An empty result is an answer: Discover shows the explicit empty reason instead of a list.
          return { status: available, prerequisite: chokepointReason };
        }
        return chokepointKind === "pending"
          ? { status: "pending", prerequisite: chokepointReason }
          : { status: "unavailable", prerequisite: chokepointReason };
      case "decide":
        if (hasCandidates) return { status: available, prerequisite: null };
        if (chokepointKind === "pending") return { status: "pending", prerequisite: chokepointReason };
        return {
          status: "unavailable",
          prerequisite: decideUnavailableReason(chokepointReason ?? chokepointUnavailableReason("pending", evidence.current)),
        };
    }
  };

  return GUIDED_STAGES.map((stage, index): StageChipView => {
    const { status, prerequisite } = resolve(stage);
    return {
      stage,
      label: stage.charAt(0).toUpperCase() + stage.slice(1),
      position: index + 1,
      selected: stage === selectedStage,
      status,
      disabled: status === "unavailable",
      prerequisite,
      text: stageStatusText(stage, status, prerequisite),
    };
  });
}

/** Stage, prerequisites, revisions, pending/stale/failed status, stress count, and available actions. */
export function floodLineView(state: AppState): FloodLineView {
  const evidence = evidenceOf(state);
  const { floodLine } = state;
  const status: FloodLineViewStatus = !evidence.enabled
    ? "unavailable"
    : evidence.failed
      ? "failed"
      : evidence.pending
        ? "pending"
        : "current";
  const stressCount = floodLine.stress.disabledIntersectionIds.length;
  const scenarioRevision = state.scenario === null ? null : state.scenario.revision;
  const stressRevision = floodLine.stress.revision;
  const hasCandidates = chokepointsAreCurrent(state) && (floodLine.candidates?.candidates.length ?? 0) > 0;
  const enabled = evidence.enabled;
  return {
    enabled,
    disabledReason: controlsDisabledReason(state),
    stage: floodLine.stage,
    stages: stageChips(state, evidence),
    scenarioRevision,
    stressRevision,
    revisionBadge: {
      scenario: `Scenario revision ${scenarioRevision === null ? "unavailable" : scenarioRevision}`,
      stress: `Stress revision ${stressRevision}`,
    },
    shownRevisions: evidence.shown,
    originId: state.originId,
    destinationId: state.destinationId,
    status,
    statusText: floodLineStatusText(status, evidence.current, evidence.shown),
    pending: evidence.pending,
    stale: floodLineIsStale(state),
    scenarioWideStale: isStale(state),
    failed: evidence.failed,
    stressCount,
    disabledIntersectionIds: floodLine.stress.disabledIntersectionIds,
    error: floodLine.error,
    actions: {
      selectStage: enabled,
      disableIntersection: enabled,
      restoreIntersection: enabled && stressCount > 0,
      restoreAll: enabled && stressCount > 0,
      resetDemo: enabled,
      selectCandidate: hasCandidates,
      selectGauge: enabled && state.ranking.length > 0,
      applyIntent: enabled,
      retry: evidence.failed,
      recovery: evidence.failed ? ["retry", "reload"] : [],
    },
  };
}

// --- Disabled intersections -------------------------------------------------

function intersectionNode(graph: ValidatedGraphSession | null, id: number) {
  if (graph === null || graph.disposed) return undefined;
  try {
    return graph.indexes.intersectionById.get(id);
  } catch {
    return undefined; // disposed between the check and the read
  }
}

function coordinateTextOf(graph: ValidatedGraphSession | null, id: number): { text: string; available: boolean; lat: number | null; lon: number | null } {
  const node = intersectionNode(graph, id);
  if (node === undefined) return { text: COORDINATES_UNAVAILABLE, available: false, lat: null, lon: null };
  const text = formatCoordinates(node.lat, node.lon);
  const available = text !== COORDINATES_UNAVAILABLE;
  return { text, available, lat: available ? node.lat : null, lon: available ? node.lon : null };
}

function scenarioStatusOf(state: AppState, id: number): string {
  return state.scenario?.nodeState.get(id) ?? "unknown";
}

export interface DisabledIntersectionOption {
  readonly intersectionId: number;
  readonly disabled: true;
  /** State word shown beside the identifier (never color alone). */
  readonly statusText: "Disabled";
  /** Flood scenario status of the intersection (`active`, `flooded`, or `unknown`). */
  readonly scenarioStatus: string;
  readonly coordinateText: string;
  readonly coordinatesAvailable: boolean;
  /** Row text: identifier, disabled state, scenario status, coordinates. */
  readonly label: string;
  /** Accessible name of the row's restore action. */
  readonly restoreLabel: string;
}

/**
 * One option per disabled intersection (the Disruption_Banner rows), in ascending audited ID order
 * with its disabled state, scenario status, coordinate text, and restore-action name. Empty when
 * nothing is disabled, so the banner shows no false count. An intersection with no renderable
 * coordinate keeps its row and says `coordinates unavailable`.
 */
export function disabledIntersectionOptions(
  state: AppState,
  graph: ValidatedGraphSession | null = state.graph,
): readonly DisabledIntersectionOption[] {
  return state.floodLine.stress.disabledIntersectionIds.map((id): DisabledIntersectionOption => {
    const coordinates = coordinateTextOf(graph, id);
    const scenarioStatus = scenarioStatusOf(state, id);
    return {
      intersectionId: id,
      disabled: true,
      statusText: "Disabled",
      scenarioStatus,
      coordinateText: coordinates.text,
      coordinatesAvailable: coordinates.available,
      label: `${landmarkLabelOr(id, `Intersection ${id}`)}: disabled, scenario status ${scenarioStatus}, ${coordinates.text}`,
      restoreLabel: getIntersectionLandmark(id) === null ? `Restore intersection ${id}` : `Restore ${formatIntersectionLabel(id)}`,
    };
  });
}

// --- Chokepoints ------------------------------------------------------------

export interface ChokepointListItem {
  /** 1-based position in the deterministic discovery order. */
  readonly rank: number;
  readonly intersectionId: number;
  readonly detachedCount: number;
  readonly detachedPercentage: number;
  readonly selected: boolean;
  /** Route-aware label for the candidate; null when no impact result is available. */
  readonly impactLabel: RouteAwareImpactLabel | null;
  readonly distanceDeltaM: number | null;
  /** Accessible name and visible text of the list control. */
  readonly label: string;
}

export type ChokepointListStatus = "current" | "empty" | "pending" | "unavailable";

export interface ChokepointListView {
  readonly status: ChokepointListStatus;
  /** Explicit reason when `status` is not `current`; null otherwise. */
  readonly reason: string | null;
  /** Number of candidates in the complete list. */
  readonly total: number;
  /** First `CHOKEPOINT_DISCLOSURE_LIMIT` candidates, in discovery order. */
  readonly visible: readonly ChokepointListItem[];
  /** The complete ordered list for the full disclosure. Never reordered. */
  readonly all: readonly ChokepointListItem[];
  readonly hasMore: boolean;
  readonly hiddenCount: number;
  /** `Showing the first 10 of 12 chokepoint candidates. ...` */
  readonly disclosureText: string;
  readonly selectedCandidateId: number | null;
}

function impactsById(state: AppState): ReadonlyMap<number, RouteAwareImpact> {
  const map = new Map<number, RouteAwareImpact>();
  for (const impact of state.floodLine.impacts?.impacts ?? []) map.set(impact.candidateId, impact);
  return map;
}

function chokepointItemLabel(
  rank: number,
  candidate: ChokepointCandidate,
  impact: RouteAwareImpact | undefined,
): string {
  const percentage = candidate.detachedPercentage.toLocaleString("en-US", { maximumFractionDigits: 1 });
  const impactPart = impact === undefined ? "" : `, ${impact.label.replace(/_/g, " ")}`;
  return `Rank ${rank}: ${landmarkLabelOr(candidate.intersectionId, `intersection ${candidate.intersectionId}`)}, detaches ${candidate.detachedCount.toLocaleString("en-US")} (${percentage} percent)${impactPart}`;
}

function chokepointItems(state: AppState): readonly ChokepointListItem[] {
  const result = state.floodLine.candidates;
  if (result === null) return [];
  const impacts = impactsById(state);
  const selected = state.floodLine.selectedCandidateId;
  return result.candidates.map((candidate, index): ChokepointListItem => {
    const impact = impacts.get(candidate.intersectionId);
    const rank = index + 1;
    return {
      rank,
      intersectionId: candidate.intersectionId,
      detachedCount: candidate.detachedCount,
      detachedPercentage: candidate.detachedPercentage,
      selected: candidate.intersectionId === selected,
      impactLabel: impact === undefined ? null : impact.label,
      distanceDeltaM: impact === undefined ? null : impact.distanceDeltaM,
      label: chokepointItemLabel(rank, candidate, impact),
    };
  });
}

/**
 * First ten chokepoint candidates plus `hasMore` and the complete ordered list for disclosure.
 * Only a current accepted result is listed; otherwise the list is empty with an explicit reason
 * (pending, failed, no active LCC, no articulation candidate). Candidate order is the discovery
 * order and is never changed by impact labels or selection.
 */
export function visibleChokepoints(state: AppState): ChokepointListView {
  const evidence = evidenceOf(state);
  const kind = chokepointUnavailableKind(state, evidence);
  const noun = "chokepoint candidate";
  const selectedCandidateId = state.floodLine.selectedCandidateId;
  if (kind !== null) {
    const empty = kind === "no-active-lcc" || kind === "no-articulation-candidates";
    return {
      status: empty ? "empty" : kind === "pending" ? "pending" : "unavailable",
      reason: chokepointUnavailableReason(kind, evidence.current),
      total: 0,
      visible: [],
      all: [],
      hasMore: false,
      hiddenCount: 0,
      disclosureText: disclosureText(0, 0, noun),
      selectedCandidateId,
    };
  }
  const all = chokepointItems(state);
  const visible = all.slice(0, CHOKEPOINT_DISCLOSURE_LIMIT);
  return {
    status: "current",
    reason: null,
    total: all.length,
    visible,
    all,
    hasMore: all.length > visible.length,
    hiddenCount: all.length - visible.length,
    disclosureText: disclosureText(visible.length, all.length, noun),
    selectedCandidateId,
  };
}

export interface QuickListView<Item> {
  readonly status: ChokepointListStatus;
  readonly reason: string | null;
  /** At most three items; never padded or invented. */
  readonly items: readonly Item[];
  /** Size of the complete list the quick list summarizes. */
  readonly resultCount: number;
  /** `Top 3 of 12 chokepoint candidates.`, `2 chokepoint candidates.`, or `No chokepoint candidates.` */
  readonly countText: string;
  readonly hasMore: boolean;
}

/** Top-three chokepoint quick list with the result count and explicit empty reasons. */
export function chokepointQuickList(state: AppState): QuickListView<ChokepointListItem> {
  const list = visibleChokepoints(state);
  const items = list.all.slice(0, QUICK_LIST_LIMIT);
  return {
    status: list.status,
    reason: list.reason,
    items,
    resultCount: list.total,
    countText: list.reason !== null ? list.reason : resultCountText(items.length, list.total, "chokepoint candidate"),
    hasMore: list.total > items.length,
  };
}

export interface SelectedChokepointImpactView {
  readonly label: RouteAwareImpactLabel;
  /** Plain-language label with the measured values. */
  readonly text: string;
  readonly currentDistanceM: number | null;
  readonly replacementDistanceM: number | null;
  readonly distanceDeltaM: number | null;
  /** Reason the route-aware status is unavailable or the closure is a hard cut; null otherwise. */
  readonly reason: RouteAwareImpact["reason"];
}

export interface SelectedChokepointView {
  readonly intersectionId: number;
  /** Position in the discovery order; null for a route-intermediate probe that is not an articulation candidate. */
  readonly rank: number | null;
  readonly source: "articulation" | "route-intermediate";
  readonly lccSize: number | null;
  readonly detachedCount: number;
  readonly detachedPercentage: number;
  /** Flood scenario status of the intersection. */
  readonly scenarioStatus: string;
  readonly disabled: boolean;
  readonly disabledText: "Disabled" | "Not disabled";
  readonly coordinateText: string;
  readonly coordinatesAvailable: boolean;
  readonly latitude: number | null;
  readonly longitude: number | null;
  /** Null only when no route-aware result exists for the candidate. */
  readonly impact: SelectedChokepointImpactView | null;
  /** The 500-meter detour policy, shown beside the impact. */
  readonly detourPolicy: string;
  readonly scenarioRevision: number;
  readonly stressRevision: number;
}

/**
 * Detail model for the selected candidate (Decide stage, popup, and non-map surface): candidate
 * facts, scenario and disabled status, coordinate text, and route-aware impact. Null when nothing
 * is selected or the selection is not in the current accepted results.
 */
export function selectedChokepointView(
  state: AppState,
  graph: ValidatedGraphSession | null = state.graph,
): SelectedChokepointView | null {
  return chokepointViewFor(state, graph, state.floodLine.selectedCandidateId);
}

/**
 * The same detail model for any candidate id of the current accepted result, not only the selected
 * one (an intersection popup or detail names a candidate it did not select). Null when `id` is null,
 * the result is not current, or the id is not in it.
 */
export function chokepointViewFor(
  state: AppState,
  graph: ValidatedGraphSession | null,
  id: number | null,
): SelectedChokepointView | null {
  if (id === null || state.scenario === null || !chokepointsAreCurrent(state)) return null;
  const result = state.floodLine.candidates;
  if (result === null) return null;
  const index = result.candidates.findIndex((candidate) => candidate.intersectionId === id);
  const candidate = index === -1 ? null : (result.candidates[index] ?? null);
  const impact = state.floodLine.impacts?.impacts.find((entry) => entry.candidateId === id) ?? null;
  if (candidate === null && impact === null) return null;
  const coordinates = coordinateTextOf(graph, id);
  const disabled = state.floodLine.stress.disabledIntersectionSet.has(id);
  return {
    intersectionId: id,
    rank: candidate === null ? null : index + 1,
    source: candidate === null ? "route-intermediate" : "articulation",
    lccSize: candidate === null ? null : candidate.lccSize,
    detachedCount: candidate !== null ? candidate.detachedCount : (impact?.detachedCount ?? 0),
    detachedPercentage: candidate !== null ? candidate.detachedPercentage : (impact?.detachedPercentage ?? 0),
    scenarioStatus: scenarioStatusOf(state, id),
    disabled,
    disabledText: disabled ? "Disabled" : "Not disabled",
    coordinateText: coordinates.text,
    coordinatesAvailable: coordinates.available,
    latitude: coordinates.lat,
    longitude: coordinates.lon,
    impact:
      impact === null
        ? null
        : {
            label: impact.label,
            text: routeImpactText(impact),
            currentDistanceM: impact.currentDistanceM,
            replacementDistanceM: impact.replacementDistanceM,
            distanceDeltaM: impact.distanceDeltaM,
            reason: impact.reason,
          },
    detourPolicy: detourPolicyText(),
    scenarioRevision: result.key.scenarioRevision,
    stressRevision: result.key.stressRevision,
  };
}

// --- Gauges -----------------------------------------------------------------

export interface GaugeSummaryItem {
  readonly rank: number;
  readonly gaugeId: GaugeId;
  readonly linkedIntersectionId: number;
  /** Simulated flooded road length in meters within one hop of the linked intersection. */
  readonly simulatedImpactM: number;
  readonly floodedRoadCount: number;
  readonly selected: boolean;
  /** Accessible name and visible text. */
  readonly label: string;
}

export interface GaugeSummaryView {
  /** `current`; `stale` while retained rows belong to another scenario or stress revision; `unavailable` with no rows. */
  readonly status: "current" | "stale" | "unavailable";
  readonly stale: boolean;
  /** Explicit reason when `status` is `unavailable`; null otherwise. */
  readonly reason: string | null;
  /** Revisions the rows were computed for; null before the first result. */
  readonly shownRevisions: RevisionPair | null;
  /** Number of ranked rows. Every one stays available in `rows`. */
  readonly totalRows: number;
  /** First three rows in rank order. */
  readonly topThree: readonly GaugeSummaryItem[];
  readonly countText: string;
  /** Every ranking row (the same array as `gaugeRankingRows`); the panel lists all of them. */
  readonly rows: readonly GaugeRankingRow[];
  readonly selectedGaugeId: GaugeId | null;
  readonly selectedGaugeDetail: GaugeDetailSurface | null;
}

/** Top-three gauge summary that retains every ranking row; stale rows stay visible only with the stale flag. */
export function gaugeSummary(state: AppState): GaugeSummaryView {
  const evidence = evidenceOf(state);
  const rows = gaugeRankingRows(state);
  const selectedGaugeId = state.floodLine.selectedGaugeId;
  const topThree = rows.slice(0, QUICK_LIST_LIMIT).map((row): GaugeSummaryItem => {
    return {
      rank: row.rank,
      gaugeId: row.hwm_id,
      linkedIntersectionId: row.intersectionId,
      simulatedImpactM: row.floodedRoadLengthM,
      floodedRoadCount: row.floodedRoadCount,
      selected: row.hwm_id === selectedGaugeId,
      label: `Rank ${row.rank}: gauge ${row.hwm_id} at ${landmarkLabelOr(row.intersectionId, `intersection ${row.intersectionId}`)}, ${formatMeters(row.floodedRoadLengthM)} of simulated flooded road`,
    };
  });
  const stale = rows.length > 0 && isStale(state);
  let reason: string | null = null;
  if (rows.length === 0) {
    reason = gaugeRankingUnavailableReason(
      !evidence.enabled ? "controls-disabled" : evidence.failed ? "failed" : evidence.pending ? "pending" : "empty",
      evidence.current,
    );
  }
  return {
    status: rows.length === 0 ? "unavailable" : stale ? "stale" : "current",
    stale,
    reason,
    shownRevisions: evidence.shown,
    totalRows: rows.length,
    topThree,
    countText: reason !== null ? reason : resultCountText(topThree.length, rows.length, "ranked gauge"),
    rows,
    selectedGaugeId,
    selectedGaugeDetail: state.floodLine.selectedGaugeDetail,
  };
}

// --- Grounded state snapshot ------------------------------------------------

/** Route fact for the response generator: a found distance, an explicit no-route reason, or why none exists. */
export type GroundedRouteFact =
  | { readonly status: "needs-endpoints" | "pending" }
  | {
      readonly status: "found";
      readonly distanceM: number;
      readonly roadCount: number;
      readonly frontierRoadCount: number;
    }
  | { readonly status: "no-route"; readonly reason: string };

export type GroundedDiagnosisFact =
  | { readonly status: "not-needed" | "pending" | "unavailable" }
  | {
      readonly status: "available";
      readonly originReachable: boolean;
      readonly destinationReachable: boolean;
      readonly reachableFromOriginCount: number;
      readonly blockingRoadCount: number;
    };

export interface GroundedChokepointFact {
  readonly intersectionId: number;
  readonly rank: number;
  readonly detachedCount: number;
  readonly detachedPercentage: number;
  readonly impactLabel: RouteAwareImpactLabel | null;
  readonly distanceDeltaM: number | null;
  readonly coordinatesAvailable: boolean;
}

export interface GroundedGaugeFact {
  readonly rank: number;
  readonly gaugeId: GaugeId;
  readonly linkedIntersectionId: number;
  readonly simulatedImpactM: number;
  readonly coordinatesAvailable: boolean;
}

/**
 * The only facts the intent response generator, and the optional NVIDIA adapter, may use. Plain,
 * read-only, JSON-serializable data derived from `AppState` and the graph; it carries no handle,
 * function, or mutable collection. Every unavailable value has an explicit reason.
 */
export interface GroundedStateSnapshot {
  /** False until the graph is validated, and after a failure or disposal; every other field is then empty. */
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly stage: GuidedStage;
  readonly status: FloodLineViewStatus;
  readonly statusText: string;
  readonly pending: boolean;
  readonly stale: boolean;
  readonly failed: boolean;
  readonly scenarioRevision: number | null;
  readonly stressRevision: number;
  /** Revisions of the retained KPI/ranking values; null before the first result. */
  readonly shownRevisions: RevisionPair | null;
  readonly scenarioLabel: string | null;
  readonly originId: number | null;
  readonly destinationId: number | null;
  /** Disabled intersection IDs in ascending order. */
  readonly disabledIntersectionIds: readonly number[];
  /**
   * Every audited intersection ID in ascending order: the only IDs an intent may name. The array is
   * built once per graph session and shared (frozen); callers must not mutate it.
   */
  readonly validIntersectionIds: readonly number[];
  readonly kpis: {
    readonly status: "available" | "stale" | "unavailable";
    readonly reason: string | null;
    readonly values: LiveKpis | null;
  };
  readonly baselineRoute: GroundedRouteFact;
  readonly floodSafeRoute: GroundedRouteFact;
  readonly diagnosis: GroundedDiagnosisFact;
  readonly chokepoints: {
    readonly status: ChokepointListStatus;
    readonly reason: string | null;
    /** Size of the complete candidate list. */
    readonly total: number;
    /** First ten candidates in discovery order. */
    readonly items: readonly GroundedChokepointFact[];
  };
  readonly selectedCandidateId: number | null;
  readonly selectedCandidateCoordinatesAvailable: boolean | null;
  readonly gauges: {
    readonly status: GaugeSummaryView["status"];
    readonly reason: string | null;
    readonly total: number;
    readonly topThree: readonly GroundedGaugeFact[];
  };
  readonly selectedGaugeId: GaugeId | null;
  readonly selectedGaugeCoordinatesAvailable: boolean | null;
}

const validIdCache = new WeakMap<ValidatedGraphSession, readonly number[]>();

function validIntersectionIdsOf(graph: ValidatedGraphSession | null): readonly number[] {
  if (graph === null || graph.disposed) return EMPTY_IDS;
  const cached = validIdCache.get(graph);
  if (cached !== undefined) return cached;
  try {
    const ids = Object.freeze([...graph.indexes.intersectionById.keys()].sort((a, b) => a - b));
    validIdCache.set(graph, ids);
    return ids;
  } catch {
    return EMPTY_IDS; // disposed between the check and the read
  }
}

const EMPTY_IDS: readonly number[] = Object.freeze([]);

function groundedRoute(slotView: RouteSlotView | null, status: RoutesStatus): GroundedRouteFact {
  if (slotView === null) return { status: status === "needs-endpoints" ? "needs-endpoints" : "pending" };
  if (slotView.status === "found") {
    return {
      status: "found",
      distanceM: slotView.route.totalDistanceM,
      roadCount: slotView.route.roadCount,
      frontierRoadCount: slotView.route.frontierRoadOrdinals.length,
    };
  }
  return { status: "no-route", reason: slotView.noRoute.reason };
}

/**
 * Read-only facts for the intent response generator and the NVIDIA adapter (`GroundedStateSnapshot`).
 * Pure: equal state and graph give equal snapshots. Retained KPI values are reported with status
 * `stale`, never `available`, while a newer analysis is pending or failed.
 */
export function groundedStateSnapshot(state: AppState, graph: ValidatedGraphSession | null = state.graph): GroundedStateSnapshot {
  const view = floodLineView(state);
  const evidence = evidenceOf(state);
  const stressRevision = view.stressRevision;
  if (!view.enabled) {
    return {
      available: false,
      unavailableReason: view.disabledReason,
      stage: view.stage,
      status: view.status,
      statusText: view.statusText,
      pending: false,
      stale: false,
      failed: false,
      scenarioRevision: view.scenarioRevision,
      stressRevision,
      shownRevisions: null,
      scenarioLabel: null,
      originId: null,
      destinationId: null,
      disabledIntersectionIds: EMPTY_IDS,
      validIntersectionIds: EMPTY_IDS,
      kpis: { status: "unavailable", reason: view.disabledReason, values: null },
      baselineRoute: { status: "pending" },
      floodSafeRoute: { status: "pending" },
      diagnosis: { status: "pending" },
      chokepoints: {
        status: "unavailable",
        reason: chokepointUnavailableReason("controls-disabled", null),
        total: 0,
        items: [],
      },
      selectedCandidateId: null,
      selectedCandidateCoordinatesAvailable: null,
      gauges: { status: "unavailable", reason: gaugeRankingUnavailableReason("controls-disabled", null), total: 0, topThree: [] },
      selectedGaugeId: null,
      selectedGaugeCoordinatesAvailable: null,
    };
  }

  const routes = routesView(state);
  const diagnosis = diagnosisView(state);
  const list = visibleChokepoints(state);
  const gauges = gaugeSummary(state);
  const selectedCandidateId = state.floodLine.selectedCandidateId;
  const selectedGaugeDetail = state.floodLine.selectedGaugeDetail;
  const scenarioSummaryValue = scenarioSummary(state);

  const kpiStatus: GroundedStateSnapshot["kpis"]["status"] =
    state.kpis === null ? "unavailable" : view.scenarioWideStale ? "stale" : "available";

  return {
    available: true,
    unavailableReason: null,
    stage: view.stage,
    status: view.status,
    statusText: view.statusText,
    pending: view.pending,
    stale: view.stale,
    failed: view.failed,
    scenarioRevision: view.scenarioRevision,
    stressRevision,
    shownRevisions: evidence.shown,
    scenarioLabel: scenarioSummaryValue === null ? null : scenarioSummaryValue.activeLabel,
    originId: state.originId,
    destinationId: state.destinationId,
    disabledIntersectionIds: view.disabledIntersectionIds,
    validIntersectionIds: validIntersectionIdsOf(graph),
    kpis: {
      status: kpiStatus,
      reason: state.kpis === null ? (state.kpiUnavailableReason ?? DEFAULT_KPI_UNAVAILABLE_REASON) : null,
      values: state.kpis,
    },
    baselineRoute: groundedRoute(routes.baseline, routes.status),
    floodSafeRoute: groundedRoute(routes.floodSafe, routes.status),
    diagnosis:
      diagnosis.status === "available" && diagnosis.diagnosis !== null
        ? {
            status: "available",
            originReachable: diagnosis.diagnosis.originReachable,
            destinationReachable: diagnosis.diagnosis.destinationReachable,
            reachableFromOriginCount: diagnosis.diagnosis.reachableFromOriginCount,
            blockingRoadCount: diagnosis.diagnosis.blockingRoads.length,
          }
        : { status: diagnosis.status === "available" ? "unavailable" : diagnosis.status },
    chokepoints: {
      status: list.status,
      reason: list.reason,
      total: list.total,
      items: list.visible.map(
        (item): GroundedChokepointFact => ({
          intersectionId: item.intersectionId,
          rank: item.rank,
          detachedCount: item.detachedCount,
          detachedPercentage: item.detachedPercentage,
          impactLabel: item.impactLabel,
          distanceDeltaM: item.distanceDeltaM,
          coordinatesAvailable: coordinateTextOf(graph, item.intersectionId).available,
        }),
      ),
    },
    selectedCandidateId,
    selectedCandidateCoordinatesAvailable:
      selectedCandidateId === null ? null : coordinateTextOf(graph, selectedCandidateId).available,
    gauges: {
      status: gauges.status,
      reason: gauges.reason,
      total: gauges.totalRows,
      topThree: gauges.topThree.map(
        (item): GroundedGaugeFact => ({
          rank: item.rank,
          gaugeId: item.gaugeId,
          linkedIntersectionId: item.linkedIntersectionId,
          simulatedImpactM: item.simulatedImpactM,
          coordinatesAvailable: coordinateTextOf(graph, item.linkedIntersectionId).available,
        }),
      ),
    },
    selectedGaugeId: state.floodLine.selectedGaugeId,
    selectedGaugeCoordinatesAvailable: selectedGaugeDetail === null ? null : selectedGaugeDetail.coordinatesAvailable,
  };
}
