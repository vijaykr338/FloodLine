/**
 * FloodLine deterministic fixtures and test harness (task 1.3; design.md,
 * "Deterministic fixture and preflight seams"; Requirements 18.3-18.5, 18.10-18.12).
 *
 * A `DeterministicFixture` names one edge state and carries everything a test needs to assert
 * it without waiting for production timing, a network failure, a real map render, or a live
 * graph mutation: fixed scenario and stress revisions, fixed endpoints, the validated graph
 * session, the typed error or empty reason, the expected announcement, the recovery actions,
 * and a fixed analysis result.
 *
 * `createFloodLineHarness(options)` injects the fixture at two seams:
 * - reducer initialization: the initial `AppState` is reached by running the PRODUCTION
 *   reducer over ordinary actions (`GRAPH_READY`, `ANALYSIS_STARTED`, `ANALYSIS_COMPLETED`,
 *   `SET_SEVERITY`, `GRAPH_FAILED`), so freshness, stale-retention, and cleanup rules are the
 *   production rules, not a hand-built state object;
 * - the `AnalysisExecutor` seam: the harness executor returns the fixture's fixed result
 *   (re-stamped with the request's token, revision, and endpoints so the coordinator and
 *   reducer accept it), throws the fixture's typed error, or stays pending until `release()`.
 *
 * Nothing here uses `setTimeout`, `fetch`, Leaflet, or a graph mutation. The coordinator the
 * harness builds uses an immediate yield and a fixed clock.
 *
 * Fixture analysis values: `kpis`, `ranking`, routes, and diagnosis come from the production
 * synchronous executor over the fixture graph with a constant clock. Chokepoint and
 * route-aware impact values are written out by hand following the design (DFS rooted at the
 * smallest LCC id; `max(1, lccSize - 1)` percentage denominator; hard-cut / detour /
 * network-bridge precedence). The result and key types are the production types
 * (`src/analysis/floodLineResult.ts`, `freshnessKey.ts`, `chokepointDiscovery.ts`,
 * `routeImpact.ts`), re-exported here. `fixture.analysis` is the atomic `FloodLineAnalysisResult` the
 * reducer accepts; the fixture executor returns the same values, re-stamped with the request's key,
 * through the coordinator's `AnalysisExecutor` contract, and the harness dispatches
 * `ANALYSIS_STARTED` / `ANALYSIS_COMPLETED` / `ANALYSIS_FAILED` exactly as `App.tsx` does.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import { createAnalysisCoordinator, createSynchronousExecutor } from "../analysis/analysisCoordinator";
import type {
  AnalysisCoordinator,
  AnalysisExecutor,
  AnalysisOutcome,
  AnalysisRequest,
} from "../analysis/analysisCoordinator";
import type { ChokepointCandidate, ChokepointResult } from "../analysis/chokepointDiscovery";
import { freshnessKeyOf } from "../analysis/freshnessKey";
import type { StateFreshnessKey } from "../analysis/freshnessKey";
import type {
  AnalysisExecutorKind,
  FloodLineAnalysisResult,
  FloodLineAnalysisTimings,
} from "../analysis/floodLineResult";
import type { RouteAwareImpact, RouteAwareImpactResult } from "../analysis/routeImpact";
import { createInitialAppState } from "../app/appState";
import type { AppAction, AppState } from "../app/appState";
import { appReducer } from "../app/appReducer";
import { DEMO_DESTINATION_ID, DEMO_ORIGIN_ID } from "../scenario/demoDefaults";
import { scenarioInputForPreset } from "../scenario/presetCatalog";
import { classifyScenario } from "../scenario/classifyScenario";
import { createInitialStressOverlay } from "../scenario/stressController";
import type { IntersectionId, GraphSnapshot, RoadRecord } from "../data/graphTypes";
import { GraphLoadError } from "../data/validatedGraphSession";
import type { ValidatedGraphSession } from "../data/validatedGraphSession";
import { createFloodLineFixtureSession, immediateYield } from "./floodlineFixtures";
import { buildGraphSnapshot, makeFloodLink, makeGauge, makeIntersection, makeRoad } from "./graphGenerators";

// The contract types are the production types (analysis modules and `src/app/appState.ts`); they are
// re-exported here so fixture consumers keep one import site.
export type {
  AnalysisExecutorKind,
  ChokepointCandidate,
  ChokepointResult,
  FloodLineAnalysisResult,
  FloodLineAnalysisTimings,
  RouteAwareImpact,
  RouteAwareImpactResult,
  StateFreshnessKey,
};
export type { RouteAwareImpactLabel } from "../analysis/routeImpact";

// ---------------------------------------------------------------------------
// Fixture contract types
// ---------------------------------------------------------------------------

export type DeterministicFixtureKind =
  | "graph-unavailable"
  | "graph-ready"
  | "analysis-pending"
  | "stale-retained-values"
  | "current-key-error"
  | "no-current-flood-safe-route"
  | "no-active-lcc"
  | "no-articulation-candidate";

/** Every required fixture kind, in the order the requirements list them. */
export const DETERMINISTIC_FIXTURE_KINDS: readonly DeterministicFixtureKind[] = Object.freeze([
  "graph-unavailable",
  "graph-ready",
  "analysis-pending",
  "stale-retained-values",
  "current-key-error",
  "no-current-flood-safe-route",
  "no-active-lcc",
  "no-articulation-candidate",
]);

