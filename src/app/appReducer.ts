/**
 * Pure application reducer (design.md, "React application shell" and the
 * FloodLine "Actions and transitions" / "Stage, disruption, and freshness
 * behavior" sections).
 *
 * Rules
 * - Graph phases are monotonic: `GRAPH_PHASE` only moves forward through
 *   `booting -> hydrating -> validating`; `GRAPH_READY` is accepted only
 *   before `ready`; `error` is terminal (the first failure and its
 *   diagnostics are kept; later graph actions are ignored).
 * - `GRAPH_FAILED` contains the failure: the session reference, scenario,
 *   results, and endpoints are dropped (the caller disposes the session),
 *   the typed error with all diagnostics is kept, and no graph-dependent
 *   action is accepted afterwards.
 * - Scenario, endpoint, and FloodLine actions are ignored (the same state
 *   object is returned) unless the phase is `ready` or `analysis`.
 * - `GRAPH_READY` opens on Baseline with an empty revision-zero stress overlay
 *   (created through the stress controller) and the demo scenario/endpoints.
 * - An invalid scenario input keeps the last valid scenario and every
 *   result; only `scenarioError` (which states the accepted range 0 through
 *   100 for severity) and the announcement change.
 * - Any accepted scenario, endpoint, or stress change (one shared `invalidate`
 *   step) clears routes, diagnosis, chokepoints, impacts, and the selected
 *   candidate immediately and drops the pending request and failed key, so a
 *   late result for the old key is rejected. KPIs and ranking stay visible
 *   but stale. Invalid and no-op changes keep every result by reference and
 *   change only the typed error and the announcement.
 * - An analysis result is accepted only for the pending request token, when
 *   its `StateFreshnessKey` (scenario revision, stress revision, origin,
 *   destination) equals both the pending request's key and the current key.
 *   It replaces `previousKpis`, `kpis`, ranking, routes, diagnosis,
 *   chokepoints, impacts, and `analysisKey` in a single returned state.
 *   `previousKpis` becomes the prior `kpis` only when the result is for a
 *   different scenario or stress revision than the current `kpis`; recomputing
 *   the same revisions (for example after an endpoint change) keeps the
 *   earlier comparison base, so direction indicators never compare a state
 *   with itself.
 * - Results are "current" only while the bundle is complete: a full accepted
 *   bundle always has `floodLine.candidates !== null`, and every invalidation
 *   clears it. `analysisIsOutdated` therefore also holds when the key matches
 *   but the bundle was cleared (for example endpoints changed and changed
 *   back), which re-schedules analysis.
 * - `FLOODLINE_SELECT_STAGE`, `_SELECT_CANDIDATE`, `_SELECT_GAUGE`, and
 *   `_SET_INTENT_TEXT` are local: they never start analysis or change a
 *   revision, and they keep every current-key result by reference.
 * - `FLOODLINE_RESTORE_ALL` keeps the scenario and endpoints, clears closures,
 *   and bumps the stress revision once only when the set was non-empty; with an
 *   empty set it only announces. `FLOODLINE_RESET_DEMO` additionally restores
 *   the demo preset and endpoints (or a typed fallback with the endpoint
 *   unset), clears selection, command text, and `latestResponse`, and returns
 *   to Baseline, in one transition with no reload and no graph rehydration.
 * - `FLOODLINE_APPLY_INTENT` runs the optional mutation through exactly the
 *   same transition as the visible control, then atomically replaces
 *   `latestResponse` (cleared instead after reset-demo).
 *
 * Purity: the reducer reads the session's immutable data and builds scenario
 * and stress controllers through `WeakMap` caches keyed by session. It performs
 * no I/O, clock reads, or randomness. A disposed session is treated as
 * unusable.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import { sameFreshnessKey } from "../analysis/freshnessKey";
import type { StateFreshnessKey } from "../analysis/freshnessKey";
import type { ScenarioController, ScenarioTransitionResult } from "../scenario/scenarioController";
import { createScenarioController, summarizeScenario } from "../scenario/scenarioController";
import { createStressController } from "../scenario/stressController";
import { DEFAULT_PRESET_ID, DEMO_DESTINATION_ID, DEMO_ORIGIN_ID } from "../scenario/demoDefaults";
import type { StressController, StressOverlay, StressTransition } from "../scenario/scenarioTypes";
import type { ValidatedGraphSession } from "../data/validatedGraphSession";
import {
  analysisFailedAnnouncement,
  analysisRetryAnnouncement,
  candidateSelectedAnnouncement,
  candidateUnavailableAnnouncement,
  criticalErrorAnnouncement,
  endpointAnnouncement,
  gaugeSelectedAnnouncement,
  gaugeUnavailableAnnouncement,
  graphReadyAnnouncement,
  intersectionDisabledAnnouncement,
  intersectionRestoredAnnouncement,
  invalidEndpointAnnouncement,
  kpiUpdateAnnouncement,
  resetDemoAnnouncement,
  restoreAllAnnouncement,
  restoreAllEmptyAnnouncement,
  routeAvailabilityAnnouncement,
  scenarioChangedAnnouncement,
  stageAnnouncement,
  stressRejectedAnnouncement,
} from "./announcements";
import {
  BOOT_PHASE_RANK,
  createInitialAppState,
  createInitialFloodLineState,
  isBootPhase,
  isGuidedStage,
  isOperationalPhase,
  userFacingErrorFromAnalysis,
  userFacingErrorFromGraphLoad,
} from "./appState";
import type {
  AnnouncementPriority,
  AppAction,
  AppPhase,
  AppState,
  FloodLineError,
  FloodLineIntentMutation,
  FloodLineState,
  GaugeDetailSurface,
  GaugeId,
  GuidedStage,
  PendingAnalysis,
  UserFacingError,
} from "./appState";
import type { FloodLineAnalysisResult } from "../analysis/floodLineResult";
import { refreshPendingResponse } from "../features/floodline/groundedResponse";
import { buildGaugeDetailSurface } from "./gaugeDetailSurface";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const controllerCache = new WeakMap<ValidatedGraphSession, ScenarioController>();
const stressControllerCache = new WeakMap<ValidatedGraphSession, StressController>();

function controllerFor(session: ValidatedGraphSession): ScenarioController {
  let controller = controllerCache.get(session);
  if (controller === undefined) {
    controller = createScenarioController(session.snapshot);
    controllerCache.set(session, controller);
  }
  return controller;
}

function stressControllerFor(session: ValidatedGraphSession): StressController {
  let controller = stressControllerCache.get(session);
  if (controller === undefined) {
    controller = createStressController(session.indexes);
    stressControllerCache.set(session, controller);
  }
  return controller;
}

function announce(
  state: AppState,
  message: string,
  priority: AnnouncementPriority = "polite",
): Pick<AppState, "announcement" | "announcementId" | "announcementPriority"> {
  return { announcement: message, announcementId: state.announcementId + 1, announcementPriority: priority };
}

/** Graph and scenario usable: operational phase, live session, scenario present. */
function isOperational(state: AppState): state is AppState & {
  readonly graph: ValidatedGraphSession;
  readonly scenarioState: NonNullable<AppState["scenarioState"]>;
  readonly scenario: NonNullable<AppState["scenario"]>;
} {
  return (
    isOperationalPhase(state.phase) &&
    state.graph !== null &&
    !state.graph.disposed &&
    state.scenarioState !== null &&
    state.scenario !== null
  );
}

