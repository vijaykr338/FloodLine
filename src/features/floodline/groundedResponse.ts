/**
 * Bounded, state-only response formatting for FloodLine commands (design, "Grounded_Response
 * model"; Requirement 12.3, 12.5-12.10).
 *
 * Pure and deterministic: the only inputs are a typed intent and a `GroundedStateSnapshot` built by
 * the selectors. The formatter never reads the graph, never calls analysis, never guesses a value,
 * and names pending, stale, unavailable, missing-coordinate, and no-route reasons. Equal inputs give
 * byte-identical text.
 *
 * Bounds: one response is at most 512 Unicode code points (counted by code point, not UTF-16 unit),
 * and a list shows at most 10 items followed by `... more available` when more exist. The command
 * text stored beside the response is bounded as well.
 *
 * Only type imports from the application layer are used; the optional NVIDIA adapter is a separate
 * module that this file must never import.
 */
import { isNoRouteResult } from "../../analysis/analysisTypes";
import type { RouteOutcome } from "../../analysis/analysisTypes";
import { formatDistance } from "../../analysis/dispatchTelemetry";
import type { FloodLineIntentKind, FloodLineIntentMutation, LatestResponse } from "../../app/appState";
import type {
  GroundedChokepointFact,
  GroundedDiagnosisFact,
  GroundedRouteFact,
  GroundedStateSnapshot,
} from "../../app/selectors";
import {
  floodLineIntentMutation,
  isFloodLineIntent,
  parseFloodLineCommand,
} from "./intentParser";
import { landmarkLabelOr } from "../../data/ashevilleLandmarks";
import type { FloodLineIntent, UnsupportedCommand } from "./intentParser";

// ---------------------------------------------------------------------------
// Bounds and text helpers
// ---------------------------------------------------------------------------

/** Maximum Unicode code points in one response (Requirement 12.8). */
export const MAX_RESPONSE_CODE_POINTS = 512;
/** Maximum Unicode code points of the operator command kept in `latestResponse`. */
export const MAX_COMMAND_CODE_POINTS = 200;
/** Maximum items in any listed output (Requirement 12.8). */
export const MAX_LIST_ITEMS = 10;
/** Explicit indicator appended when a list has more items than are shown. */
export const TRUNCATION_INDICATOR = "... more available";

const ELLIPSIS = "\u2026";

/** Number of Unicode code points (an astral character counts once, a lone surrogate counts once). */
export function codePointLength(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
    count += 1;
  }
  return count;
}

/** Text of at most `max` code points; an over-long text keeps `max - 1` code points plus an ellipsis. */
export function capCodePoints(text: string, max: number): string {
  if (max <= 0) return "";
  // A code point is at most two UTF-16 units, so this prefix holds every code point that could be kept.
  const prefix = text.length > max * 2 + 2 ? text.slice(0, max * 2 + 2) : text;
  const points = Array.from(prefix);
  if (points.length <= max && prefix === text) return text;
  return `${points.slice(0, max - 1).join("")}${ELLIPSIS}`;
}

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function stageLabel(stage: string): string {
  return stage.length === 0 ? stage : `${stage[0]?.toUpperCase() ?? ""}${stage.slice(1)}`;
}

function formatNumber(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString("en-US", { maximumFractionDigits: 1 }) : "unavailable";
}

function plural(count: number, noun: string, pluralNoun: string = `${noun}s`): string {
  return `${formatNumber(count)} ${count === 1 ? noun : pluralNoun}`;
}

/**
 * `prefix` + `head` + at most ten items joined by `; `, closed by `.` or by the truncation indicator when
 * `total` exceeds the items shown. Items are dropped from the end when the response would exceed the
 * code-point cap, so the indicator is always present when the list is incomplete.
 */
function boundedList(prefix: string, head: string, items: readonly string[], total: number): string {
  const indicatorCost = 1 + codePointLength(TRUNCATION_INDICATOR);
  const base = `${prefix}${head}`;
  let text = base;
  let shown = 0;
  const limit = Math.min(items.length, MAX_LIST_ITEMS);
  for (let index = 0; index < limit; index += 1) {
    const candidate = `${text}${shown === 0 ? "" : "; "}${items[index] ?? ""}`;
    const remaining = total - (shown + 1);
    const needed = codePointLength(candidate) + (remaining > 0 ? indicatorCost : 1);
    if (needed > MAX_RESPONSE_CODE_POINTS) break;
    text = candidate;
    shown += 1;
  }
  return shown < total ? `${text} ${TRUNCATION_INDICATOR}` : `${text}.`;
}

