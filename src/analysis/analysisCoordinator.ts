/**
 * Analysis coordinator (floodline-stress-testing design, "Analysis coordinator
 * and algorithm flow"; Requirements 6.4-6.7, 13.1-13.6, 17.3, 17.7-17.9).
 *
 * Runs the deterministic FloodLine analysis for one scenario overlay, one stress
 * overlay, and an origin/destination pair behind an async interface, and
 * delivers one atomic `FloodLineAnalysisResult` (key, composite-aware KPIs,
 * stamped ranking, routes, diagnosis, chokepoints, impacts, and phase timings)
 * or nothing at all. Results that a newer request has superseded are never
 * delivered.
 *
 * Request identity
 * - Every `analyze` call gets the next request token (1, 2, 3, ...) and records
 *   the freshness key of its request (scenario revision, stress revision,
 *   origin, destination) as the latest key.
 * - An outcome is `fresh` only when `isCurrent` holds: its token equals the
 *   latest issued token and its key equals the latest requested key. Anything
 *   else resolves `{ status: "stale" }`. The caller dispatches nothing for a
 *   stale outcome, so the reducer keeps the current state and no route
 *   availability is announced for it.
 * - A request that is already superseded when its turn comes is not executed at
 *   all, so rapid slider changes or closures cost one analysis, not one per event.
 * - `analyze` never rejects. Executor exceptions (including a failed route-aware
 *   probe) become `{ status: "error" }` for the current key, or `stale` when a
 *   newer request has taken over in the meantime. No partial route, diagnosis,
 *   chokepoint, or impact data is ever produced for an error; the reducer keeps
 *   the stale scenario-wide KPIs and ranking and the retry/reload context.
 *
 * Executor seam
 * - `AnalysisExecutor` has a `kind` ("synchronous" | "worker") and a `run`
 *   that returns the result or a promise of it. A Web Worker implementation
 *   (`Analysis_Executor_Contingency`) replaces the synchronous one with the
 *   identical `AnalysisRequest` -> `FloodLineAnalysisResult` contract and its
 *   own `FloodLineAnalysisTimings`; the coordinator does not change.
 *
 * Composition (default synchronous executor)
 * - Work is cached by object identity of both overlay dimensions. Changing only
 *   the endpoints reuses the composite components, KPIs, ranking, and
 *   chokepoint discovery. Changing the stress overlay recomputes the composite
 *   components, KPIs, and discovery but reuses the immutable snapshot, the
 *   indexes, the routing graph, and (for an unchanged scenario) the ranking
 *   values. Changing the scenario recomputes everything.
 * - Routes come from one routing engine whose cache is invalidated when either
 *   overlay object changes. The current flood-safe route is computed once and
 *   reused as the route-aware probe baseline.
 * - The diagnosis is computed only when the flood-safe outcome is a no-route
 *   between valid endpoints.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphIndexes, GraphSnapshot, IntersectionId } from "../data/graphTypes";
import type { CompositeActivity } from "../scenario/classifyScenario";
import type { ScenarioOverlay, StressOverlay } from "../scenario/scenarioTypes";
import type { IsolationDiagnosis } from "./analysisTypes";
import { discoverChokepoints, type ChokepointResult } from "./chokepointDiscovery";
import { computeActiveComponents, type ActiveComponents } from "./connectedComponents";
import type { AnalysisExecutorKind, FloodLineAnalysisResult, FloodLineAnalysisTimings } from "./floodLineResult";
import { computeLiveKpis, type KpiResult, type LiveKpis } from "./fragmentationKpis";
import { freshnessKeyOf, sameFreshnessKey, type StateFreshnessKey } from "./freshnessKey";
import { rankGauges, type GaugeRankingResult, type GaugeRankingRow } from "./gaugeRanking";
import { computeRouteAwareImpacts, type RouteAwareImpactResult } from "./routeImpact";
import { createRoutingEngine, diagnoseNoRoute, type RouteOutcome } from "./routingEngine";

export type { AnalysisExecutorKind, FloodLineAnalysisResult, FloodLineAnalysisTimings, StateFreshnessKey };

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

/** What to analyze. Every field is part of the freshness identity of the result. */
export interface AnalysisRequest {
  readonly overlay: ScenarioOverlay;
  readonly stress: StressOverlay;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
}