export type FixtureRecoveryAction = "retry" | "reload" | "restore-all" | "reset-demo";

export interface DeterministicFixture {
  readonly kind: DeterministicFixtureKind;
  readonly scenarioRevision: number;
  readonly stressRevision: number;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  readonly expectedAnnouncement: string;
  /** Typed error code or empty reason; null when the state has neither. */
  readonly expectedReason: string | null;
  readonly expectedRecovery: readonly FixtureRecoveryAction[];
  readonly graphSession: ValidatedGraphSession | null;
  readonly analysis: FloodLineAnalysisResult | null;
}

/** Opaque seam for a map controller. The harness never builds or renders a map; it only carries the factory. */
export type MapControllerFactory<T = unknown> = () => T;

export interface FloodLineHarnessOptions {
  /** Defaults to `createDeterministicFixture("graph-ready")`. */
  readonly fixture?: DeterministicFixture;
  /** Replaces the fixture executor. Its results are recorded the same way. */
  readonly analysisExecutor?: AnalysisExecutor;
  /** Label for the selected executor; `worker` marks the `Analysis_Executor_Contingency` route. Default `synchronous`. */
  readonly executorKind?: AnalysisExecutorKind;
  readonly mapControllerFactory?: MapControllerFactory;
}

// ---------------------------------------------------------------------------
// Fixed identifiers and values
// ---------------------------------------------------------------------------

/**
 * Fixed identifiers of the fixture graph. `origin` and `destination` are the application's
 * demo endpoints, so `GRAPH_READY` resolves them exactly as it does for the audited graph.
 *
 * ```text
 *   origin --100-- via --100-- flooded --100-- destination
 *      |                                            |
 *      +------------200-- detour --------200--------+      isolated
 * ```
 *
 * Every road exists in both directions.
 */
export const FLOODLINE_HARNESS_IDS = Object.freeze({
  origin: DEMO_ORIGIN_ID,
  via: 169650002,
  flooded: 169650003,
  destination: DEMO_DESTINATION_ID,
  detour: 169650005,
  isolated: 169650006,
  gaugeHwmId: 1,
});

/** Stress revision of every fixture: the empty revision-zero overlay. */
export const FIXTURE_STRESS_REVISION = 0;
/** Revision of the Helene Historic Peak scenario applied by `GRAPH_READY`. */
export const FIXTURE_READY_SCENARIO_REVISION = 1;
/** Severity applied to reach the stale-retained-values state (revision 2). */
export const FIXTURE_STALE_SEVERITY = 80;
/** Pending request token of the analysis-pending fixture; also the first coordinator token. */
export const FIXTURE_PENDING_TOKEN = 1;

/** Technical detail of the typed `current-key-error` analysis failure. */
export const FIXTURE_CURRENT_KEY_ERROR_DETAIL = "Deterministic fixture current-key error.";

/** Fixed phase timings every fixture result reports (no clock is read). */
export const FIXTURE_PHASE_TIMINGS: Readonly<Omit<FloodLineAnalysisTimings, "executor">> = Object.freeze({
  mapWarmRenderMs: 40,
  kpiPaintMs: 120,
  componentsMs: 5,
  discoveryMs: 10,
  baseRoutingMs: 8,
  unionConstructionMs: 1,
  probesMs: 25,
  totalAnalysisMs: 60,
  executorMs: 62,
  cleanupMs: 2,
});