// ---------------------------------------------------------------------------
// Public result types
// ---------------------------------------------------------------------------

/** What `generateGroundedResponse` returns; `unsupported` for IDs the audited graph does not contain. */
export interface GroundedResponse {
  readonly responseText: string;
  readonly intentKind: FloodLineIntentKind | "unsupported";
}

/** The reducer's `FLOODLINE_APPLY_INTENT` payload (without the `type` tag). */
export interface FloodLineApplyIntentPayload {
  readonly response: LatestResponse;
  readonly mutation?: FloodLineIntentMutation;
}

const SUPPORTED_SUMMARY =
  "status, route, chokepoints, baseline, stress, discover, decide, disable intersection <id>, restore intersection <id>, restore all, reset demo";

function finish(intentKind: GroundedResponse["intentKind"], text: string): GroundedResponse {
  return { responseText: capCodePoints(text, MAX_RESPONSE_CODE_POINTS), intentKind };
}

// ---------------------------------------------------------------------------
// Fact formatting (snapshot values only)
// ---------------------------------------------------------------------------

function routeText(label: string, fact: GroundedRouteFact, failed: boolean): string {
  switch (fact.status) {
    case "needs-endpoints":
      return `${label}: unavailable until an origin and destination are selected.`;
    case "pending":
      return failed
        ? `${label}: unavailable because analysis failed for the current state.`
        : `${label}: pending the current analysis.`;
    case "found": {
      const frontier = fact.frontierRoadCount > 0 ? `, including ${plural(fact.frontierRoadCount, "frontier road")}` : "";
      return `${label}: ${formatNumber(fact.distanceM)} meters over ${plural(fact.roadCount, "road")}${frontier}.`;
    }
    case "no-route":
      return `${label}: no route (${fact.reason === "no-route" ? "no open road connects the origin to the destination" : sentence(fact.reason).replace(/\.$/, "")}).`;
  }
}

function diagnosisText(fact: GroundedDiagnosisFact, failed: boolean): string | null {
  switch (fact.status) {
    case "not-needed":
      return null;
    case "pending":
      return failed
        ? "Isolation diagnosis: unavailable because analysis failed for the current state."
        : "Isolation diagnosis: pending the current analysis.";
    case "unavailable":
      return "Isolation diagnosis: unavailable.";
    case "available":
      return (
        `Isolation diagnosis: origin ${fact.originReachable ? "reachable" : "not reachable"}, ` +
        `destination ${fact.destinationReachable ? "reachable" : "not reachable"}, ` +
        `${plural(fact.reachableFromOriginCount, "intersection")} reachable from the origin, ` +
        `${plural(fact.blockingRoadCount, "blocking road")}.`
      );
  }
}

function endpointText(snapshot: GroundedStateSnapshot): string {
  const origin = snapshot.originId === null ? "unset" : String(snapshot.originId);
  const destination = snapshot.destinationId === null ? "unset" : String(snapshot.destinationId);
  return `Origin ${origin}, destination ${destination}.`;
}

function kpiText(snapshot: GroundedStateSnapshot): string {
  const { status, reason, values } = snapshot.kpis;
  if (status === "unavailable" || values === null) {
    return `KPIs unavailable: ${sentence(reason ?? "no reason reported")}`;
  }
  const shown = snapshot.shownRevisions;
  const label =
    status === "stale"
      ? `Out-of-date KPIs${shown === null ? "" : ` (scenario revision ${shown.scenarioRevision}, stress revision ${shown.stressRevision})`}`
      : "KPIs";
  return (
    `${label}: ${formatNumber(values.activeIntersections)} of ${formatNumber(values.totalIntersections)} intersections active, ` +
    `${formatNumber(values.floodedIntersections)} flooded, ${formatNumber(values.disabledIntersections)} disabled, ` +
    `${plural(values.activeComponentCount, "component")}.`
  );
}