export type AnalysisOutcome =
  | {
      readonly status: "fresh";
      readonly requestToken: number;
      readonly key: StateFreshnessKey;
      readonly result: FloodLineAnalysisResult;
    }
  | { readonly status: "stale"; readonly requestToken: number; readonly key: StateFreshnessKey }
  | {
      readonly status: "error";
      readonly requestToken: number;
      readonly key: StateFreshnessKey;
      readonly message: string;
    };

export interface AnalysisCoordinator {
  /** Starts analysis; resolves with the result only if still current, else resolves `{ status: "stale" }`. */
  analyze(request: AnalysisRequest): Promise<AnalysisOutcome>;
  /** Token of the most recent `analyze` call; 0 before the first call. */
  readonly latestRequestToken: number;
  /** Scenario revision of the most recent request; null before the first call. */
  readonly latestScenarioRevision: number | null;
  /** Stress revision of the most recent request; null before the first call. */
  readonly latestStressRevision: number | null;
  /** Freshness key of the most recent request; null before the first call. */
  readonly latestKey: StateFreshnessKey | null;
  /** The kind of the executor running the analysis. */
  readonly executorKind: AnalysisExecutorKind;
  /** Resolves pending requests as stale and makes later `analyze` calls resolve stale. */
  dispose(): void;
}

/**
 * Seam for running the analysis. The default implementation is synchronous on
 * the calling thread (`kind: "synchronous"`); a Web Worker implementation
 * (`kind: "worker"`) takes the same request and returns the same result, with
 * its own timings, as a promise. The executor owns `FloodLineAnalysisTimings`,
 * including `executor` and `executorMs`, because only it can measure its own
 * transport (for a worker, the message round trip).
 */
export interface AnalysisExecutor {
  readonly kind: AnalysisExecutorKind;
  run(request: AnalysisRequest, token: number): FloodLineAnalysisResult | PromiseLike<FloodLineAnalysisResult>;
  /** Releases cached derived work and any worker resources. Called once by `AnalysisCoordinator.dispose`. */
  dispose?(): void;
}

/**
 * Per-phase durations of one default-executor run, in the shape the performance
 * recorder consumes (`src/performance/performanceMarks.ts`). This module itself
 * stays free of any performance or window access.
 */
export interface AnalysisTiming {
  readonly requestToken: number;
  readonly scenarioRevision: number;
  readonly stressRevision: number;
  /** Milliseconds spent per phase; a phase served from the overlay cache reports 0. */
  readonly componentsMs: number;
  readonly kpisMs: number;
  readonly rankingMs: number;
  /** Baseline and flood-safe route searches. */
  readonly routingMs: number;
  readonly diagnosisMs: number;
  readonly chokepointDiscoveryMs: number;
  readonly chokepointBaseRoutingMs: number;
  readonly chokepointUnionMs: number;
  readonly chokepointProbesMs: number;
  readonly totalMs: number;
}

/**
 * Yields before an analysis starts. The default is a macrotask
 * (`setTimeout(0)`): unlike a microtask it lets the browser run the render
 * that the caller's state update (stale marker) scheduled before the
 * synchronous analysis blocks the thread. Inject another function to change
 * that, for example a `requestAnimationFrame` wrapper or an immediate resolve
 * in tests.
 */
export type YieldFn = () => Promise<void>;

/**
 * Most recent UI-side phase measurements. The executor cannot measure a map
 * render or a KPI paint; the application supplies the latest recorded values.
 */
export interface UiPhaseTimings {
  readonly mapWarmRenderMs: number;
  readonly kpiPaintMs: number;
}

export interface AnalysisCoordinatorDeps {
  readonly snapshot: GraphSnapshot;
  readonly indexes: GraphIndexes;
  /** Replaces the default synchronous executor (for example with a worker proxy). */
  readonly executor?: AnalysisExecutor;
  /** Clock in milliseconds. Defaults to `performance.now()` (or `Date.now()` when unavailable). */
  readonly now?: () => number;
  /** Yield before each analysis. Defaults to `setTimeout(0)`; see `YieldFn`. */
  readonly yieldFn?: YieldFn;
  /** Receives timings of each default-executor run. Ignored when `executor` is given. */
  readonly onTiming?: (timing: AnalysisTiming) => void;
  /** Latest UI phase measurements for the result timings. Ignored when `executor` is given. */
  readonly uiTimings?: () => UiPhaseTimings;
}

