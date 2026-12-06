/**
 * Application state and actions (design.md, "React application shell" and
 * "Scenario state and UI state").
 *
 * `AppState` is the small, plain-object view state that React owns. It holds
 * the validated graph *session* by reference (never copies of its data: the
 * session's accessors throw after `dispose()`), immutable analysis results,
 * and short strings. It never holds a Leaflet map, a RelateDb handle, or the
 * 46,401 edge objects.
 *
 * Phases (monotonic for one session)
 * - `booting -> hydrating -> validating -> ready` while the loader runs.
 * - `ready <-> analysis`: `analysis` means scenario or endpoint work is
 *   outstanding; the last valid KPIs and ranking stay visible, marked stale.
 * - `error` is terminal. A failed load cannot become `ready`; recovery needs
 *   a fresh state (`createInitialAppState()` with a new loader attempt) or a
 *   page reload.
 *
 * Result freshness model (decision recorded here, used by the reducer)
 * - `analysisKey` is a `StateFreshnessKey`: the scenario revision, stress
 *   revision, and endpoints that the visible KPIs, ranking, routes,
 *   diagnosis, chokepoints, and route-aware impacts were computed for.
 * - KPIs and ranking are scenario-wide: after a scenario, stress, or endpoint
 *   change the last valid ones stay visible with `isStale === true` until a
 *   fresh result for the new key arrives.
 * - Routes, diagnosis, chokepoints, and impacts are key-specific: they are
 *   CLEARED as soon as the scenario revision, stress revision, or an endpoint
 *   changes (Requirements 6.7, 13.2), so results of an older key can never be
 *   shown as current. They are therefore never stale, only present or absent.
 * - A result is accepted only when its request token matches the pending
 *   request and its `StateFreshnessKey` equals both the pending request's key
 *   and the current key (scenario revision, stress revision, origin,
 *   destination). It then replaces every result field in one returned state.
 *
 * FloodLine slice (`floodLine`)
 * - Holds the guided stage, the immutable `StressOverlay`, candidate/gauge
 *   selection, the accepted chokepoint and impact results, the command text,
 *   and `latestResponse`: the ONLY response field (one nullable command and
 *   response pair, replaced atomically, never appended).
 * - The existing `scenario`, `kpis`, `ranking`, `baselineRoute`,
 *   `floodSafeRoute`, and `diagnosis` fields stay where the current panels read
 *   them; they are accepted under the same `analysisKey`.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { IsolationDiagnosis, RouteOutcome } from "../analysis/analysisTypes";
import type { ChokepointResult } from "../analysis/chokepointDiscovery";
import type { StateFreshnessKey } from "../analysis/freshnessKey";
import type { FloodLineAnalysisResult } from "../analysis/floodLineResult";
import type { LiveKpis } from "../analysis/fragmentationKpis";
import type { GaugeRankingRow } from "../analysis/gaugeRanking";
import type { RouteAwareImpactResult } from "../analysis/routeImpact";
import type { ContractMismatch } from "../data/graphAssetTypes";
import type { GraphRecoveryAction } from "../data/graphQueryError";
import type { HwmId, IntersectionId } from "../data/graphTypes";
import { isGraphLoadError } from "../data/validatedGraphSession";
import type {
  GraphLoadError,
  LoaderPhase,
  LoaderProgress,
  ValidatedGraphSession,
} from "../data/validatedGraphSession";
import { createInitialStressOverlay } from "../scenario/stressController";
import type { ScenarioControllerState, ScenarioParameterChange } from "../scenario/scenarioController";
import type { PresetId, ScenarioOverlay, StressMutationErrorCode, StressOverlay } from "../scenario/scenarioTypes";

export type { StateFreshnessKey };
export type { FloodLineAnalysisResult, FloodLineAnalysisTimings, AnalysisExecutorKind } from "../analysis/floodLineResult";

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------

export type AppPhase = "booting" | "hydrating" | "validating" | "ready" | "analysis" | "error";

/** Loader phases a `GRAPH_PHASE` action may report. */
export type GraphBootPhase = "booting" | "hydrating" | "validating";