/** Typed failure thrown by the fixture executor for `graph-unavailable` and `current-key-error`. */
export class FixtureAnalysisError extends Error {
  override readonly name = "FixtureAnalysisError";
  readonly kind: DeterministicFixtureKind;
  readonly code: string;

  constructor(kind: DeterministicFixtureKind, code: string, message: string) {
    super(message);
    this.kind = kind;
    this.code = code;
  }
}

/** Thrown when the state reached by the production reducer no longer matches the fixture's declaration. */
export class FixtureDriftError extends Error {
  override readonly name = "FixtureDriftError";
  constructor(kind: DeterministicFixtureKind, detail: string) {
    super(`Deterministic fixture "${kind}" drifted from the production reducer: ${detail}`);
  }
}

// ---------------------------------------------------------------------------
// Fixture graphs
// ---------------------------------------------------------------------------

type GraphVariant = "base" | "isolated-pocket" | "all-flooded" | "calm";

function fixtureSnapshot(variant: GraphVariant): GraphSnapshot {
  const { origin, via, flooded, destination, detour, isolated, gaugeHwmId } = FLOODLINE_HARNESS_IDS;
  const at = (index: number) => ({ lat: 35.5 + index * 0.01, lon: -82.5 + index * 0.01 });
  const allFlooded = variant === "all-flooded";
  const calm = variant === "calm";
  const roads: RoadRecord[] = [
    makeRoad(0, origin, via, 100),
    makeRoad(1, via, origin, 100),
    makeRoad(2, via, flooded, 100),
    makeRoad(3, flooded, via, 100),
    makeRoad(4, flooded, destination, 100),
    makeRoad(5, destination, flooded, 100),
    makeRoad(6, origin, detour, 200),
    // The detour's far leg is submerged in the pocket variant, which removes the flood-safe route.
    makeRoad(7, detour, destination, 200, variant === "isolated-pocket" ? "submerged" : "dry"),
    makeRoad(8, destination, detour, 200, variant === "isolated-pocket" ? "submerged" : "dry"),
    makeRoad(9, detour, origin, 200),
  ];
  return buildGraphSnapshot({
    intersections: [
      makeIntersection(origin, { ...at(0), is_flooded: allFlooded }),
      makeIntersection(via, { ...at(1), is_flooded: allFlooded }),
      makeIntersection(flooded, { ...at(2), is_flooded: !calm, hwm_count: calm ? 0 : 2 }),
      makeIntersection(destination, { ...at(3), is_flooded: allFlooded }),
      makeIntersection(detour, { ...at(4), is_flooded: allFlooded }),
      makeIntersection(isolated, { ...at(5), component_id: 1, is_lcc: false, is_flooded: allFlooded }),
    ],
    gauges: [makeGauge(gaugeHwmId)],
    roads,
    floods: [makeFloodLink(gaugeHwmId, flooded)],
  });
}

const VARIANT_BY_KIND: Readonly<Record<Exclude<DeterministicFixtureKind, "graph-unavailable">, GraphVariant>> = {
  "graph-ready": "base",
  "analysis-pending": "base",
  "stale-retained-values": "base",
  "current-key-error": "base",
  "no-current-flood-safe-route": "isolated-pocket",
  "no-active-lcc": "all-flooded",
  "no-articulation-candidate": "calm",
};

// ---------------------------------------------------------------------------
// Fixed analysis values
// ---------------------------------------------------------------------------

function freshnessKey(scenarioRevision: number): StateFreshnessKey {
  return Object.freeze({
    scenarioRevision,
    stressRevision: FIXTURE_STRESS_REVISION,
    originId: FLOODLINE_HARNESS_IDS.origin,
    destinationId: FLOODLINE_HARNESS_IDS.destination,
  });
}

const percentOf = (detached: number, lccSize: number): number => (100 * detached) / Math.max(1, lccSize - 1);

function candidate(
  intersectionId: IntersectionId,
  lccSize: number,
  detachedCount: number,
  scenarioRevision: number,
): ChokepointCandidate {
  return Object.freeze({
    intersectionId,
    lccSize,
    detachedCount,
    detachedPercentage: percentOf(detachedCount, lccSize),
    rankKey: Object.freeze([-detachedCount, intersectionId] as const),
    scenarioRevision,
    stressRevision: FIXTURE_STRESS_REVISION,
  });
}