/**
 * True when an outcome belongs to the latest request: same request token and
 * same freshness key (scenario revision, stress revision, origin, destination)
 * as the latest issued request. False before any request was issued.
 */
export function isCurrent(
  outcomeToken: number,
  outcomeKey: StateFreshnessKey,
  latestToken: number,
  latestKey: StateFreshnessKey | null,
): boolean {
  return outcomeToken === latestToken && sameFreshnessKey(outcomeKey, latestKey);
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const defaultNow = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

const defaultYield: YieldFn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Most cached route outcomes the executor keeps while the overlays stay the same. */
const ROUTE_CACHE_LIMIT = 64;

const NO_UI_TIMINGS: UiPhaseTimings = Object.freeze({ mapWarmRenderMs: 0, kpiPaintMs: 0 });

/** Key of a request that could not be keyed (no overlay or stress). It matches no state. */
const INVALID_REQUEST_KEY: StateFreshnessKey = Object.freeze({
  scenarioRevision: -1,
  stressRevision: -1,
  originId: null,
  destinationId: null,
});

function errorMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `Analysis failed: ${detail}`;
}

const finiteOrZero = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

function readUiTimings(read: (() => UiPhaseTimings) | undefined): UiPhaseTimings {
  if (read === undefined) return NO_UI_TIMINGS;
  try {
    const timings = read();
    return { mapWarmRenderMs: finiteOrZero(timings.mapWarmRenderMs), kpiPaintMs: finiteOrZero(timings.kpiPaintMs) };
  } catch {
    return NO_UI_TIMINGS;
  }
}

// ---------------------------------------------------------------------------
// Default synchronous executor
// ---------------------------------------------------------------------------

export interface SynchronousExecutorDeps {
  readonly snapshot: GraphSnapshot;
  readonly indexes: GraphIndexes;
  readonly now?: () => number;
  readonly onTiming?: (timing: AnalysisTiming) => void;
  readonly uiTimings?: () => UiPhaseTimings;
}

/** Ranking rows depend on the flood scenario only, so a stress change reuses them. */
interface RankingWork {
  readonly overlay: ScenarioOverlay;
  readonly rows: readonly GaugeRankingRow[];
  readonly rankingMs: number;
}

/** Everything derived from one (scenario overlay, stress overlay) pair, independent of the endpoints. */
interface CompositeWork {
  readonly overlay: ScenarioOverlay;
  readonly stress: StressOverlay;
  readonly components: ActiveComponents;
  readonly kpis: KpiResult<LiveKpis>;
  readonly ranking: GaugeRankingResult;
  /** Discovery for the pair; its key carries no endpoints and is re-stamped per request. */
  readonly discovery: ChokepointResult;
  readonly componentsMs: number;
  readonly kpisMs: number;
  readonly rankingMs: number;
  readonly discoveryMs: number;
}