/** The freshness key of the current scenario, stress overlay, and endpoints; null before a scenario exists. */
export function currentAnalysisKey(state: AppState): StateFreshnessKey | null {
  if (state.scenario === null) return null;
  return {
    scenarioRevision: state.scenario.revision,
    stressRevision: state.floodLine.stress.revision,
    originId: state.originId,
    destinationId: state.destinationId,
  };
}

/**
 * True when the visible results are not a complete bundle for the current key: no accepted key yet,
 * a different scenario revision, stress revision, or endpoint, or a key match whose route/chokepoint
 * bundle was cleared by an invalidation (the bundle is complete exactly when `candidates` is set).
 */
export function analysisIsOutdated(state: AppState): boolean {
  const key = currentAnalysisKey(state);
  if (key === null) return false;
  return !sameFreshnessKey(state.analysisKey, key) || state.floodLine.candidates === null;
}

/** Drops analysis errors (they belong to the analysis that was just superseded). */
function withoutAnalysisError(error: UserFacingError | null): UserFacingError | null {
  return error !== null && error.kind === "analysis" ? null : error;
}

function stateAfterInvalidation(next: AppState): AppState {
  const phase: AppPhase = analysisIsOutdated(next) ? "analysis" : "ready";
  return next.phase === phase ? next : { ...next, phase };
}