function chokepointItemText(item: GroundedChokepointFact): string {
  let impact: string;
  switch (item.impactLabel) {
    case null:
    case "unavailable":
      impact = "route impact unavailable";
      break;
    case "detour":
      impact = item.distanceDeltaM === null ? "detour" : `detour +${formatNumber(item.distanceDeltaM)} m`;
      break;
    default:
      impact = item.impactLabel;
  }
  const coordinates = item.coordinatesAvailable ? "" : ", coordinates unavailable";
  return `#${item.rank} ${landmarkLabelOr(item.intersectionId, `intersection ${item.intersectionId}`)} detaches ${formatNumber(item.detachedCount)} (${formatNumber(item.detachedPercentage)}%), ${impact}${coordinates}`;
}

function chokepointListText(prefix: string, snapshot: GroundedStateSnapshot): string {
  const { status, reason, total, items } = snapshot.chokepoints;
  const reasonText = sentence(reason ?? "no reason reported");
  switch (status) {
    case "pending":
      return `${prefix}Chokepoints pending: ${reasonText}`;
    case "unavailable":
      return `${prefix}Chokepoints unavailable: ${reasonText}`;
    case "empty":
      return `${prefix}No chokepoints: ${reasonText}`;
    case "current":
      return boundedList(prefix, `Chokepoints (${formatNumber(total)}): `, items.map(chokepointItemText), total);
  }
}

// ---------------------------------------------------------------------------
// Per-intent responses
// ---------------------------------------------------------------------------

function unavailableResponse(intentKind: FloodLineIntentKind, snapshot: GroundedStateSnapshot): GroundedResponse {
  return finish(intentKind, `FloodLine is unavailable: ${sentence(snapshot.unavailableReason ?? "the graph is not ready")}`);
}

function hasIntersection(ids: readonly number[], id: number): boolean {
  let low = 0;
  let high = ids.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const value = ids[mid] as number;
    if (value === id) return true;
    if (value < id) low = mid + 1;
    else high = mid - 1;
  }
  return false;
}

function unknownIntersectionResponse(id: number): GroundedResponse {
  return finish(
    "unsupported",
    `${landmarkLabelOr(id, `Intersection ${id}`)} is not in the audited graph, so nothing changed. Supported commands: ${SUPPORTED_SUMMARY}.`,
  );
}

const PENDING_NOTE = "Route, diagnosis, and chokepoint results are pending re-analysis.";

function statusResponse(snapshot: GroundedStateSnapshot): GroundedResponse {
  const prefix = [
    sentence(snapshot.statusText),
    `Stage: ${stageLabel(snapshot.stage)}.`,
    `Scenario: ${snapshot.scenarioLabel ?? "unavailable"}.`,
    kpiText(snapshot),
  ].join(" ");
  const ids = snapshot.disabledIntersectionIds;
  if (ids.length === 0) return finish("status", `${prefix} No intersections are disabled.`);
  return finish(
    "status",
    boundedList(`${prefix} `, `Disabled intersections (${formatNumber(ids.length)}): `, ids.map(String), ids.length),
  );
}

function routeResponse(snapshot: GroundedStateSnapshot): GroundedResponse {
  const parts = [
    endpointText(snapshot),
    routeText("Baseline route", snapshot.baselineRoute, snapshot.failed),
    routeText("Flood-safe route", snapshot.floodSafeRoute, snapshot.failed),
  ];
  const diagnosis = diagnosisText(snapshot.diagnosis, snapshot.failed);
  if (diagnosis !== null) parts.push(diagnosis);
  return finish("route", parts.join(" "));
}

function selectStageResponse(stage: GroundedStateSnapshot["stage"], snapshot: GroundedStateSnapshot): GroundedResponse {
  const label = stageLabel(stage);
  let text = stage === snapshot.stage ? `Already on the ${label} stage.` : `Switching to the ${label} stage.`;
  if (stage === "discover" || stage === "decide") {
    const { status, reason, total } = snapshot.chokepoints;
    if (status === "current") {
      text += ` ${plural(total, "chokepoint candidate")}.`;
      if (stage === "decide") {
        text +=
          snapshot.selectedCandidateId === null
            ? " No candidate is selected."
            : ` Selected candidate: ${landmarkLabelOr(snapshot.selectedCandidateId, `intersection ${snapshot.selectedCandidateId}`)}${snapshot.selectedCandidateCoordinatesAvailable === false ? " (coordinates unavailable)" : ""}.`;
      }
    } else {
      text += ` Chokepoints ${status}: ${sentence(reason ?? "no reason reported")}`;
    }
  }
  return finish("select-stage", text);
}