/** Runs the analysis synchronously. Throws on unexpected failures; the coordinator catches them. */
export function createSynchronousExecutor(deps: SynchronousExecutorDeps): AnalysisExecutor {
  const { snapshot, indexes, onTiming } = deps;
  const now = deps.now ?? defaultNow;
  const routing = createRoutingEngine(indexes);
  let rankingWork: RankingWork | null = null;
  let composite: CompositeWork | null = null;

  const rankingFor = (overlay: ScenarioOverlay): RankingWork => {
    if (rankingWork !== null && rankingWork.overlay === overlay && rankingWork.overlay.revision === overlay.revision) {
      return rankingWork;
    }
    const t0 = now();
    const rows = Object.freeze(rankGauges(indexes, overlay));
    rankingWork = { overlay, rows, rankingMs: now() - t0 };
    return rankingWork;
  };

  const compositeFor = (overlay: ScenarioOverlay, stress: StressOverlay): { work: CompositeWork; cached: boolean } => {
    if (
      composite !== null &&
      composite.overlay === overlay &&
      composite.stress === stress &&
      composite.overlay.revision === overlay.revision &&
      composite.stress.revision === stress.revision
    ) {
      return { work: composite, cached: true };
    }
    const activity: CompositeActivity = { scenario: overlay, stress };
    const previousRanking = rankingWork;
    const ranking = rankingFor(overlay);
    const rankingCached = previousRanking === ranking;

    const t0 = now();
    const components = computeActiveComponents(snapshot, activity);
    const t1 = now();
    const kpis = computeLiveKpis(snapshot, activity, components);
    const t2 = now();
    const discovery = discoverChokepoints(snapshot, activity, { components });
    const t3 = now();

    composite = {
      overlay,
      stress,
      components,
      kpis,
      ranking: Object.freeze({ scenarioRevision: overlay.revision, stressRevision: stress.revision, rows: ranking.rows }),
      discovery,
      componentsMs: t1 - t0,
      kpisMs: t2 - t1,
      rankingMs: rankingCached ? 0 : ranking.rankingMs,
      discoveryMs: t3 - t2,
    };
    return { work: composite, cached: false };
  };

  return {
    kind: "synchronous",
    dispose() {
      rankingWork = null;
      composite = null;
      routing.clearCache();
    },
    run(request, token) {
      const start = now();
      const { overlay, stress, originId, destinationId } = request;
      const key = freshnessKeyOf(request);
      const { work, cached } = compositeFor(overlay, stress);

      let baselineRoute: RouteOutcome | null = null;
      let floodSafeRoute: RouteOutcome | null = null;
      let routingMs = 0;
      if (originId !== null && destinationId !== null) {
        const r0 = now();
        const pair = routing.computeRoutes({ originId, destinationId, scenario: overlay, stress });
        baselineRoute = pair.baseline;
        floodSafeRoute = pair.floodSafe;
        routingMs = now() - r0;
      }

      let diagnosis: IsolationDiagnosis | null = null;
      let diagnosisMs = 0;
      if (floodSafeRoute !== null) {
        const d0 = now();
        diagnosis = diagnoseNoRoute(snapshot, indexes, overlay, floodSafeRoute, work.components, stress);
        diagnosisMs = now() - d0;
      }

      // Discovery is cached per overlay pair; only its key depends on the endpoints. The current
      // flood-safe route above is the probe baseline, so no route search is repeated.
      const chokepoints: ChokepointResult = Object.freeze({ ...work.discovery, key });
      const computed = computeRouteAwareImpacts({
        routing,
        scenario: overlay,
        stress,
        originId,
        destinationId,
        chokepoints,
        currentRoute: floodSafeRoute,
        now,
      });
      const impacts: RouteAwareImpactResult = Object.freeze({
        key: computed.key,
        impacts: computed.impacts,
        complete: computed.complete,
      });

      const analysisEnd = now();
      const totalAnalysisMs = analysisEnd - start;

      // Cleanup (Requirement 17.6, 17.9): probe temporaries were locals of the probe loop and are already
      // unreachable; the derived work of a superseded overlay pair was released when this pair replaced
      // it. What remains is bounding the route cache that endpoint changes grow while the overlays stay
      // the same. The cleanup phase also reads the latest UI measurements for the timings.
      if (routing.cacheSize > ROUTE_CACHE_LIMIT) routing.clearCache();
      const ui = readUiTimings(deps.uiTimings);
      const cleanupMs = now() - analysisEnd;

      const componentsMs = cached ? 0 : work.componentsMs;
      const discoveryMs = cached ? 0 : work.discoveryMs;
      const timings: FloodLineAnalysisTimings = Object.freeze({
        executor: "synchronous" as const,
        mapWarmRenderMs: ui.mapWarmRenderMs,
        kpiPaintMs: ui.kpiPaintMs,
        componentsMs,
        discoveryMs,
        baseRoutingMs: routingMs,
        unionConstructionMs: computed.timings.unionMs,
        probesMs: computed.timings.probesMs,
        totalAnalysisMs,
        executorMs: now() - start,
        cleanupMs,
      });
      const result: FloodLineAnalysisResult = Object.freeze({
        key,
        kpis: work.kpis,
        ranking: work.ranking,
        baselineRoute,
        floodSafeRoute,
        diagnosis,
        chokepoints,
        impacts,
        durationMs: totalAnalysisMs,
        timings,
      });

      if (onTiming !== undefined) {
        try {
          onTiming({
            requestToken: token,
            scenarioRevision: overlay.revision,
            stressRevision: stress.revision,
            componentsMs,
            kpisMs: cached ? 0 : work.kpisMs,
            rankingMs: cached ? 0 : work.rankingMs,
            routingMs,
            diagnosisMs,
            chokepointDiscoveryMs: discoveryMs,
            chokepointBaseRoutingMs: 0,
            chokepointUnionMs: computed.timings.unionMs,
            chokepointProbesMs: computed.timings.probesMs,
            totalMs: totalAnalysisMs,
          });
        } catch {
          // A failing timing hook must not fail the analysis.
        }
      }
      return result;
    },
  };
}