function emptyChokepoints(
  key: StateFreshnessKey,
  lccId: string | null,
  lccSize: number,
  reason: "no-active-lcc" | "no-articulation-candidates",
): ChokepointResult {
  return Object.freeze({ key, lccId, lccSize, candidates: Object.freeze([]), status: "empty", reason });
}

function hardCut(c: ChokepointCandidate, currentDistanceM: number, key: StateFreshnessKey): RouteAwareImpact {
  return Object.freeze({
    candidateId: c.intersectionId,
    label: "hard_cut",
    currentDistanceM,
    replacementDistanceM: null,
    distanceDeltaM: null,
    detachedCount: c.detachedCount,
    detachedPercentage: c.detachedPercentage,
    reason: "candidate-closure",
    key,
  });
}

function unavailableImpact(c: ChokepointCandidate, key: StateFreshnessKey): RouteAwareImpact {
  return Object.freeze({
    candidateId: c.intersectionId,
    label: "unavailable",
    currentDistanceM: null,
    replacementDistanceM: null,
    distanceDeltaM: null,
    detachedCount: c.detachedCount,
    detachedPercentage: c.detachedPercentage,
    reason: "no-current-flood-safe-route",
    key,
  });
}

/**
 * Chokepoints and route-aware impacts for one fixture graph at Helene Historic Peak.
 * DFS root is the smallest LCC id, as in the design's Tarjan formula.
 */
function chokepointsFor(
  kind: Exclude<DeterministicFixtureKind, "graph-unavailable" | "current-key-error">,
  base: FloodLineAnalysisResult,
  key: StateFreshnessKey,
): { readonly chokepoints: ChokepointResult; readonly impacts: RouteAwareImpactResult } {
  const { origin, via, detour } = FLOODLINE_HARNESS_IDS;
  const revision = key.scenarioRevision;
  const lccId = String(via);
  const floodSafe = base.floodSafeRoute;
  const currentDistanceM = floodSafe !== null && "totalDistanceM" in floodSafe ? floodSafe.totalDistanceM : null;

  switch (kind) {
    case "no-active-lcc":
      return {
        chokepoints: emptyChokepoints(key, null, 0, "no-active-lcc"),
        impacts: Object.freeze({ key, impacts: Object.freeze([]), complete: true }),
      };
    case "no-articulation-candidate":
      return {
        chokepoints: emptyChokepoints(key, lccId, 5, "no-articulation-candidates"),
        impacts: Object.freeze({ key, impacts: Object.freeze([]), complete: true }),
      };
    case "no-current-flood-safe-route": {
      // Active LCC {via, origin, detour} (path via-origin-detour): removing origin detaches `detour`.
      const originCandidate = candidate(origin, 3, 1, revision);
      return {
        chokepoints: Object.freeze({
          key,
          lccId,
          lccSize: 3,
          candidates: Object.freeze([originCandidate]),
          status: "available",
          reason: null,
        }),
        impacts: Object.freeze({ key, impacts: Object.freeze([unavailableImpact(originCandidate, key)]), complete: true }),
      };
    }
    default: {
      // Active LCC {via, origin, detour, destination}: path via-origin-detour-destination.
      // origin detaches {detour, destination}; detour detaches {destination}.
      const originCandidate = candidate(origin, 4, 2, revision);
      const detourCandidate = candidate(detour, 4, 1, revision);
      const distance = currentDistanceM ?? 0;
      return {
        chokepoints: Object.freeze({
          key,
          lccId,
          lccSize: 4,
          candidates: Object.freeze([originCandidate, detourCandidate]),
          status: "available",
          reason: null,
        }),
        impacts: Object.freeze({
          key,
          impacts: Object.freeze([hardCut(originCandidate, distance, key), hardCut(detourCandidate, distance, key)]),
          complete: true,
        }),
      };
    }
  }
}

function timingsFor(executor: AnalysisExecutorKind): FloodLineAnalysisTimings {
  return Object.freeze({ executor, ...FIXTURE_PHASE_TIMINGS });
}