/** `floodLine.pending` mirrors the `analysis` phase; kept in sync after every action. */
function syncFloodLinePending(state: AppState): AppState {
  const pending = state.phase === "analysis";
  return state.floodLine.pending === pending ? state : { ...state, floodLine: { ...state.floodLine, pending } };
}

/** Detail model of the selected gauge for the current ranking, overlay, and stress; null when not buildable. */
function gaugeDetailFor(state: AppState, gaugeId: GaugeId): GaugeDetailSurface | null {
  if (state.graph === null || state.graph.disposed || state.scenario === null) return null;
  const row = state.ranking.find((candidate) => candidate.hwm_id === gaugeId);
  if (row === undefined) return null;
  return buildGaugeDetailSurface({
    row,
    indexes: state.graph.indexes,
    scenario: state.scenario,
    stress: state.floodLine.stress,
  });
}

interface InvalidateOptions {
  readonly priority?: AnnouncementPriority;
  /** Typed reason to keep on `floodLine.error` after the change (for example the reset-demo endpoint fallback). */
  readonly floodLineError?: FloodLineError | null;
}

/**
 * The one transition every accepted scenario, endpoint, or stress change goes through (design,
 * "Stage, disruption, and freshness behavior"): clear route, diagnosis, chokepoint, impact, and
 * candidate presentation, drop the pending request and failed key, keep scenario-wide KPIs and
 * ranking (now stale), refresh the selected gauge's detail, and announce.
 */
function invalidate(next: AppState, message: string, options: InvalidateOptions = {}): AppState {
  const selectedGaugeId = next.floodLine.selectedGaugeId;
  const refreshed = selectedGaugeId === null ? null : gaugeDetailFor(next, selectedGaugeId);
  return stateAfterInvalidation({
    ...next,
    baselineRoute: null,
    floodSafeRoute: null,
    diagnosis: null,
    pendingAnalysis: null,
    failedAnalysisKey: null,
    error: withoutAnalysisError(next.error),
    floodLine: {
      ...next.floodLine,
      candidates: null,
      impacts: null,
      selectedCandidateId: null,
      selectedGaugeDetail: refreshed ?? next.floodLine.selectedGaugeDetail,
      error: options.floodLineError ?? null,
    },
    ...announce(next, message, options.priority ?? "polite"),
  });
}

// ---------------------------------------------------------------------------
// Graph actions
// ---------------------------------------------------------------------------

function onGraphPhase(state: AppState, action: Extract<AppAction, { type: "GRAPH_PHASE" }>): AppState {
  if (!isBootPhase(state.phase)) return state;
  if (BOOT_PHASE_RANK[action.phase] < BOOT_PHASE_RANK[state.phase]) return state;
  const progress = action.progress ?? null;
  if (progress !== null && progress.phase !== action.phase) return state;
  if (action.phase === state.phase && progress === state.loaderProgress) return state;
  return { ...state, phase: action.phase, loaderProgress: progress };
}

function onGraphReady(state: AppState, session: ValidatedGraphSession): AppState {
  if (!isBootPhase(state.phase)) return state;
  if (session.disposed) return state;
  try {
    const controller = controllerFor(session);
    // The app opens on the demo scenario (Helene Historic Peak) with the demo endpoints selected.
    // A fresh session starts at revision 0 with Clear Conditions; applying the default preset is
    // one ordinary transition, so the revision is 1 and no analysis result exists yet.
    const initial = controller.createInitialState();
    const applied = controller.selectPreset(initial, DEFAULT_PRESET_ID);
    const scenarioState = applied.status === "applied" ? applied.state : initial;
    const endpoints = demoEndpointsIn(session);
    const counts = session.inventory;
    return {
      ...state,
      phase: "ready",
      loaderProgress: null,
      graph: session,
      scenarioState,
      scenario: scenarioState.overlay,
      scenarioError: null,
      originId: endpoints.originId,
      destinationId: endpoints.destinationId,
      // FloodLine starts at Baseline with an empty revision-zero stress overlay from the controller.
      floodLine: createInitialFloodLineState(stressControllerFor(session).createInitialOverlay()),
      error: null,
      ...announce(state, graphReadyAnnouncement(counts)),
    };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const error: UserFacingError = {
      kind: "graph-load",
      code: "GRAPH_SCENARIO_INIT_FAILED",
      title: "The initial scenario could not be built",
      message: "The graph loaded but the starting scenario could not be calculated. Reload the page to try again.",
      technicalMessage: detail,
      recovery: "reload",
      diagnostics: Object.freeze([detail]),
      mismatches: Object.freeze([]),
      loaderPhase: "ready",
      critical: true,
    };
    return failedState(state, error);
  }
}