/** Position of a boot phase; `GRAPH_PHASE` may only move forward (or repeat). */
export const BOOT_PHASE_RANK: Readonly<Record<GraphBootPhase, number>> = Object.freeze({
  booting: 0,
  hydrating: 1,
  validating: 2,
});

export function isBootPhase(phase: AppPhase): phase is GraphBootPhase {
  return phase === "booting" || phase === "hydrating" || phase === "validating";
}

/** Phases in which the graph is usable and graph-dependent controls are enabled. */
export function isOperationalPhase(phase: AppPhase): phase is "ready" | "analysis" {
  return phase === "ready" || phase === "analysis";
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type UserFacingErrorKind = "graph-load" | "analysis";

/** Error shown to the user, with the diagnostic detail kept for output. */
export interface UserFacingError {
  readonly kind: UserFacingErrorKind;
  readonly code: string;
  /** Short heading. */
  readonly title: string;
  /** User-readable recovery message. */
  readonly message: string;
  /** Technical message for diagnostic output. */
  readonly technicalMessage: string;
  readonly recovery: GraphRecoveryAction;
  /** Technical diagnostic lines, preserved from the loader. */
  readonly diagnostics: readonly string[];
  /** Every contract difference; empty unless the graph contract failed. */
  readonly mismatches: readonly ContractMismatch[];
  /** Loader phase the failure happened in, when known. */
  readonly loaderPhase: LoaderPhase | null;
  /** Critical errors are announced assertively and cannot be dismissed. */
  readonly critical: boolean;
}

const LOAD_ERROR_TITLES: Readonly<Record<string, string>> = {
  aborted: "Graph loading was cancelled",
  asset: "Graph data could not be loaded",
  wasm: "The graph engine could not start",
  query: "A graph query failed",
  hydration: "The graph could not be loaded into the browser database",
  "contract-mismatch": "The graph does not match the audited data contract",
  snapshot: "The graph data is invalid",
  index: "The graph indexes could not be built",
  unexpected: "Graph loading failed",
};

/** Builds the user-facing error for a failed graph load, preserving all diagnostics. */
export function userFacingErrorFromGraphLoad(error: GraphLoadError): UserFacingError {
  const thrown: unknown = error;
  if (!isGraphLoadError(thrown)) {
    // Defensive: a caller dispatched something other than a typed loader failure.
    const detail = thrown instanceof Error ? thrown.message : String(thrown);
    return {
      kind: "graph-load",
      code: "GRAPH_LOAD_FAILED",
      title: LOAD_ERROR_TITLES["unexpected"] as string,
      message: "The graph could not be loaded. Reload the page to try again.",
      technicalMessage: detail,
      recovery: "reload",
      diagnostics: Object.freeze([detail]),
      mismatches: Object.freeze([]),
      loaderPhase: null,
      critical: true,
    };
  }
  return {
    kind: "graph-load",
    code: error.code,
    title: LOAD_ERROR_TITLES[error.kind] ?? (LOAD_ERROR_TITLES["unexpected"] as string),
    message: error.userMessage,
    technicalMessage: error.message,
    recovery: error.recovery,
    diagnostics: error.diagnostics,
    mismatches: error.mismatches,
    loaderPhase: error.phase,
    critical: true,
  };
}

/** Error for a failed analysis run; the last valid KPIs stay visible, marked stale. */
export function userFacingErrorFromAnalysis(technicalMessage: string): UserFacingError {
  return {
    kind: "analysis",
    code: "ANALYSIS_FAILED",
    title: "Analysis could not be completed",
    message:
      "The current scenario could not be analyzed. The last valid metrics are shown and marked out of date. Retry the analysis or reload the page.",
    technicalMessage,
    recovery: "retry",
    diagnostics: Object.freeze([technicalMessage]),
    mismatches: Object.freeze([]),
    loaderPhase: null,
    critical: false,
  };
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Scenario revision, stress revision, and endpoints a set of results was computed for. */
export type AnalysisKey = StateFreshnessKey;

/** The one analysis request whose result the reducer will accept: its token and its freshness key. */
export interface PendingAnalysis extends StateFreshnessKey {
  readonly requestToken: number;
}

/** Technical detail of a failed analysis, carried by `ANALYSIS_FAILED`. */
export interface AnalysisError {
  readonly message: string;
}

export type AnnouncementPriority = "polite" | "assertive";

// ---------------------------------------------------------------------------
// FloodLine state
// ---------------------------------------------------------------------------

/** Gauge identifier: the audited `hwm_id`. */
export type GaugeId = HwmId;

/** The four guided stages, in presentation order. */
export type GuidedStage = "baseline" | "stress" | "discover" | "decide";

export const GUIDED_STAGES: readonly GuidedStage[] = Object.freeze(["baseline", "stress", "discover", "decide"]);

export function isGuidedStage(value: unknown): value is GuidedStage {
  return typeof value === "string" && (GUIDED_STAGES as readonly string[]).includes(value);
}

/**
 * Kinds of the finite command vocabulary (design, "Finite intent boundary"). The intent parser
 * (task 7.1) owns the full `Intent` type; the reducer only needs the kind tag stored in
 * `LatestResponse`, so the tag union is declared here and the parser's kinds must be a subset.
 */
export type FloodLineIntentKind =
  | "select-stage"
  | "status"
  | "route"
  | "chokepoints"
  | "disable-intersection"
  | "restore-intersection"
  | "restore-all"
  | "reset-demo";

/** The latest operator command and grounded response. The only response state; replaced, never appended. */
export interface LatestResponse {
  readonly commandText: string;
  readonly responseText: string;
  readonly intentKind: FloodLineIntentKind | "unsupported";
  readonly responseId: string;
}

/** Shared detail model for a selected gauge (map selection and ranking-row selection). */
export interface GaugeDetailSurface {
  readonly gaugeId: GaugeId;
  readonly linkedIntersectionId: IntersectionId;
  /** Null when the linked intersection has no renderable coordinate (`coordinates unavailable`). */
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly rank: number;
  /** Simulated flooded road length in meters within one road hop of the linked intersection. */
  readonly simulatedImpact: number;
  readonly scenarioStatus: string;
  readonly disabled: boolean;
  readonly selected: boolean;
  readonly coordinatesAvailable: boolean;
}

export interface GaugeSelectionState {
  readonly gaugeId: GaugeId | null;
  readonly detail: GaugeDetailSurface | null;
}

export type FloodLineErrorCode = StressMutationErrorCode | "DEMO_ENDPOINT_UNAVAILABLE" | "CANDIDATE_UNAVAILABLE" | "GAUGE_UNAVAILABLE";

/** Typed, user-readable reason for the last rejected, no-op, or fallback FloodLine action. */
export interface FloodLineError {
  readonly code: FloodLineErrorCode;
  readonly message: string;
}

export interface FloodLineState {
  readonly stage: GuidedStage;
  readonly stress: StressOverlay;
  readonly selectedCandidateId: IntersectionId | null;
  readonly selectedGaugeId: GaugeId | null;
  readonly selectedGaugeDetail: GaugeDetailSurface | null;
  /** Accepted chokepoint result for `analysisKey`; null while pending, failed, or before the first result. */
  readonly candidates: ChokepointResult | null;
  /** Accepted route-aware impacts for `analysisKey`; null under the same conditions as `candidates`. */
  readonly impacts: RouteAwareImpactResult | null;
  /** True while analysis for the current key is outstanding (mirrors `phase === "analysis"`). */
  readonly pending: boolean;
  readonly error: FloodLineError | null;
  /** Current command input text. */
  readonly intentText: string;
  /** The only response field; a new command atomically replaces the prior pair. */
  readonly latestResponse: LatestResponse | null;
}

/** FloodLine state of a fresh graph session: Baseline, revision-zero empty stress overlay, nothing selected. */
export function createInitialFloodLineState(stress: StressOverlay = createInitialStressOverlay()): FloodLineState {
  return {
    stage: "baseline",
    stress,
    selectedCandidateId: null,
    selectedGaugeId: null,
    selectedGaugeDetail: null,
    candidates: null,
    impacts: null,
    pending: false,
    error: null,
    intentText: "",
    latestResponse: null,
  };
}

export interface AppState {
  readonly phase: AppPhase;
  /** Latest loader progress while booting; null otherwise. */
  readonly loaderProgress: LoaderProgress | null;
  /** The validated session (by reference). Null until `GRAPH_READY` and after a failure. */
  readonly graph: ValidatedGraphSession | null;
  /** Overlay of the current scenario (same object as `scenarioState.overlay`). */
  readonly scenario: ScenarioOverlay | null;
  /** Controller state: active preset, Custom marker, reset preset, overlay. */
  readonly scenarioState: ScenarioControllerState | null;
  /** Visible message for the last rejected scenario input; null once a valid input is applied. */
  readonly scenarioError: string | null;

  /** KPIs of the scenario before the one in `kpis`; null when there is none. */
  readonly previousKpis: LiveKpis | null;
  readonly kpis: LiveKpis | null;
  /** Why `kpis` is null although a result arrived; null otherwise. */
  readonly kpiUnavailableReason: string | null;
  readonly ranking: readonly GaugeRankingRow[];

  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  /** Visible message for the last rejected endpoint selection. */
  readonly endpointError: string | null;
  /** Always for the current scenario revision and endpoints, or null (cleared on any change). */
  readonly baselineRoute: RouteOutcome | null;
  readonly floodSafeRoute: RouteOutcome | null;
  readonly diagnosis: IsolationDiagnosis | null;

  /** FloodLine slice: stage, stress overlay, selection, chokepoints, impacts, command text, `latestResponse`. */
  readonly floodLine: FloodLineState;

  /** What the visible results were computed for; null before the first result. */
  readonly analysisKey: AnalysisKey | null;
  readonly pendingAnalysis: PendingAnalysis | null;
  /** Key of the last failed analysis; stops automatic retries until `RETRY_ANALYSIS` or a change. */
  readonly failedAnalysisKey: AnalysisKey | null;
  /** Duration of the last accepted analysis, for diagnostics. */
  readonly lastAnalysisDurationMs: number | null;

  /** Graph-load error (terminal, not dismissible) or analysis error (dismissible). */
  readonly error: UserFacingError | null;

  /** Text for the accessible status region. */
  readonly announcement: string;
  /** Increments with every announcement so identical text is announced again. */
  readonly announcementId: number;
  readonly announcementPriority: AnnouncementPriority;
}

export function createInitialAppState(): AppState {
  return {
    phase: "booting",
    loaderProgress: null,
    graph: null,
    scenario: null,
    scenarioState: null,
    scenarioError: null,
    previousKpis: null,
    kpis: null,
    kpiUnavailableReason: null,
    ranking: [],
    originId: null,
    destinationId: null,
    endpointError: null,
    baselineRoute: null,
    floodSafeRoute: null,
    diagnosis: null,
    floodLine: createInitialFloodLineState(),
    analysisKey: null,
    pendingAnalysis: null,
    failedAnalysisKey: null,
    lastAnalysisDurationMs: null,
    error: null,
    announcement: "",
    announcementId: 0,
    announcementPriority: "polite",
  };
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** The state-changing commands the finite vocabulary can request; each maps to one visible-control action. */
export type FloodLineIntentMutation =
  | { readonly kind: "select-stage"; readonly stage: GuidedStage }
  | { readonly kind: "disable-intersection"; readonly intersectionId: unknown }
  | { readonly kind: "restore-intersection"; readonly intersectionId: unknown }
  | { readonly kind: "restore-all" }
  | { readonly kind: "reset-demo" };

export type AppAction =
  /** Loader progress; may only move forward through boot phases. */
  | { readonly type: "GRAPH_PHASE"; readonly phase: GraphBootPhase; readonly progress?: LoaderProgress | null }
  /** The loader produced a validated session. */
  | { readonly type: "GRAPH_READY"; readonly session: ValidatedGraphSession }
  | { readonly type: "GRAPH_FAILED"; readonly error: GraphLoadError }
  | { readonly type: "SELECT_PRESET"; readonly presetId: PresetId }
  | { readonly type: "SET_SEVERITY"; readonly severity: number }
  | { readonly type: "SET_PARAMETERS"; readonly change: ScenarioParameterChange }
  | { readonly type: "CLEAR_CONDITIONS" }
  | { readonly type: "SELECT_ORIGIN"; readonly intersectionId: IntersectionId | null }
  | { readonly type: "SELECT_DESTINATION"; readonly intersectionId: IntersectionId | null }
  // --- FloodLine (design, "Actions and transitions") ---------------------------------------
  /** Presentation only: changes `floodLine.stage` and nothing else. */
  | { readonly type: "FLOODLINE_SELECT_STAGE"; readonly stage: GuidedStage }
  /** `intersectionId` is validated by the stress controller (unknown/invalid/duplicate are typed no-ops). */
  | { readonly type: "FLOODLINE_DISABLE_INTERSECTION"; readonly intersectionId: unknown }
  | { readonly type: "FLOODLINE_RESTORE_INTERSECTION"; readonly intersectionId: unknown }
  /** Clears closures; keeps scenario and endpoints. One stress revision step only when non-empty. */
  | { readonly type: "FLOODLINE_RESTORE_ALL" }
  /** Documented demo preset and endpoints, no closures, Baseline, selection and `latestResponse` cleared. */
  | { readonly type: "FLOODLINE_RESET_DEMO" }
  /** Local selection among accepted candidates; never starts analysis or changes a revision. */
  | { readonly type: "FLOODLINE_SELECT_CANDIDATE"; readonly intersectionId: IntersectionId | null }
  /** Local Gauge_Selection; never starts analysis or changes a revision. */
  | {
      readonly type: "FLOODLINE_SELECT_GAUGE";
      readonly gaugeId: GaugeId | null;
      readonly source: "map" | "ranking" | "keyboard";
    }
  | { readonly type: "FLOODLINE_SET_INTENT_TEXT"; readonly text: string }
  /**
   * Applies one already-resolved command: the optional `mutation` goes through exactly the same
   * transition as the visible control, then `response` atomically replaces `latestResponse` and the
   * command text is cleared. The intent parser and grounded response generator (task 7) build
   * `response` (and may preview the mutation by running `appReducer` on the matching action); the
   * reducer imports neither. A `reset-demo` mutation clears `latestResponse` instead of setting it.
   */
  | {
      readonly type: "FLOODLINE_APPLY_INTENT";
      readonly response: LatestResponse;
      readonly mutation?: FloodLineIntentMutation;
    }

  // --- Analysis ------------------------------------------------------------------------------
  /** The coordinator accepted a request; `requestToken` is `coordinator.latestRequestToken`. */
  | { readonly type: "ANALYSIS_STARTED"; readonly requestToken: number; readonly key: StateFreshnessKey }
  /** Accepted only when `token` and every `result.key` field match the pending request and current state. */
  | { readonly type: "ANALYSIS_COMPLETED"; readonly token: number; readonly result: FloodLineAnalysisResult }
  | {
      readonly type: "ANALYSIS_FAILED";
      readonly token: number;
      readonly key: StateFreshnessKey;
      readonly error: AnalysisError;
    }
  /** Re-enables automatic analysis after `ANALYSIS_FAILED` for the current key. */
  | { readonly type: "RETRY_ANALYSIS" }
  | { readonly type: "ANNOUNCE"; readonly message: string; readonly priority?: AnnouncementPriority }
  /** Clears dismissible messages (scenario, endpoint, analysis). A graph-load error stays. */
  | { readonly type: "DISMISS_ERROR" };