function buildAnalysis(
  kind: Exclude<DeterministicFixtureKind, "graph-unavailable" | "current-key-error">,
  session: ValidatedGraphSession,
): FloodLineAnalysisResult {
  const overlay = classifyScenario(
    session.snapshot,
    scenarioInputForPreset("helene-peak"),
    FIXTURE_READY_SCENARIO_REVISION,
  );
  const { origin, destination } = {
    origin: FLOODLINE_HARNESS_IDS.origin,
    destination: FLOODLINE_HARNESS_IDS.destination,
  };
  const production = createSynchronousExecutor({
    snapshot: session.snapshot,
    indexes: session.indexes,
    now: () => 0,
  }).run(
    { overlay, stress: createInitialStressOverlay(), originId: origin, destinationId: destination },
    FIXTURE_PENDING_TOKEN,
  ) as FloodLineAnalysisResult;
  const key = freshnessKey(overlay.revision);
  const { chokepoints, impacts } = chokepointsFor(kind, production, key);
  return Object.freeze({
    key,
    kpis: production.kpis,
    ranking: Object.freeze({
      scenarioRevision: key.scenarioRevision,
      stressRevision: key.stressRevision,
      rows: production.ranking.rows,
    }),
    baselineRoute: production.baselineRoute,
    floodSafeRoute: production.floodSafeRoute,
    diagnosis: production.diagnosis,
    chokepoints,
    impacts,
    durationMs: production.durationMs,
    timings: timingsFor("synchronous"),
  });
}

/**
 * Re-stamps the fixed analysis with one request's freshness key, so the coordinator and the reducer
 * accept it. The key (scenario revision, stress revision, endpoints) follows the request, so a test
 * that closes an intersection still gets a result for its own key. Values are the fixture's own.
 */
function stampAnalysis(
  analysis: FloodLineAnalysisResult,
  request: AnalysisRequest,
  executor: AnalysisExecutorKind,
): FloodLineAnalysisResult {
  const key = freshnessKeyOf(request);
  return {
    key,
    kpis: analysis.kpis,
    ranking: { ...analysis.ranking, scenarioRevision: key.scenarioRevision, stressRevision: key.stressRevision },
    baselineRoute: analysis.baselineRoute,
    floodSafeRoute: analysis.floodSafeRoute,
    diagnosis: analysis.diagnosis,
    chokepoints: { ...analysis.chokepoints, key },
    impacts: { ...analysis.impacts, key },
    durationMs: analysis.durationMs,
    timings: timingsFor(executor),
  };
}

// ---------------------------------------------------------------------------
// Fixture factory
// ---------------------------------------------------------------------------

interface FixtureDeclaration {
  readonly scenarioRevision: number;
  readonly expectedAnnouncement: string;
  readonly expectedReason: string | null;
  readonly expectedRecovery: readonly FixtureRecoveryAction[];
}

const READY_ANNOUNCEMENT = "Graph ready: 6 intersections, 10 roads, 1 flood gauge. Scenario controls are enabled.";

/** Fixed declarations. The harness verifies the production reducer reaches exactly these announcements. */
const DECLARATIONS: Readonly<Record<DeterministicFixtureKind, FixtureDeclaration>> = {
  "graph-unavailable": {
    scenarioRevision: 0,
    expectedAnnouncement:
      "Critical error: Graph data could not be loaded. The graph data could not be downloaded. Reload the page to try again. Routing and simulation controls are disabled.",
    expectedReason: "GRAPH_ASSET_FETCH_FAILED",
    expectedRecovery: ["reload"],
  },
  "graph-ready": {
    scenarioRevision: FIXTURE_READY_SCENARIO_REVISION,
    expectedAnnouncement: READY_ANNOUNCEMENT,
    expectedReason: null,
    expectedRecovery: [],
  },
  "analysis-pending": {
    scenarioRevision: FIXTURE_READY_SCENARIO_REVISION,
    expectedAnnouncement: "Analysis for scenario revision 1, stress revision 0 is pending.",
    expectedReason: null,
    expectedRecovery: [],
  },
  "stale-retained-values": {
    scenarioRevision: FIXTURE_READY_SCENARIO_REVISION + 1,
    expectedAnnouncement:
      "Scenario changed to Custom: surge severity 80 of 100, node intensity 1, road intensity 1. Reset option: Helene Historic Peak. Recalculating metrics and routes.",
    expectedReason: null,
    expectedRecovery: [],
  },
  "current-key-error": {
    scenarioRevision: FIXTURE_READY_SCENARIO_REVISION,
    expectedAnnouncement:
      "Analysis failed for the current scenario. Showing the last valid metrics, marked out of date. Retry the analysis or reload the page.",
    expectedReason: "ANALYSIS_FAILED",
    expectedRecovery: ["retry", "reload"],
  },
  "no-current-flood-safe-route": {
    scenarioRevision: FIXTURE_READY_SCENARIO_REVISION,
    expectedAnnouncement:
      "No flood-safe route from 3471362460 to 169659519. Baseline route: 300 meters over 3 roads. Isolation diagnosis for scenario revision 1: the origin can reach 3 active intersections, the destination is not reachable, 2 blocking roads listed.",
    expectedReason: "no-current-flood-safe-route",
    expectedRecovery: ["restore-all", "reset-demo"],
  },
  "no-active-lcc": {
    scenarioRevision: FIXTURE_READY_SCENARIO_REVISION,
    expectedAnnouncement:
      "No flood-safe route from 3471362460 to 169659519. Baseline route: 300 meters over 3 roads. Isolation diagnosis for scenario revision 1: the origin is flooded or unknown, the destination is not reachable, no blocking roads are listed.",
    expectedReason: "no-active-lcc",
    expectedRecovery: ["restore-all", "reset-demo"],
  },
  "no-articulation-candidate": {
    scenarioRevision: FIXTURE_READY_SCENARIO_REVISION,
    expectedAnnouncement:
      "Flood-safe route found from 3471362460 to 169659519: 300 meters over 3 roads. Baseline route: 300 meters over 3 roads.",
    expectedReason: "no-articulation-candidates",
    expectedRecovery: [],
  },
};