/**
 * Demo endpoints present in `session`. `GRAPH_READY` keeps its documented all-or-nothing behavior
 * (both endpoints or neither); `FLOODLINE_RESET_DEMO` uses `demoEndpointsIn` per endpoint so that
 * only the unresolved endpoint is left unset.
 */
function demoEndpointsIn(session: ValidatedGraphSession): {
  readonly originId: number | null;
  readonly destinationId: number | null;
} {
  const has = (id: number): boolean => session.indexes.intersectionById.has(id);
  if (!has(DEMO_ORIGIN_ID) || !has(DEMO_DESTINATION_ID)) return { originId: null, destinationId: null };
  return { originId: DEMO_ORIGIN_ID, destinationId: DEMO_DESTINATION_ID };
}

function failedState(state: AppState, error: UserFacingError): AppState {
  return {
    ...createInitialAppState(),
    phase: "error",
    error,
    ...announce(state, criticalErrorAnnouncement(error), "assertive"),
  };
}

function onGraphFailed(state: AppState, action: Extract<AppAction, { type: "GRAPH_FAILED" }>): AppState {
  if (state.phase === "error") return state;
  return failedState(state, userFacingErrorFromGraphLoad(action.error));
}

// ---------------------------------------------------------------------------
// Scenario actions
// ---------------------------------------------------------------------------

function onScenarioTransition(state: AppState, result: ScenarioTransitionResult): AppState {
  switch (result.status) {
    case "rejected": {
      const message = result.error?.message ?? "The scenario input was rejected.";
      return { ...state, scenarioError: message, ...announce(state, message, "assertive") };
    }
    case "unchanged":
      return state.scenarioError === null ? state : { ...state, scenarioError: null };
    case "applied": {
      // The revision changed, so the visible KPIs and ranking are now out of date and every
      // route, diagnosis, chokepoint, and impact of the previous scenario is withdrawn
      // (Requirements 6.7, 13.2).
      return invalidate(
        {
          ...state,
          scenarioState: result.state,
          scenario: result.state.overlay,
          scenarioError: null,
        },
        scenarioChangedAnnouncement(summarizeScenario(result.state), result.clearedAnnotations),
      );
    }
  }
}

function runScenarioAction(
  state: AppState,
  apply: (controller: ScenarioController, current: NonNullable<AppState["scenarioState"]>) => ScenarioTransitionResult,
): AppState {
  if (!isOperational(state)) return state;
  let result: ScenarioTransitionResult;
  try {
    result = apply(controllerFor(state.graph), state.scenarioState);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const message = `The scenario could not be applied: ${detail} The previous scenario is unchanged.`;
    return { ...state, scenarioError: message, ...announce(state, message, "assertive") };
  }
  return onScenarioTransition(state, result);
}

// ---------------------------------------------------------------------------
// Endpoint actions
// ---------------------------------------------------------------------------

function onSelectEndpoint(state: AppState, role: "origin" | "destination", id: number | null): AppState {
  if (!isOperational(state)) return state;

  if (id !== null) {
    let known = false;
    try {
      known = Number.isSafeInteger(id) && state.graph.indexes.intersectionById.has(id);
    } catch {
      known = false;
    }
    if (!known) {
      const message = invalidEndpointAnnouncement(role, id);
      return { ...state, endpointError: message, ...announce(state, message, "assertive") };
    }
  }

  const current = role === "origin" ? state.originId : state.destinationId;
  if (id === current) return state.endpointError === null ? state : { ...state, endpointError: null };

  // Any endpoint change is a new freshness key: routes, diagnosis, chokepoints, and impacts are
  // withdrawn and analysis is rescheduled, even when only one endpoint is selected.
  return invalidate(
    {
      ...state,
      originId: role === "origin" ? id : state.originId,
      destinationId: role === "destination" ? id : state.destinationId,
      endpointError: null,
    },
    endpointAnnouncement(role, id),
  );
}

// ---------------------------------------------------------------------------
// Analysis actions
// ---------------------------------------------------------------------------

function matchesPending(pending: PendingAnalysis | null, token: number, key: StateFreshnessKey): boolean {
  return pending !== null && pending.requestToken === token && sameFreshnessKey(pending, key);
}