function disableResponse(id: number, snapshot: GroundedStateSnapshot): GroundedResponse {
  if (!hasIntersection(snapshot.validIntersectionIds, id)) return unknownIntersectionResponse(id);
  if (hasIntersection(snapshot.disabledIntersectionIds, id)) {
    return finish("disable-intersection", `${landmarkLabelOr(id, `Intersection ${id}`)} is already disabled; no change.`);
  }
  const after = snapshot.disabledIntersectionIds.length + 1;
  return finish(
    "disable-intersection",
    `Disabling ${landmarkLabelOr(id, `intersection ${id}`)}; ${plural(after, "intersection")} will be disabled. ${PENDING_NOTE}`,
  );
}

function restoreResponse(id: number, snapshot: GroundedStateSnapshot): GroundedResponse {
  if (!hasIntersection(snapshot.validIntersectionIds, id)) return unknownIntersectionResponse(id);
  if (!hasIntersection(snapshot.disabledIntersectionIds, id)) {
    return finish("restore-intersection", `${landmarkLabelOr(id, `Intersection ${id}`)} is not disabled; no change.`);
  }
  const after = snapshot.disabledIntersectionIds.length - 1;
  return finish(
    "restore-intersection",
    `Restoring ${landmarkLabelOr(id, `intersection ${id}`)}; ${plural(after, "intersection")} will remain disabled. ${PENDING_NOTE}`,
  );
}