// ---------------------------------------------------------------------------
// Coordinator
// ---------------------------------------------------------------------------

function isUsableRequest(request: AnalysisRequest | null | undefined): request is AnalysisRequest {
  return (
    request != null &&
    typeof (request.overlay as ScenarioOverlay | null | undefined)?.revision === "number" &&
    typeof (request.stress as StressOverlay | null | undefined)?.revision === "number"
  );
}

export function createAnalysisCoordinator(deps: AnalysisCoordinatorDeps): AnalysisCoordinator {
  const now = deps.now ?? defaultNow;
  const yieldFn = deps.yieldFn ?? defaultYield;
  const executor: AnalysisExecutor =
    deps.executor ??
    createSynchronousExecutor({
      snapshot: deps.snapshot,
      indexes: deps.indexes,
      now,
      ...(deps.onTiming === undefined ? {} : { onTiming: deps.onTiming }),
      ...(deps.uiTimings === undefined ? {} : { uiTimings: deps.uiTimings }),
    });

  let latestToken = 0;
  let latestKey: StateFreshnessKey | null = null;
  let disposed = false;

  const stale = (token: number, key: StateFreshnessKey): AnalysisOutcome => ({
    status: "stale",
    requestToken: token,
    key,
  });

  const stillCurrent = (token: number, key: StateFreshnessKey): boolean =>
    !disposed && isCurrent(token, key, latestToken, latestKey);

  async function analyze(request: AnalysisRequest): Promise<AnalysisOutcome> {
    latestToken += 1;
    const token = latestToken;
    if (!isUsableRequest(request)) {
      return {
        status: "error",
        requestToken: token,
        key: INVALID_REQUEST_KEY,
        message: "Analysis failed: the request has no scenario overlay or stress overlay.",
      };
    }
    const key = freshnessKeyOf(request);
    latestKey = key;

    try {
      await yieldFn();
    } catch {
      // A failing yield only costs the paint opportunity.
    }
    // Superseded while waiting: skip the work.
    if (!stillCurrent(token, key)) return stale(token, key);

    let result: FloodLineAnalysisResult;
    try {
      result = await executor.run(request, token);
    } catch (error) {
      return stillCurrent(token, key)
        ? { status: "error", requestToken: token, key, message: errorMessage(error) }
        : stale(token, key);
    }

    // A newer request may have been issued while a (worker) executor was running.
    if (!stillCurrent(token, key)) return stale(token, key);

    if (!sameFreshnessKey(result.key, key)) {
      const got = result.key as StateFreshnessKey | null | undefined;
      return {
        status: "error",
        requestToken: token,
        key,
        message: `Analysis failed: executor returned a result for scenario revision ${String(got?.scenarioRevision)} / stress revision ${String(got?.stressRevision)}.`,
      };
    }
    return { status: "fresh", requestToken: token, key, result };
  }

  return {
    analyze,
    get latestRequestToken() {
      return latestToken;
    },
    get latestScenarioRevision() {
      return latestKey === null ? null : latestKey.scenarioRevision;
    },
    get latestStressRevision() {
      return latestKey === null ? null : latestKey.stressRevision;
    },
    get latestKey() {
      return latestKey;
    },
    get executorKind() {
      return executor.kind;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        executor.dispose?.();
      } catch {
        // Releasing resources must not throw into the unmount path.
      }
    },
  };
}