function onAnalysisStarted(state: AppState, requestToken: number, key: StateFreshnessKey): AppState {
  if (!isOperational(state)) return state;
  if (!sameFreshnessKey(key, currentAnalysisKey(state))) return state;
  const pending = state.pendingAnalysis;
  if (matchesPending(pending, requestToken, key)) {
    return state.phase === "analysis" ? state : { ...state, phase: "analysis" };
  }
  return { ...state, phase: "analysis", pendingAnalysis: { requestToken, ...key } };
}

function candidateIdsOf(result: FloodLineAnalysisResult): ReadonlySet<number> {
  const ids = new Set<number>();
  for (const candidate of result.chokepoints.candidates) ids.add(candidate.intersectionId);
  for (const impact of result.impacts.impacts) ids.add(impact.candidateId);
  return ids;
}

function onAnalysisFresh(state: AppState, token: number, result: FloodLineAnalysisResult): AppState {
  if (!isOperational(state)) return state;
  const key = result.key;
  if (!matchesPending(state.pendingAnalysis, token, key)) return state;
  if (!sameFreshnessKey(key, currentAnalysisKey(state))) return state;

  const sameRevisionsAsKpis =
    state.analysisKey !== null &&
    state.analysisKey.scenarioRevision === key.scenarioRevision &&
    state.analysisKey.stressRevision === key.stressRevision;
  const kpis = result.kpis.status === "available" ? result.kpis.value : null;
  const kpiUnavailableReason = result.kpis.status === "available" ? null : result.kpis.reason;
  const revisionChanged = !sameRevisionsAsKpis;

  let message: string | null = null;
  if (key.originId !== null && key.destinationId !== null) {
    message = routeAvailabilityAnnouncement({
      originId: key.originId,
      destinationId: key.destinationId,
      baselineRoute: result.baselineRoute,
      floodSafeRoute: result.floodSafeRoute,
      diagnosis: result.diagnosis,
    });
  } else if (revisionChanged) {
    message = kpiUpdateAnnouncement(kpis, kpiUnavailableReason);
  }

  // Selection that depends on the replaced results: keep it only while it is still present.
  const rows = result.ranking.rows;
  const candidateIds = candidateIdsOf(result);
  const selectedCandidateId =
    state.floodLine.selectedCandidateId !== null && candidateIds.has(state.floodLine.selectedCandidateId)
      ? state.floodLine.selectedCandidateId
      : null;
  let selectedGaugeId: GaugeId | null = state.floodLine.selectedGaugeId;
  let selectedGaugeDetail: GaugeDetailSurface | null = state.floodLine.selectedGaugeDetail;
  if (selectedGaugeId !== null) {
    const row = rows.find((candidate) => candidate.hwm_id === selectedGaugeId);
    if (row === undefined) {
      message = `${message === null ? "" : `${message} `}${gaugeUnavailableAnnouncement(selectedGaugeId, true)}`;
      selectedGaugeId = null;
      selectedGaugeDetail = null;
    } else {
      selectedGaugeDetail = buildGaugeDetailSurface({
        row,
        indexes: state.graph.indexes,
        scenario: state.scenario,
        stress: state.floodLine.stress,
      });
    }
  }

  return {
    ...state,
    phase: "ready",
    // Atomic update: previous KPIs are the prior current ones, taken only on a revision change.
    previousKpis: sameRevisionsAsKpis ? state.previousKpis : state.kpis,
    kpis,
    kpiUnavailableReason,
    ranking: rows,
    baselineRoute: result.baselineRoute,
    floodSafeRoute: result.floodSafeRoute,
    diagnosis: result.diagnosis,
    analysisKey: key,
    pendingAnalysis: null,
    failedAnalysisKey: null,
    lastAnalysisDurationMs: result.durationMs,
    error: withoutAnalysisError(state.error),
    floodLine: {
      ...state.floodLine,
      candidates: result.chokepoints,
      impacts: result.impacts,
      selectedCandidateId,
      selectedGaugeId,
      selectedGaugeDetail,
      // A mutation response written while analysis was pending now shows the finished route distances.
      latestResponse:
        refreshPendingResponse(state.floodLine.latestResponse, {
          originId: key.originId,
          destinationId: key.destinationId,
          baselineRoute: result.baselineRoute,
          floodSafeRoute: result.floodSafeRoute,
        }) ?? state.floodLine.latestResponse,
    },
    ...(message === null ? {} : announce(state, message)),
  };
}