/** Builds the fixture for `kind`: a fresh graph session and a fixed analysis result, no I/O. */
export function createDeterministicFixture(kind: DeterministicFixtureKind): DeterministicFixture {
  const declaration = DECLARATIONS[kind];
  if (kind === "graph-unavailable") {
    return Object.freeze({
      kind,
      scenarioRevision: declaration.scenarioRevision,
      stressRevision: FIXTURE_STRESS_REVISION,
      originId: null,
      destinationId: null,
      expectedAnnouncement: declaration.expectedAnnouncement,
      expectedReason: declaration.expectedReason,
      expectedRecovery: Object.freeze([...declaration.expectedRecovery]),
      graphSession: null,
      analysis: null,
    });
  }
  const session = createFloodLineFixtureSession({ snapshot: fixtureSnapshot(VARIANT_BY_KIND[kind]) });
  const analysis = kind === "current-key-error" ? null : buildAnalysis(kind, session);
  return Object.freeze({
    kind,
    scenarioRevision: declaration.scenarioRevision,
    stressRevision: FIXTURE_STRESS_REVISION,
    originId: FLOODLINE_HARNESS_IDS.origin,
    destinationId: FLOODLINE_HARNESS_IDS.destination,
    expectedAnnouncement: declaration.expectedAnnouncement,
    expectedReason: declaration.expectedReason,
    expectedRecovery: Object.freeze([...declaration.expectedRecovery]),
    graphSession: session,
    analysis,
  });
}

// ---------------------------------------------------------------------------
// Reducer injection
// ---------------------------------------------------------------------------

function unavailableLoadError(): GraphLoadError {
  return new GraphLoadError({
    code: "GRAPH_ASSET_FETCH_FAILED",
    kind: "asset",
    phase: "booting",
    message: "Deterministic fixture graph-unavailable: the graph asset request failed.",
    userMessage: "The graph data could not be downloaded.",
    recovery: "reload",
    diagnostics: ["Deterministic fixture graph-unavailable"],
  });
}

/** Actions that take a fresh state to the fixture's initial state, through the production reducer. */
export function fixtureActions(fixture: DeterministicFixture): readonly AppAction[] {
  const { kind, graphSession: session, analysis } = fixture;
  if (kind === "graph-unavailable") {
    return [{ type: "GRAPH_PHASE", phase: "booting" }, { type: "GRAPH_FAILED", error: unavailableLoadError() }];
  }
  if (session === null) throw new FixtureDriftError(kind, "the fixture has no graph session");
  const revision = FIXTURE_READY_SCENARIO_REVISION;
  const key: StateFreshnessKey = {
    scenarioRevision: revision,
    stressRevision: fixture.stressRevision,
    originId: fixture.originId,
    destinationId: fixture.destinationId,
  };
  const ready: AppAction = { type: "GRAPH_READY", session };
  const started: AppAction = { type: "ANALYSIS_STARTED", requestToken: FIXTURE_PENDING_TOKEN, key };
  const completed = (): AppAction => {
    if (analysis === null) throw new FixtureDriftError(kind, "the fixture has no analysis result");
    return { type: "ANALYSIS_COMPLETED", token: FIXTURE_PENDING_TOKEN, result: analysis };
  };

  switch (kind) {
    case "graph-ready":
      return [ready];
    case "analysis-pending":
      return [ready, started, { type: "ANNOUNCE", message: DECLARATIONS[kind].expectedAnnouncement }];
    case "stale-retained-values":
      // A valid result for revision 1, then a scenario change: KPIs and ranking stay, marked stale.
      return [ready, started, completed(), { type: "SET_SEVERITY", severity: FIXTURE_STALE_SEVERITY }];
    case "current-key-error":
      return [
        ready,
        started,
        {
          type: "ANALYSIS_FAILED",
          token: FIXTURE_PENDING_TOKEN,
          key,
          error: { message: `Analysis failed: ${FIXTURE_CURRENT_KEY_ERROR_DETAIL}` },
        },
      ];
    case "no-current-flood-safe-route":
    case "no-active-lcc":
    case "no-articulation-candidate":
      return [ready, started, completed()];
  }
}

