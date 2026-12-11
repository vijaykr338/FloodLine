/**
 * Application shell (task 10.6; Requirements 2.1, 2.2, 4.1, 6.6, 8.2, 9.3, 11.3).
 *
 * Wires the loader, reducer, analysis coordinator, map, and feature panels.
 *
 * Startup and recovery
 * - `App` renders one `AppSession` keyed by an attempt counter. Retry bumps the
 *   counter, so the next attempt starts from `createInitialAppState()` with a
 *   fresh loader, coordinator, map, and local view state. Reload calls
 *   `location.reload()`.
 * - The loader starts in an effect, one macrotask after mount. React StrictMode
 *   mounts, cleans up, and mounts again synchronously; the first cleanup clears
 *   the timer, so exactly one real load runs (the loader's default WASM module is
 *   a process-wide singleton). Cleanup also aborts the attempt's `AbortSignal`.
 * - A session that arrives after cleanup is disposed at once. A session is also
 *   disposed on unmount and when the app enters `error`.
 * - `GRAPH_READY` is dispatched only from the resolved `loadAndValidate()`
 *   promise, i.e. after hydration, contract validation, snapshot, and indexes.
 *
 * Analysis
 * - An effect asks `analysisRequest(state)` after every state change. When the
 *   visible results do not cover the current freshness key (scenario revision,
 *   stress revision, endpoints) it calls `coordinator.analyze(...)` and then
 *   dispatches `ANALYSIS_STARTED(coordinator.latestRequestToken, key)`. A
 *   `fresh` outcome dispatches `ANALYSIS_COMPLETED` with the atomic
 *   `FloodLineAnalysisResult`, an `error` outcome dispatches `ANALYSIS_FAILED`,
 *   and a superseded (`stale`) outcome dispatches nothing; the reducer accepts
 *   only a result whose token and key match.
 * - The coordinator is created per validated session and disposed with it.
 *
 * Browser-only module: it imports React, the map, and the loader, never `scripts/`
 * or Node-only modules.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";

import type { AnalysisCoordinator, UiPhaseTimings } from "../analysis/analysisCoordinator";
import { createAnalysisCoordinator } from "../analysis/analysisCoordinator";
import { isNoRouteResult } from "../analysis/analysisTypes";
import type { RouteOutcome, RouteResult } from "../analysis/analysisTypes";
import { freshnessKeyOf } from "../analysis/freshnessKey";
import { createGraphDataLoader } from "../data/graphLoader";
import type { HwmId, IntersectionId } from "../data/graphTypes";
import { formatIntersectionLabel } from "../data/ashevilleLandmarks";
import { getPreset, presetLabel } from "../scenario/presetCatalog";
import type { PresetId } from "../scenario/scenarioTypes";
import { isRenderableCoordinate } from "../data/spatialGrid";
import type { GraphLoadError, ValidatedGraphSession } from "../data/validatedGraphSession";
import { appReducer } from "./appReducer";
import { detailViewFor, nonMapDetailViews } from "./detailSelectors";
import { createInitialAppState } from "./appState";
import {
  analysisRequest,
  controlsDisabledReason,
  controlsEnabled,
  graphStatus,
  groundedStateSnapshot,
  selectedChokepointView,
  statusMessage,
  visibleChokepoints,
} from "./selectors";
import { CommandCenter, type ScenarioPill } from "../features/floodline/CommandCenter";
import { FloodLineChat, FloodLineEssentials, type ChatTurn } from "../features/floodline/FloodLinePanel";
import { buildCommandCenterView, type CommandCenterView, type EssentialsView } from "../features/floodline/commandCenterModel";
import { highlightForIntent, NO_HIGHLIGHT, type CommandHighlight } from "../features/floodline/commandHighlight";
import { IDLE_CYPHER, beginIncidentRoadsRun, runIncidentRoadsQuery, type CypherRequest, type LiveCypherState } from "../features/floodline/liveCypher";
import { isFreeFormCandidate, parseFloodLineCommand } from "../features/floodline/intentParser";
import { buildApplyIntentPayload } from "../features/floodline/groundedResponse";
import { NonMapDetailSurface } from "../features/floodline/NonMapDetailSurface";
import { resolveIntentWithNemotron } from "../features/floodline/nvidiaIntentAdapter";
import { GraphStatusPanel } from "../features/graph/GraphStatusPanel";
import { GraphStatusPill } from "../features/graph/GraphStatusPill";
import type { DetailTarget } from "../map/detailSurfaces";
import { MapView } from "../map/MapView";
import type { MapViewHandle, PickMode } from "../map/MapView";
import { buildGaugeOptions, summarizeGauge, summarizeIntersection } from "../map/mapSelection";
import {
  afterNextPaint,
  createAnalysisTimingRecorder,
  PERF_SERIES,
  performanceMarks,
} from "../performance/performanceMarks";
import { ErrorBanner } from "../ui/Notice";
import { StatusRegion } from "../ui/StatusRegion";

/** Scenario pills on the map: the four presets, in severity order. */
const PRESET_PILLS: readonly { readonly id: PresetId; readonly label: string }[] = Object.freeze([
  { id: "clear-conditions", label: "Clear" },
  { id: "moderate-surge", label: "Moderate" },
  { id: "helene-peak", label: "Helene Peak" },
  { id: "extreme-surge", label: "Extreme" },
]);