function onAnalysisFailed(state: AppState, token: number, key: StateFreshnessKey, detail: string): AppState {
  if (!isOperational(state)) return state;
  if (!matchesPending(state.pendingAnalysis, token, key)) return state;
  if (!sameFreshnessKey(key, currentAnalysisKey(state))) return state;
  const error = userFacingErrorFromAnalysis(detail);
  return {
    ...state,
    phase: "ready",
    pendingAnalysis: null,
    failedAnalysisKey: currentAnalysisKey(state),
    error,
    ...announce(state, analysisFailedAnnouncement(), "assertive"),
  };
}

// ---------------------------------------------------------------------------
// FloodLine actions
// ---------------------------------------------------------------------------

function onSelectStage(state: AppState, stage: GuidedStage): AppState {
  if (!isOperational(state)) return state;
  if (!isGuidedStage(stage) || stage === state.floodLine.stage) return state;
  // Presentation only: scenario, stress, endpoints, and every current-key result are untouched.
  return { ...state, floodLine: { ...state.floodLine, stage }, ...announce(state, stageAnnouncement(stage)) };
}

/** Invalid and no-op stress actions: previous overlay and every result stay; only the typed error and announcement change. */
function onStressNotApplied(state: AppState, transition: StressTransition): AppState {
  const error = transition.error;
  if (error === null) return state;
  const floodLineError: FloodLineError = { code: error.code, message: error.message };
  return {
    ...state,
    floodLine: { ...state.floodLine, error: floodLineError },
    ...announce(
      state,
      stressRejectedAnnouncement(error.message),
      transition.status === "rejected" ? "assertive" : "polite",
    ),
  };
}

function runStressAction(
  state: AppState,
  apply: (controller: StressController, overlay: StressOverlay) => StressTransition,
  announceApplied: (next: AppState, previous: StressOverlay) => string,
): AppState {
  if (!isOperational(state)) return state;
  let transition: StressTransition;
  try {
    transition = apply(stressControllerFor(state.graph), state.floodLine.stress);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const message = `The disruption could not be applied: ${detail} The disabled intersections are unchanged.`;
    return { ...state, floodLine: { ...state.floodLine, error: { code: "INVALID_INTERSECTION_ID", message } }, ...announce(state, message, "assertive") };
  }
  if (transition.status !== "applied") return onStressNotApplied(state, transition);
  const previous = state.floodLine.stress;
  const next: AppState = { ...state, floodLine: { ...state.floodLine, stress: transition.overlay } };
  return invalidate(next, announceApplied(next, previous));
}

function onRestoreAll(state: AppState): AppState {
  if (!isOperational(state)) return state;
  const overlay = state.floodLine.stress;
  if (overlay.disabledIntersectionIds.length === 0) {
    // Identity for every result and revision; only the polite announcement changes.
    return { ...state, ...announce(state, restoreAllEmptyAnnouncement()) };
  }
  return runStressAction(
    state,
    (controller, current) => controller.restoreAll(current),
    (next, previous) =>
      restoreAllAnnouncement(
        previous.disabledIntersectionIds.length,
        next.scenario?.revision ?? 0,
        next.floodLine.stress.revision,
      ),
  );
}

function onResetDemo(state: AppState): AppState {
  if (!isOperational(state)) return state;
  const session = state.graph;
  let scenarioResult: ScenarioTransitionResult;
  let stressResult: StressTransition;
  try {
    scenarioResult = controllerFor(session).selectPreset(state.scenarioState, DEFAULT_PRESET_ID);
    stressResult = stressControllerFor(session).restoreAll(state.floodLine.stress);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const message = `The demo could not be reset: ${detail} The current state is unchanged.`;
    return { ...state, scenarioError: message, ...announce(state, message, "assertive") };
  }
  // `unchanged` and `rejected` results carry the identical input state.
  const scenarioState = scenarioResult.state;
  const has = (id: number): boolean => session.indexes.intersectionById.has(id);
  const originId = has(DEMO_ORIGIN_ID) ? DEMO_ORIGIN_ID : null;
  const destinationId = has(DEMO_DESTINATION_ID) ? DEMO_DESTINATION_ID : null;
  const missingEndpoints = [
    ...(originId === null ? ["origin"] : []),
    ...(destinationId === null ? ["destination"] : []),
  ];
  const fallbackError: FloodLineError | null =
    missingEndpoints.length === 0
      ? null
      : {
          code: "DEMO_ENDPOINT_UNAVAILABLE",
          message: `The demo ${missingEndpoints.join(" and ")} could not be found in the loaded graph and ${missingEndpoints.length === 1 ? "is" : "are"} left unset.`,
        };

  const base: AppState = {
    ...state,
    scenarioState,
    scenario: scenarioState.overlay,
    scenarioError: null,
    originId,
    destinationId,
    endpointError: null,
    // Fresh FloodLine slice at Baseline: selection, command text, and `latestResponse` cleared. Accepted
    // chokepoint/impact results are carried over below only when the key did not change.
    floodLine: {
      ...createInitialFloodLineState(stressResult.overlay),
      candidates: state.floodLine.candidates,
      impacts: state.floodLine.impacts,
      error: fallbackError,
    },
  };
  const keyChanged = !sameFreshnessKey(currentAnalysisKey(state), currentAnalysisKey(base));
  const message = resetDemoAnnouncement({
    presetName: summarizeScenario(scenarioState).activeLabel,
    removedCount: state.floodLine.stress.disabledIntersectionIds.length,
    missingEndpoints,
    analysisPending: keyChanged,
    scenarioRevision: scenarioState.overlay.revision,
    stressRevision: stressResult.overlay.revision,
  });
  // Same key: the current results stay valid (nothing to recompute). Otherwise the shared
  // invalidation step withdraws them and schedules fresh analysis.
  return keyChanged
    ? invalidate(base, message, { floodLineError: fallbackError })
    : { ...base, ...announce(state, message) };
}