/**
 * Builds the fixture's initial reducer state. The state must reach exactly the declared
 * announcement and scenario revision through the production reducer, or the fixture is
 * reported as drifted instead of silently testing a different state.
 */
function initialStateFor(fixture: DeterministicFixture): AppState {
  let state = createInitialAppState();
  for (const action of fixtureActions(fixture)) state = appReducer(state, action);
  if (state.announcement !== fixture.expectedAnnouncement) {
    throw new FixtureDriftError(
      fixture.kind,
      `announcement "${state.announcement}" differs from the declared "${fixture.expectedAnnouncement}"`,
    );
  }
  if (fixture.graphSession !== null) {
    const revision = state.scenario?.revision;
    if (revision !== fixture.scenarioRevision) {
      throw new FixtureDriftError(fixture.kind, `scenario revision ${String(revision)} differs from ${fixture.scenarioRevision}`);
    }
  }
  return state;
}

// ---------------------------------------------------------------------------
// Executor seam
// ---------------------------------------------------------------------------

export interface FixtureExecutorCall {
  readonly token: number;
  readonly request: AnalysisRequest;
}

/** The executor the harness selected, with call and timing records and the pending-fixture release. */
export interface HarnessExecutor extends AnalysisExecutor {
  readonly kind: AnalysisExecutorKind;
  /** Every `run` call, in order. */
  readonly calls: readonly FixtureExecutorCall[];
  /** Timings reported by each completed run that carried them, in completion order. */
  readonly phaseTimings: readonly FloodLineAnalysisTimings[];
  /** Resolves the held `analysis-pending` run. A no-op for other fixtures. */
  release(): void;
}

function hasTimings(result: FloodLineAnalysisResult): boolean {
  return typeof (result as { timings?: unknown }).timings === "object" && result.timings !== null;
}

function createFixtureExecutor(fixture: DeterministicFixture, kind: AnalysisExecutorKind): AnalysisExecutor & {
  release(): void;
} {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const produce = (request: AnalysisRequest, _token: number): FloodLineAnalysisResult => {
    if (fixture.kind === "graph-unavailable") {
      throw new FixtureAnalysisError(fixture.kind, fixture.expectedReason ?? "GRAPH_UNAVAILABLE", "Deterministic fixture graph-unavailable.");
    }
    if (fixture.kind === "current-key-error" || fixture.analysis === null) {
      throw new FixtureAnalysisError(fixture.kind, fixture.expectedReason ?? "ANALYSIS_FAILED", FIXTURE_CURRENT_KEY_ERROR_DETAIL);
    }
    return stampAnalysis(fixture.analysis, request, kind);
  };
  return {
    kind,
    release: () => release(),
    run(request, token) {
      if (fixture.kind === "analysis-pending") return gate.then(() => produce(request, token));
      const result = produce(request, token);
      // A worker-routed executor always answers asynchronously; the synchronous one answers at once.
      return kind === "worker" ? Promise.resolve(result) : result;
    },
  };
}