/** Shown in the left pane until the graph is ready. */
const EMPTY_ESSENTIALS: EssentialsView = Object.freeze({
  safeRouteLabel: "--",
  safeRouteIsolated: false,
  safeRouteDetail: "Loading the graph\u2026",
  islandCount: null,
  strandedRoadCount: null,
  severedNodeCount: null,
  junctions: Object.freeze([]),
  disabledCount: 0,
  floodedCount: null,
});

/** Rendered route, or null for an absent or no-route outcome (the map draws only complete paths). */
function foundRoute(outcome: RouteOutcome | null): RouteResult | null {
  return outcome === null || isNoRouteResult(outcome) ? null : outcome;
}

/** Feeds per-phase analysis timings into the performance recorder (task 14.1). */
const recordAnalysisTiming = createAnalysisTimingRecorder(performanceMarks);

/** Duration of the most recent sample of a performance series, or 0 when none was recorded yet. */
function latestSampleMs(series: string): number {
  const samples = performanceMarks.getSamples(series);
  const last = samples[samples.length - 1];
  return last === undefined ? 0 : last.durationMs;
}

/** Latest UI-side phase measurements for the analysis result timings (map warm render, KPI paint). */
function readUiPhaseTimings(): UiPhaseTimings {
  return {
    mapWarmRenderMs: latestSampleMs(PERF_SERIES.mapWarmRender),
    kpiPaintMs: latestSampleMs(PERF_SERIES.scenarioToKpiPaint),
  };
}

function reloadPage(): void {
  window.location.reload();
}

interface AppSessionProps {
  readonly onRetry: () => void;
}