function onSelectCandidate(state: AppState, intersectionId: number | null): AppState {
  if (!isOperational(state)) return state;
  const floodLine = state.floodLine;
  if (intersectionId === floodLine.selectedCandidateId) return state;
  if (intersectionId === null) {
    return { ...state, floodLine: { ...floodLine, selectedCandidateId: null }, ...announce(state, candidateSelectedAnnouncement(null)) };
  }
  const known =
    floodLine.candidates?.candidates.some((candidate) => candidate.intersectionId === intersectionId) === true ||
    floodLine.impacts?.impacts.some((impact) => impact.candidateId === intersectionId) === true;
  if (!known) {
    const message = candidateUnavailableAnnouncement(intersectionId);
    return {
      ...state,
      floodLine: { ...floodLine, error: { code: "CANDIDATE_UNAVAILABLE", message } },
      ...announce(state, message),
    };
  }
  return {
    ...state,
    floodLine: { ...floodLine, selectedCandidateId: intersectionId, error: null },
    ...announce(state, candidateSelectedAnnouncement(intersectionId)),
  };
}

function onSelectGauge(state: AppState, gaugeId: GaugeId | null): AppState {
  if (!isOperational(state)) return state;
  const floodLine = state.floodLine;
  if (gaugeId === null) {
    if (floodLine.selectedGaugeId === null && floodLine.selectedGaugeDetail === null) return state;
    return {
      ...state,
      floodLine: { ...floodLine, selectedGaugeId: null, selectedGaugeDetail: null },
      ...announce(state, gaugeSelectedAnnouncement(null)),
    };
  }
  if (gaugeId === floodLine.selectedGaugeId && floodLine.selectedGaugeDetail !== null) return state;
  const detail = gaugeDetailFor(state, gaugeId);
  if (detail === null) {
    const message = gaugeUnavailableAnnouncement(gaugeId, false);
    return {
      ...state,
      floodLine: { ...floodLine, error: { code: "GAUGE_UNAVAILABLE", message } },
      ...announce(state, message),
    };
  }
  // Local selection: revisions, pending state, and every result are untouched.
  return {
    ...state,
    floodLine: { ...floodLine, selectedGaugeId: gaugeId, selectedGaugeDetail: detail, error: null },
    ...announce(state, gaugeSelectedAnnouncement(gaugeId)),
  };
}

function onSetIntentText(state: AppState, text: string): AppState {
  if (!isOperational(state)) return state;
  return state.floodLine.intentText === text ? state : { ...state, floodLine: { ...state.floodLine, intentText: text } };
}

function actionForMutation(mutation: FloodLineIntentMutation): AppAction {
  switch (mutation.kind) {
    case "select-stage":
      return { type: "FLOODLINE_SELECT_STAGE", stage: mutation.stage };
    case "disable-intersection":
      return { type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: mutation.intersectionId };
    case "restore-intersection":
      return { type: "FLOODLINE_RESTORE_INTERSECTION", intersectionId: mutation.intersectionId };
    case "restore-all":
      return { type: "FLOODLINE_RESTORE_ALL" };
    case "reset-demo":
      return { type: "FLOODLINE_RESET_DEMO" };
  }
}