function restoreAllResponse(snapshot: GroundedStateSnapshot): GroundedResponse {
  const count = snapshot.disabledIntersectionIds.length;
  if (count === 0) return finish("restore-all", "No intersections are disabled; nothing to restore.");
  return finish("restore-all", `Restoring all ${plural(count, "disabled intersection")}. ${PENDING_NOTE}`);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Fallback response for text outside the grammar; names the supported commands and never echoes the input. */
export function generateUnsupportedResponse(result: UnsupportedCommand): GroundedResponse {
  return finish("unsupported", `${sentence(result.message)} Supported commands: ${SUPPORTED_SUMMARY}.`);
}

/**
 * Formats the grounded response for one intent from the current snapshot. Pure and deterministic;
 * never throws. A disable/restore of an ID absent from the audited graph, or an intent that fails the
 * runtime schema, yields an `unsupported` response (the caller dispatches no mutation for it).
 */
export function generateGroundedResponse(intent: FloodLineIntent, snapshot: GroundedStateSnapshot): GroundedResponse {
  if (!isFloodLineIntent(intent)) {
    return finish("unsupported", `That command is not supported. Supported commands: ${SUPPORTED_SUMMARY}.`);
  }
  if (!snapshot.available) return unavailableResponse(intent.kind, snapshot);
  switch (intent.kind) {
    case "status":
      return statusResponse(snapshot);
    case "route":
      return routeResponse(snapshot);
    case "chokepoints":
      return finish("chokepoints", chokepointListText("", snapshot));
    case "select-stage":
      return selectStageResponse(intent.stage, snapshot);
    case "disable-intersection":
      return disableResponse(intent.intersectionId, snapshot);
    case "restore-intersection":
      return restoreResponse(intent.intersectionId, snapshot);
    case "restore-all":
      return restoreAllResponse(snapshot);
    case "reset-demo":
      return finish(
        "reset-demo",
        "Resetting the demo: preset and endpoints are restored, closures are cleared, and the view returns to Baseline.",
      );
  }
}

const RESPONSE_ID_PATTERN = /^response-(\d+)$/;

/** Deterministic, incrementing id derived from the previous pair: `response-1`, `response-2`, ... */
export function nextResponseId(previous: LatestResponse | null): string {
  const match = previous === null ? null : RESPONSE_ID_PATTERN.exec(previous.responseId);
  const last = match === null ? 0 : Number(match[1]);
  return `response-${Number.isSafeInteger(last + 1) ? last + 1 : 1}`;
}

/** Display form of the operator command: trimmed, whitespace-collapsed, and bounded by code points. */
export function boundCommandText(input: unknown): string {
  if (typeof input !== "string") return "";
  return capCodePoints(input.trim().replace(/\s+/g, " "), MAX_COMMAND_CODE_POINTS);
}

/**
 * The complete `LatestResponse` for a submission. It is the whole command/response pair, so the
 * reducer replaces the previous pair atomically; nothing is appended and no history is kept.
 */
export function buildLatestResponse(
  commandText: unknown,
  response: GroundedResponse,
  previous: LatestResponse | null,
): LatestResponse {
  return {
    commandText: boundCommandText(commandText),
    responseText: capCodePoints(response.responseText, MAX_RESPONSE_CODE_POINTS),
    intentKind: response.intentKind,
    responseId: nextResponseId(previous),
  };
}

/** Routes of an accepted analysis result, as the reducer holds them. */
export interface AnalysisRouteSummaryInput {
  readonly originId: number | null;
  readonly destinationId: number | null;
  readonly baselineRoute: RouteOutcome | null;
  readonly floodSafeRoute: RouteOutcome | null;
}

function finishedRouteText(label: string, route: RouteOutcome | null): string {
  if (route === null) return `${label}: unavailable.`;
  if (isNoRouteResult(route)) {
    const reason =
      route.reason === "no-route" ? "no open road connects the origin to the destination" : route.reason.replace(/-/g, " ");
    return `${label}: no route (${reason}).`;
  }
  return `${label}: ${formatDistance(route.totalDistanceM)} over ${plural(route.roadCount, "road")}.`;
}

/**
 * Replaces the "pending re-analysis" note of the latest mutation response with the finished route
 * distances once analysis for the current key has been accepted (for example `Flood-safe route:
 * 13.45 km over 98 roads.`). Returns `null` when the latest response is not waiting on analysis, so
 * the reducer leaves any other response untouched. The pair keeps its `responseId`; only the text
 * changes. Pure and bounded like every other response.
 */
export function refreshPendingResponse(
  latest: LatestResponse | null,
  routes: AnalysisRouteSummaryInput,
): LatestResponse | null {
  if (latest === null || !latest.responseText.includes(PENDING_NOTE)) return null;
  const summary =
    routes.originId === null || routes.destinationId === null
      ? "Analysis is complete. Select an origin and a destination to see route distances."
      : `Analysis is complete. ${finishedRouteText("Baseline route", routes.baselineRoute)} ${finishedRouteText("Flood-safe route", routes.floodSafeRoute)}`;
  const responseText = capCodePoints(latest.responseText.replace(PENDING_NOTE, summary), MAX_RESPONSE_CODE_POINTS);
  return responseText === latest.responseText ? null : { ...latest, responseText };
}

/**
 * Resolves one submission into the reducer's `FLOODLINE_APPLY_INTENT` payload: the bounded
 * `LatestResponse` and, only for a supported mutation on an available graph with a known ID, the
 * mutation the equivalent visible control dispatches. Unsupported, malformed, unsafe, and unknown-ID
 * input yields an `unsupported` response and no mutation.
 *
 * `resolvedIntent` is an intent already validated elsewhere (for example from the optional NVIDIA
 * adapter); when it is absent or invalid the deterministic parser handles `commandText`.
 */
export function buildApplyIntentPayload(
  commandText: unknown,
  snapshot: GroundedStateSnapshot,
  previous: LatestResponse | null,
  resolvedIntent?: FloodLineIntent | null,
): FloodLineApplyIntentPayload {
  let intent: FloodLineIntent | null = null;
  let response: GroundedResponse;
  if (resolvedIntent !== undefined && resolvedIntent !== null && isFloodLineIntent(resolvedIntent)) {
    intent = resolvedIntent;
    response = generateGroundedResponse(intent, snapshot);
  } else {
    const parsed = parseFloodLineCommand(commandText);
    if (parsed.kind === "intent") {
      intent = parsed.intent;
      response = generateGroundedResponse(intent, snapshot);
    } else {
      response = generateUnsupportedResponse(parsed);
    }
  }
  const latest = buildLatestResponse(commandText, response, previous);
  const mutation =
    intent !== null && snapshot.available && response.intentKind !== "unsupported" ? floodLineIntentMutation(intent) : undefined;
  return mutation === undefined ? { response: latest } : { response: latest, mutation };
}