function AppSession({ onRetry }: AppSessionProps) {
  const [state, dispatch] = useReducer(appReducer, undefined, createInitialAppState);
  const [coordinator, setCoordinator] = useState<AnalysisCoordinator | null>(null);
  const [pickMode, setPickMode] = useState<PickMode>(null);
  const mapRef = useRef<MapViewHandle | null>(null);
  const sessionRef = useRef<ValidatedGraphSession | null>(null);
  // Intersection shown in the Non_Map_Detail_Surface: set by a map click or the map's keyboard control
  // outside pick mode, through the same `selectIntersection` callback and identifier.
  const [inspectedIntersectionId, setInspectedIntersectionId] = useState<IntersectionId | null>(null);
  // The map reads detail at click time, so popups always describe the latest accepted state.
  const stateRef = useRef(state);
  useLayoutEffect(() => {
    stateRef.current = state;
  });
  const resolveDetail = useCallback((target: DetailTarget) => detailViewFor(target, stateRef.current), []);

  // --- Loader -------------------------------------------------------------
  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    // Deferred by one macrotask so StrictMode's mount/cleanup/mount starts only one load.
    const timer = setTimeout(() => {
      const loader = createGraphDataLoader({
        onPhase: (event) => {
          if (cancelled) return;
          if (event.phase === "booting" || event.phase === "hydrating" || event.phase === "validating") {
            dispatch({ type: "GRAPH_PHASE", phase: event.phase });
          }
        },
        onProgress: (progress) => {
          if (cancelled) return;
          dispatch({ type: "GRAPH_PHASE", phase: progress.phase, progress });
        },
      });
      loader.loadAndValidate(controller.signal).then(
        (session) => {
          if (cancelled) {
            session.dispose();
            return;
          }
          sessionRef.current = session;
          dispatch({ type: "GRAPH_READY", session });
        },
        (error: unknown) => {
          // The loader already disposed the adapter and cleared partial state.
          if (cancelled) return;
          dispatch({ type: "GRAPH_FAILED", error: error as GraphLoadError });
        },
      );
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
      const session = sessionRef.current;
      sessionRef.current = null;
      session?.dispose();
    };
  }, []);

  // A session the reducer did not keep (failure after load) is released at once.
  useEffect(() => {
    if (state.phase !== "error") return;
    const session = sessionRef.current;
    sessionRef.current = null;
    session?.dispose();
  }, [state.phase]);

  // --- Analysis coordinator (one per validated session) -------------------------
  const graph = state.graph !== null && !state.graph.disposed ? state.graph : null;
  useEffect(() => {
    if (graph === null) return undefined;
    const created = createAnalysisCoordinator({
      snapshot: graph.snapshot,
      indexes: graph.indexes,
      onTiming: recordAnalysisTiming,
      uiTimings: readUiPhaseTimings,
    });
    setCoordinator(created);
    return () => {
      created.dispose();
      setCoordinator((current) => (current === created ? null : current));
    };
  }, [graph]);

  // Every scenario, endpoint, or retry change that outdates the visible results triggers analysis.
  useEffect(() => {
    if (coordinator === null) return;
    const request = analysisRequest(state);
    if (request === null) return;
    const outcome = coordinator.analyze(request);
    dispatch({
      type: "ANALYSIS_STARTED",
      requestToken: coordinator.latestRequestToken,
      key: freshnessKeyOf(request),
    });
    void outcome.then((result) => {
      // A superseded (`stale`) outcome dispatches nothing: the reducer keeps the current results
      // untouched and no route availability is announced for it.
      if (result.status === "fresh") {
        dispatch({ type: "ANALYSIS_COMPLETED", token: result.requestToken, result: result.result });
      } else if (result.status === "error") {
        dispatch({
          type: "ANALYSIS_FAILED",
          token: result.requestToken,
          key: result.key,
          error: { message: result.message },
        });
      }
    });
  }, [coordinator, state]);

  // --- Performance marks (task 14.1; Requirement 8.2) ---------------------------
  // Scenario dispatch starts when a changed scenario revision is committed. The initial
  // scenario (first revision seen after the graph loads) is not a user dispatch and is skipped.
  const scenarioRevision = state.scenario === null ? null : state.scenario.revision;
  const lastScenarioRevisionRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (scenarioRevision === null) return;
    const previous = lastScenarioRevisionRef.current;
    lastScenarioRevisionRef.current = scenarioRevision;
    if (previous !== null && previous !== scenarioRevision) performanceMarks.markScenarioDispatch(scenarioRevision);
  }, [scenarioRevision]);

  // The KPI panel shows the revision in `analysisKey`; its measurement ends after that commit paints.
  const kpiRevision = state.analysisKey === null ? null : state.analysisKey.scenarioRevision;
  useLayoutEffect(() => {
    if (kpiRevision === null) return undefined;
    return afterNextPaint(() => {
      performanceMarks.markKpiPainted(kpiRevision);
    });
  }, [kpiRevision]);

  // --- Per-graph derived data ------------------------------------------------
  const gaugeOptionById = useMemo(
    () => new Map((graph === null ? [] : buildGaugeOptions(graph.indexes)).map((option) => [option.id, option] as const)),
    [graph],
  );
  // --- Demo framing -------------------------------------------------------------
  // The app opens on the demo scenario with the demo endpoints. When the first routes arrive, the map
  // zooms once to the two routes so the baseline and the flood-safe detour are visible, instead of the
  // whole-network view. Later scenario and endpoint changes never move the map.
  const framedRef = useRef(false);
  const firstRoutes = framedRef.current ? null : (foundRoute(state.baselineRoute) ?? foundRoute(state.floodSafeRoute));
  useEffect(() => {
    if (graph === null || framedRef.current || firstRoutes === null) return;
    const latitudes: number[] = [];
    const longitudes: number[] = [];
    for (const route of [foundRoute(state.baselineRoute), foundRoute(state.floodSafeRoute)]) {
      if (route === null) continue;
      for (const id of route.intersectionIds) {
        const node = graph.indexes.intersectionById.get(id);
        if (node === undefined || !Number.isFinite(node.lat) || !Number.isFinite(node.lon)) continue;
        latitudes.push(node.lat);
        longitudes.push(node.lon);
      }
    }
    if (latitudes.length === 0 || mapRef.current === null) return;
    framedRef.current = true;
    const minLat = Math.min(...latitudes);
    const maxLat = Math.max(...latitudes);
    const minLon = Math.min(...longitudes);
    const maxLon = Math.max(...longitudes);
    const padLat = Math.max((maxLat - minLat) * 0.15, 0.002);
    const padLon = Math.max((maxLon - minLon) * 0.15, 0.002);
    mapRef.current.fitToBounds({
      minLat: minLat - padLat,
      maxLat: maxLat + padLat,
      minLon: minLon - padLon,
      maxLon: maxLon + padLon,
    });
  }, [graph, firstRoutes, state.baselineRoute, state.floodSafeRoute]);

  // Road impact per gauge for the map tooltips and popups, from the latest ranking.
  const gaugeImpact = useMemo(
    () =>
      new Map(
        state.ranking.map((row) => [
          row.hwm_id,
          { rank: row.rank, floodedRoadLengthM: row.floodedRoadLengthM, floodedRoadCount: row.floodedRoadCount },
        ]),
      ),
    [state.ranking],
  );

  // Selection lives in the reducer (`floodLine.selectedGaugeId`, `selectedCandidateId`), so the map, the
  // ranking table, and the candidate lists share one local, analysis-free action per entity.
  const selectedGaugeId = state.floodLine.selectedGaugeId;
  const selectedChokepoint = selectedChokepointView(state, graph);
  const selectedChokepointId = selectedChokepoint === null ? null : selectedChokepoint.intersectionId;
  const disabledIntersectionIds = state.floodLine.stress.disabledIntersectionIds;
  // Current discovered candidates in discovery order; empty while pending, stale, failed, or empty.
  // The controller compares candidates by content, so a rebuilt array does not redraw anything.
  const chokepoints = useMemo(
    () => visibleChokepoints(state).all,
    // `visibleChokepoints` reads exactly these fields of the state.
    [
      state.phase,
      state.graph,
      state.scenario,
      state.scenarioState,
      state.originId,
      state.destinationId,
      state.analysisKey,
      state.pendingAnalysis,
      state.failedAnalysisKey,
      state.floodLine.stress,
      state.floodLine.candidates,
      state.floodLine.impacts,
      state.floodLine.selectedCandidateId,
    ],
  );

  // --- Handlers ---------------------------------------------------------------
  const selectGauge = useCallback(
    (hwmId: HwmId, source: "map" | "ranking" | "keyboard") => {
      if (graph === null) return;
      dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: hwmId, source });
      const option = gaugeOptionById.get(hwmId);
      if (option !== undefined && option.lat !== null && option.lon !== null) mapRef.current?.panTo(option.lat, option.lon);
      // The reducer rejects a gauge that has no ranking row yet and announces that itself.
      if (state.ranking.some((row) => row.hwm_id === hwmId)) {
        const summary = summarizeGauge(graph.indexes, hwmId);
        if (summary !== null) dispatch({ type: "ANNOUNCE", message: `Selected ${summary.text}` });
      }
    },
    [graph, gaugeOptionById, state.ranking],
  );
  const selectGaugeFromMap = useCallback(
    (hwmId: HwmId, source: "map" | "keyboard") => selectGauge(hwmId, source),
    [selectGauge],
  );

  /** Candidate marker click and the map's candidate controls. The list controls (task 8) call the same dispatch. */
  const selectChokepoint = useCallback(
    (intersectionId: IntersectionId) => {
      if (graph === null) return;
      dispatch({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId });
      const node = graph.indexes.intersectionById.get(intersectionId);
      if (node !== undefined && isRenderableCoordinate(node.lat, node.lon)) mapRef.current?.panTo(node.lat, node.lon);
    },
    [graph],
  );

  const selectIntersection = useCallback(
    (id: IntersectionId, role: PickMode) => {
      if (graph === null) return;
      if (role === "origin") {
        dispatch({ type: "SELECT_ORIGIN", intersectionId: id });
        // While picking on the map, continue with the destination when it is still missing.
        // A popup button press (no active pick mode) never switches pick mode on.
        setPickMode(pickMode === "origin" && state.destinationId === null ? "destination" : null);
      } else if (role === "destination") {
        dispatch({ type: "SELECT_DESTINATION", intersectionId: id });
        setPickMode(null);
      } else {
        setInspectedIntersectionId(id);
        const summary = summarizeIntersection(graph.indexes, id);
        if (summary !== null) dispatch({ type: "ANNOUNCE", message: summary.text });
      }
    },
    [graph, pickMode, state.destinationId],
  );

  // --- FloodLine controls -------------------------------------------------------
  // Every control, quick list, and command below dispatches the same reducer FLOODLINE_* actions, so a
  // typed command and its visible button cannot diverge.
  const [commandPending, setCommandPending] = useState(false);
  const commandAbortRef = useRef<AbortController | null>(null);
  const commandTokenRef = useRef(0);
  /** Cancels any in-flight free-form resolution; its result, if it still arrives, is ignored. */
  const cancelPendingCommand = useCallback(() => {
    commandTokenRef.current += 1;
    commandAbortRef.current?.abort();
    commandAbortRef.current = null;
    setCommandPending(false);
  }, []);
  useEffect(() => cancelPendingCommand, [cancelPendingCommand]);

  // Map highlight of the latest command. A monotonic token re-runs the one-shot map motion on every command.
  const [mapHighlight, setMapHighlight] = useState<CommandHighlight>(NO_HIGHLIGHT);
  const highlightTokenRef = useRef(0);
  const showHighlight = useCallback((make: (token: number) => CommandHighlight | null) => {
    highlightTokenRef.current += 1;
    const next = make(highlightTokenRef.current);
    if (next !== null) setMapHighlight(next);
  }, []);

  // Every instruction bumps the request, so the Cypher box re-runs the query even when the closed set is unchanged.
  const [cypherRequest, setCypherRequest] = useState<CypherRequest>({ id: 0, trigger: "page load" });
  const requestCypher = useCallback((trigger: string) => {
    setCypherRequest((previous) => ({ id: previous.id + 1, trigger: trigger.slice(0, 80) }));
  }, []);

  const restoreAll = useCallback(() => {
    dispatch({ type: "FLOODLINE_RESTORE_ALL" });
    showHighlight((token) => ({ kind: "none", token }));
    requestCypher("button: Restore all");
  }, [showHighlight, requestCypher]);
  const resetDemo = useCallback(() => {
    cancelPendingCommand();
    dispatch({ type: "FLOODLINE_RESET_DEMO" });
    showHighlight((token) => ({ kind: "none", token }));
    requestCypher("button: Reset demo");
  }, [cancelPendingCommand, showHighlight, requestCypher]);
  const changeIntentText = useCallback((text: string) => dispatch({ type: "FLOODLINE_SET_INTENT_TEXT", text }), []);
  const retryAnalysis = useCallback(() => dispatch({ type: "RETRY_ANALYSIS" }), []);

  /** One command or question, from the command bar or a quick prompt: exact grammar locally, free-form text via the optional resolver. */
  const runCommand = useCallback(
    (text: string) => {
      requestCypher(`command: ${text.trim()}`);
      const current = stateRef.current;
      const snapshot = groundedStateSnapshot(current, current.graph !== null && !current.graph.disposed ? current.graph : null);
      // A newer submission supersedes any request still in flight.
      cancelPendingCommand();
      const parsed = parseFloodLineCommand(text);
      if (!snapshot.available || !isFreeFormCandidate(parsed)) {
        // Exact, empty, malformed, unsafe, or unavailable: deterministic, immediate, and no network call.
        dispatch({ type: "FLOODLINE_APPLY_INTENT", ...buildApplyIntentPayload(text, snapshot, current.floodLine.latestResponse) });
        if (parsed.kind === "intent") {
          const intent = parsed.intent;
          showHighlight((token) => highlightForIntent(intent, token));
        }
        return;
      }
      const controller = new AbortController();
      const token = commandTokenRef.current;
      commandAbortRef.current = controller;
      setCommandPending(true);
      void resolveIntentWithNemotron(text, snapshot, controller.signal).then((intent) => {
        if (controller.signal.aborted || commandTokenRef.current !== token) return;
        commandAbortRef.current = null;
        setCommandPending(false);
        // Re-read the state: it may have changed while the request was in flight.
        const latest = stateRef.current;
        const latestSnapshot = groundedStateSnapshot(latest, latest.graph !== null && !latest.graph.disposed ? latest.graph : null);
        // `null` (no key, error, timeout, unsupported) falls back to the deterministic unsupported/help response.
        dispatch({
          type: "FLOODLINE_APPLY_INTENT",
          ...buildApplyIntentPayload(text, latestSnapshot, latest.floodLine.latestResponse, intent),
        });
        if (intent !== null) showHighlight((next) => highlightForIntent(intent, next));
      });
    },
    [cancelPendingCommand, showHighlight, requestCypher],
  );
  const submitCommand = useCallback(() => runCommand(stateRef.current.floodLine.intentText), [runCommand]);

  const enabled = controlsEnabled(state);
  const disabledReason = controlsDisabledReason(state);
  const status = statusMessage(state);
  const analysisError = state.error !== null && state.error.kind === "analysis" ? state.error : null;

  // Command Center view: essentials, junctions, and map geometry from the current results.
  const commandView: CommandCenterView | null = useMemo(() => {
    if (graph === null || !enabled) return null;
    return buildCommandCenterView({
      indexes: graph.indexes,
      scenario: state.scenario,
      stress: state.floodLine.stress,
      originId: state.originId,
      destinationId: state.destinationId,
      baselineRoute: state.baselineRoute,
      floodSafeRoute: state.floodSafeRoute,
      lccSize: state.floodLine.candidates?.lccSize ?? null,
      impacts: state.floodLine.impacts?.impacts ?? [],
      activeComponentCount: state.kpis?.activeComponentCount ?? null,
    });
  }, [graph, enabled, state.scenario, state.floodLine.stress, state.originId, state.destinationId, state.baselineRoute, state.floodSafeRoute, state.floodLine.candidates, state.floodLine.impacts, state.kpis]);

  // Live RelateDB Cypher: rerun the allowlisted incident-road count whenever the closed set changes.
  const [liveCypher, setLiveCypher] = useState<LiveCypherState>(IDLE_CYPHER);
  const disabledIds = state.floodLine.stress.disabledIntersectionIds;
  useEffect(() => {
    const session = sessionRef.current;
    if (!enabled || session === null || session.disposed) return undefined;
    let cancelled = false;
    setLiveCypher(beginIncidentRoadsRun(disabledIds, cypherRequest));
    void runIncidentRoadsQuery(
      (query, params) => session.runReadOnlyQuery(query, params),
      disabledIds,
      cypherRequest,
    ).then((next) => {
      if (!cancelled) setLiveCypher(next);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, disabledIds, cypherRequest]);

  // Chat transcript: one user and one assistant bubble per command. A refreshed response for the same
  // command (the pending-analysis note being replaced) updates its bubble in place.
  const [transcript, setTranscript] = useState<readonly ChatTurn[]>([]);
  const latestResponse = state.floodLine.latestResponse;
  const turnSeq = useRef(0);
  const lastResponseId = useRef<string | null>(null);
  useEffect(() => {
    if (latestResponse === null) {
      lastResponseId.current = null;
      setTranscript([]);
      return;
    }
    if (latestResponse.responseId !== lastResponseId.current) {
      turnSeq.current += 1;
      lastResponseId.current = latestResponse.responseId;
    }
    const seq = turnSeq.current;
    const { commandText, responseText } = latestResponse;
    setTranscript((previous) => {
      const next = previous.slice();
      const put = (id: string, role: ChatTurn["role"], text: string): void => {
        const at = next.findIndex((turn) => turn.id === id);
        if (at === -1) next.push({ id, role, text });
        else if (next[at]?.text !== text) next[at] = { id, role, text };
      };
      put(`t${seq}-user`, "user", commandText);
      put(`t${seq}-assistant`, "assistant", responseText);
      return next;
    });
  }, [latestResponse]);

  const highlightedHazard = mapHighlight.kind === "hazard" ? mapHighlight.intersectionId : null;
  const hazardName = highlightedHazard === null ? null : formatIntersectionLabel(highlightedHazard);
  const pills: readonly ScenarioPill[] = PRESET_PILLS.map((pill) => ({
    id: pill.id,
    label: pill.label,
    active: state.scenario?.input.presetId === pill.id,
    enabled,
    onSelect: () => dispatch({ type: "SELECT_PRESET", presetId: pill.id }),
  }));
  const scenarioPresetId = state.scenario?.input.presetId ?? "helene-peak";
  const scenarioTitle = scenarioPresetId === "custom" ? "Custom scenario" : presetLabel(getPreset(scenarioPresetId));
  const revisionText = `Scenario r${state.scenario?.revision ?? "-"} \u00B7 Stress r${state.floodLine.stress.revision}`;
  const closedCount = disabledIds.length;

  const graphView = graphStatus(state);
  const graphPanel = (
    <GraphStatusPanel
      status={graphView}
      controlsDisabledReason={disabledReason}
      onReload={reloadPage}
      onRetry={onRetry}
    />
  );

  const analysisBanner =
    analysisError === null ? null : (
      <ErrorBanner
        title={analysisError.title}
        message={analysisError.message}
        details={analysisError.diagnostics}
        retryLabel="Retry analysis"
        onRetry={retryAnalysis}
        onDismiss={() => dispatch({ type: "DISMISS_ERROR" })}
      />
    );
  // While the graph loads or after it fails, the full status panel leads the page. Once the graph is
  // ready it moves into a collapsed section at the end of the side column.
  const banner =
    analysisBanner === null && graphView.ready ? null : (
      <>
        {analysisBanner}
        {graphView.ready ? null : graphPanel}
      </>
    );

  const map =
    graph === null || !enabled ? null : (
      <MapView
        ref={mapRef}
        snapshot={graph.snapshot}
        indexes={graph.indexes}
        overlay={state.scenario}
        baselineRoute={foundRoute(state.baselineRoute)}
        floodSafeRoute={foundRoute(state.floodSafeRoute)}
        originId={state.originId}
        destinationId={state.destinationId}
        selectedGaugeId={selectedGaugeId}
        pickMode={pickMode}
        gaugeImpact={gaugeImpact}
        disabledIntersectionIds={disabledIntersectionIds}
        chokepoints={chokepoints}
        selectedChokepointId={selectedChokepointId}
        onSelectIntersection={selectIntersection}
        onSelectGauge={selectGaugeFromMap}
        onSelectChokepoint={selectChokepoint}
        resolveDetail={resolveDetail}
        commandMap={commandView?.map ?? null}
        highlight={mapHighlight}
        showLegend={false}
        className="cc-map"
      />
    );

  const detailViews = useMemo(
    () => nonMapDetailViews(state, graph, inspectedIntersectionId),
    [state, graph, inspectedIntersectionId],
  );

  const essentials: EssentialsView = commandView?.essentials ?? EMPTY_ESSENTIALS;

  return (
    <CommandCenter
      title="FloodLine Command Center"
      subtitle={scenarioTitle}
      headerActions={
        <>
          <span className="cc-revisions" data-testid="revision-badge">
            {revisionText}
          </span>
          <GraphStatusPill status={graphView} />
          <button type="button" className="cc-btn" aria-pressed={pickMode === "origin"} disabled={!enabled} onClick={() => setPickMode(pickMode === "origin" ? null : "origin")}>
            Pick origin
          </button>
          <button type="button" className="cc-btn" aria-pressed={pickMode === "destination"} disabled={!enabled} onClick={() => setPickMode(pickMode === "destination" ? null : "destination")}>
            Pick destination
          </button>
          <button type="button" className="cc-btn" onClick={restoreAll} disabled={!enabled || closedCount === 0}>
            Restore all
          </button>
          <button type="button" className="cc-btn" onClick={resetDemo} disabled={!enabled}>
            Reset demo
          </button>
        </>
      }
      statusRegion={
        <>
          <StatusRegion message={status.message} id={status.id} priority={status.priority} />
          <span
            className="sr-only"
            data-testid="app-phase"
            data-graph-ready={enabled ? "true" : "false"}
            data-scenario-revision={state.scenario === null ? "" : String(state.scenario.revision)}
          >
            {state.phase}
          </span>
        </>
      }
      banner={banner}
      left={
        <>
          <FloodLineEssentials
            essentials={essentials}
            cypher={liveCypher}
            selectedJunctionId={state.floodLine.selectedCandidateId}
            onSelectJunction={selectChokepoint}
          />
          {enabled ? (
            <details className="cc-details" data-testid="selected-details">
              <summary>Selected item details</summary>
              <NonMapDetailSurface views={detailViews} />
            </details>
          ) : null}
          {graphView.ready ? (
            <details className="cc-details" data-testid="graph-details" open={(graphView.mapWarnings?.totalOmitted ?? 0) > 0}>
              <summary>Graph &amp; data details</summary>
              {graphPanel}
            </details>
          ) : null}
        </>
      }
      right={
        <FloodLineChat
          transcript={transcript}
          intentText={state.floodLine.intentText}
          pending={commandPending}
          onChangeIntentText={changeIntentText}
          onSubmit={submitCommand}
          onQuickPrompt={runCommand}
        />
      }
      map={map ?? <div className="cc-map cc-map--empty" data-testid="map-placeholder" />}
      pills={pills}
      highlight={mapHighlight}
      model={commandView?.map ?? null}
      essentials={commandView?.essentials ?? null}
      hazardName={hazardName}
    />
  );
}

export function App() {
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return <AppSession key={attempt} onRetry={retry} />;
}