function onApplyIntent(state: AppState, action: Extract<AppAction, { type: "FLOODLINE_APPLY_INTENT" }>): AppState {
  if (!isOperational(state)) return state;
  const mutation = action.mutation;
  // The visible control's own transition, so a command and its button can never diverge.
  const mutated = mutation === undefined ? state : reduce(state, actionForMutation(mutation));
  // reset-demo clears `latestResponse` (Requirement 15.3); any other command replaces the pair atomically.
  const latestResponse = mutation !== undefined && mutation.kind === "reset-demo" ? null : action.response;
  const floodLine: FloodLineState = { ...mutated.floodLine, intentText: "", latestResponse };
  return { ...mutated, floodLine };
}

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

function reduce(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case "GRAPH_PHASE":
      return onGraphPhase(state, action);
    case "GRAPH_READY":
      return onGraphReady(state, action.session);
    case "GRAPH_FAILED":
      return onGraphFailed(state, action);

    case "SELECT_PRESET":
      return runScenarioAction(state, (controller, current) => controller.selectPreset(current, action.presetId));
    case "SET_SEVERITY":
      return runScenarioAction(state, (controller, current) => controller.setSeverity(current, action.severity));
    case "SET_PARAMETERS":
      return runScenarioAction(state, (controller, current) => controller.setParameters(current, action.change));
    case "CLEAR_CONDITIONS":
      return runScenarioAction(state, (controller, current) => controller.clearConditions(current));

    case "SELECT_ORIGIN":
      return onSelectEndpoint(state, "origin", action.intersectionId);
    case "SELECT_DESTINATION":
      return onSelectEndpoint(state, "destination", action.intersectionId);

    case "FLOODLINE_SELECT_STAGE":
      return onSelectStage(state, action.stage);
    case "FLOODLINE_DISABLE_INTERSECTION":
      return runStressAction(
        state,
        (controller, overlay) => controller.disable(overlay, action.intersectionId),
        (next) =>
          intersectionDisabledAnnouncement(
            action.intersectionId as number,
            next.floodLine.stress.disabledIntersectionIds.length,
            next.scenario?.revision ?? 0,
            next.floodLine.stress.revision,
          ),
      );
    case "FLOODLINE_RESTORE_INTERSECTION":
      return runStressAction(
        state,
        (controller, overlay) => controller.restore(overlay, action.intersectionId),
        (next) =>
          intersectionRestoredAnnouncement(
            action.intersectionId as number,
            next.floodLine.stress.disabledIntersectionIds.length,
            next.scenario?.revision ?? 0,
            next.floodLine.stress.revision,
          ),
      );
    case "FLOODLINE_RESTORE_ALL":
      return onRestoreAll(state);
    case "FLOODLINE_RESET_DEMO":
      return onResetDemo(state);
    case "FLOODLINE_SELECT_CANDIDATE":
      return onSelectCandidate(state, action.intersectionId);
    case "FLOODLINE_SELECT_GAUGE":
      return onSelectGauge(state, action.gaugeId);
    case "FLOODLINE_SET_INTENT_TEXT":
      return onSetIntentText(state, action.text);
    case "FLOODLINE_APPLY_INTENT":
      return onApplyIntent(state, action);

    case "ANALYSIS_STARTED":
      return onAnalysisStarted(state, action.requestToken, action.key);
    case "ANALYSIS_COMPLETED":
      return onAnalysisFresh(state, action.token, action.result);
    case "ANALYSIS_FAILED":
      return onAnalysisFailed(state, action.token, action.key, action.error.message);
    case "RETRY_ANALYSIS":
      if (!isOperational(state) || state.failedAnalysisKey === null) return state;
      return {
        ...state,
        failedAnalysisKey: null,
        error: withoutAnalysisError(state.error),
        phase: "analysis",
        ...announce(state, analysisRetryAnnouncement(state.scenario.revision, state.floodLine.stress.revision)),
      };

    case "ANNOUNCE":
      if (action.message === "") return state;
      return { ...state, ...announce(state, action.message, action.priority ?? "polite") };
    case "DISMISS_ERROR": {
      const error = withoutAnalysisError(state.error);
      if (error === state.error && state.scenarioError === null && state.endpointError === null) return state;
      return { ...state, error, scenarioError: null, endpointError: null };
    }
  }
}

export function appReducer(state: AppState, action: AppAction): AppState {
  return syncFloodLinePending(reduce(state, action));
}