function wrapExecutor(inner: AnalysisExecutor & { release?: () => void }, kind: AnalysisExecutorKind): HarnessExecutor {
  const calls: FixtureExecutorCall[] = [];
  const phaseTimings: FloodLineAnalysisTimings[] = [];
  const record = (result: FloodLineAnalysisResult): void => {
    if (hasTimings(result)) phaseTimings.push(result.timings);
  };
  return {
    kind,
    calls,
    phaseTimings,
    release: () => inner.release?.(),
    ...(inner.dispose === undefined ? {} : { dispose: () => inner.dispose?.() }),
    run(request, token) {
      calls.push({ token, request });
      const outcome = inner.run(request, token);
      if (typeof (outcome as PromiseLike<FloodLineAnalysisResult>).then === "function") {
        return (outcome as PromiseLike<FloodLineAnalysisResult>).then((result) => {
          record(result);
          return result;
        });
      }
      record(outcome as FloodLineAnalysisResult);
      return outcome;
    },
  };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export interface FloodLineHarness {
  readonly fixture: DeterministicFixture;
  /** The state the production reducer holds after the fixture injection. */
  readonly initialState: AppState;
  /** The selected executor (fixture executor or `options.analysisExecutor`), with its records. */
  readonly executor: HarnessExecutor;
  readonly executorKind: AnalysisExecutorKind;
  /** Phase timings reported by the selected executor so far. */
  readonly phaseTimings: readonly FloodLineAnalysisTimings[];
  readonly mapControllerFactory: MapControllerFactory | null;
  /** The coordinator over the selected executor (immediate yield, fixed clock). Created on first use. */
  readonly coordinator: AnalysisCoordinator;
  getState(): AppState;
  /** Applies one action with the production reducer and returns the new state. */
  dispatch(action: AppAction): AppState;
  /**
   * Requests analysis for the current scenario and endpoints, mirrors the app's
   * `ANALYSIS_STARTED` / `ANALYSIS_COMPLETED` dispatches, and resolves with the outcome.
   * For `analysis-pending` it resolves only after `releasePending()`.
   */
  runAnalysis(): Promise<AnalysisOutcome>;
  /** Releases the held `analysis-pending` executor run. */
  releasePending(): void;
  /** Disposes the fixture's graph session. */
  dispose(): void;
}

export function createFloodLineHarness(options: FloodLineHarnessOptions = {}): FloodLineHarness {
  const fixture = options.fixture ?? createDeterministicFixture("graph-ready");
  const executorKind = options.executorKind ?? "synchronous";
  const executor = wrapExecutor(options.analysisExecutor ?? createFixtureExecutor(fixture, executorKind), executorKind);

  let state = initialStateFor(fixture);
  const initialState = state;
  let coordinator: AnalysisCoordinator | null = null;

  const coordinatorFor = (): AnalysisCoordinator => {
    if (coordinator !== null) return coordinator;
    const session = fixture.graphSession;
    if (session === null) throw new Error(`Fixture "${fixture.kind}" has no graph session, so it has no analysis coordinator.`);
    coordinator = createAnalysisCoordinator({
      snapshot: session.snapshot,
      indexes: session.indexes,
      executor,
      now: () => 0,
      yieldFn: immediateYield,
    });
    return coordinator;
  };

  const dispatch = (action: AppAction): AppState => {
    state = appReducer(state, action);
    return state;
  };

  return {
    fixture,
    initialState,
    executor,
    executorKind,
    get phaseTimings() {
      return executor.phaseTimings;
    },
    mapControllerFactory: options.mapControllerFactory ?? null,
    get coordinator() {
      return coordinatorFor();
    },
    getState: () => state,
    dispatch,
    async runAnalysis() {
      const scenario = state.scenario;
      if (scenario === null) throw new FixtureDriftError(fixture.kind, "no scenario overlay to analyze");
      const request: AnalysisRequest = {
        overlay: scenario,
        stress: state.floodLine.stress,
        originId: state.originId,
        destinationId: state.destinationId,
      };
      const activeCoordinator = coordinatorFor();
      const pending = activeCoordinator.analyze(request);
      dispatch({
        type: "ANALYSIS_STARTED",
        requestToken: activeCoordinator.latestRequestToken,
        key: freshnessKeyOf(request),
      });
      const outcome = await pending;
      // A stale outcome dispatches nothing: the reducer keeps the current state (Requirement 13.4).
      if (outcome.status === "fresh") {
        dispatch({ type: "ANALYSIS_COMPLETED", token: outcome.requestToken, result: outcome.result });
      } else if (outcome.status === "error") {
        dispatch({
          type: "ANALYSIS_FAILED",
          token: outcome.requestToken,
          key: outcome.key,
          error: { message: outcome.message },
        });
      }
      return outcome;
    },
    releasePending: () => executor.release(),
    dispose: () => fixture.graphSession?.dispose(),
  };
}
