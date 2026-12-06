/**
 * Stress-aware analysis unit tests (floodline-stress-testing, task 3.3).
 *
 * Covers disabled route exclusion, frontier/submerged semantics, weak versus
 * directed connectivity, KPI conservation, unchanged ranking values,
 * topology-preserving stress changes, isolation fields, source-data
 * separation, and the revision-stamped wrappers that carry retained values.
 *
 * Fixture graph (ids 1..9; `component_id` is the audited source value):
 *
 *   ord 0: 1 -> 2  10      ord 5: 2 -> 2   1 (self-loop)
 *   ord 1: 2 -> 3  10      ord 6: 1 -> 2  12 (parallel to ord 0)
 *   ord 2: 3 -> 4  10      ord 7: 7 -> 8   4
 *   ord 3: 4 -> 3   5      ord 8: 1 -> 9  20
 *   ord 4: 5 -> 6   7      ord 9: 9 -> 4  20 (bypass of 2 and 3)
 *
 * Audited component_id: {1,2,3,4,9} = 10, {5,6} = 20, {7,8} = 30. Weak active
 * components are labelled by their minimum member id: "1", "5", "7".
 * Gauges 100 / 101 / 102 link to intersections 2 / 3 / 6.
 *
 * Stale-value note: the wrappers (`StampedKpiResult`, `GaugeRankingResult`,
 * route/diagnosis stamps) carry the stress revision of a retained value; the
 * last describe block also drives the production reducer (`StateFreshnessKey`,
 * stress-aware `isStale`) to prove stress-driven retention and replacement.
 *
 * Validates: Requirements 7.1-7.7, 10.1, 13.1-13.6, 18.1.
 */
import { describe, expect, it } from "vitest";

import { isNoRouteResult } from "../../src/analysis/analysisTypes";
import type { RouteResult } from "../../src/analysis/analysisTypes";
import { computeActiveComponents, computeDirectedReachability } from "../../src/analysis/connectedComponents";
import { computeLiveKpis, computeLiveKpisWithRevisions } from "../../src/analysis/fragmentationKpis";
import type { LiveKpis } from "../../src/analysis/fragmentationKpis";
import { rankGauges, rankGaugesWithRevisions } from "../../src/analysis/gaugeRanking";
import { diagnoseIsolation } from "../../src/analysis/isolationDiagnosis";
import { createRoutingEngine, diagnoseNoRoute } from "../../src/analysis/routingEngine";
import { floodLineView, isStale } from "../../src/app/selectors";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { GraphSnapshot, RoadStatus } from "../../src/data/graphTypes";
import type { CompositeActivity } from "../../src/scenario/classifyScenario";
import type { NodeState, ScenarioOverlay, StressOverlay } from "../../src/scenario/scenarioTypes";
import { createInitialStressOverlay, createStressController } from "../../src/scenario/stressController";
import {
  FIXTURE_READY_SCENARIO_REVISION,
  FLOODLINE_HARNESS_IDS,
  createDeterministicFixture,
  createFloodLineHarness,
} from "../../src/testFixtures/floodlineHarness";
import {
  buildGraphSnapshot,
  makeFloodLink,
  makeGauge,
  makeIntersection,
  makeRoad,
} from "../../src/testFixtures/graphGenerators";

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const AUDITED_COMPONENT: Readonly<Record<number, number>> = { 1: 10, 2: 10, 3: 10, 4: 10, 9: 10, 5: 20, 6: 20, 7: 30, 8: 30 };
const HWM_COUNT: Readonly<Record<number, number>> = { 2: 2, 3: 1, 6: 1 };

function buildFixture(affected: readonly [number, number, number] = [3, 1, 5]) {
  const graph: GraphSnapshot = buildGraphSnapshot({
    intersections: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((id) =>
      makeIntersection(id, { component_id: AUDITED_COMPONENT[id] as number, hwm_count: HWM_COUNT[id] ?? 0 }),
    ),
    gauges: [makeGauge(100, affected[0]), makeGauge(101, affected[1]), makeGauge(102, affected[2])],
    roads: [
      makeRoad(0, 1, 2, 10),
      makeRoad(1, 2, 3, 10),
      makeRoad(2, 3, 4, 10),
      makeRoad(3, 4, 3, 5),
      makeRoad(4, 5, 6, 7),
      makeRoad(5, 2, 2, 1),
      makeRoad(6, 1, 2, 12),
      makeRoad(7, 7, 8, 4),
      makeRoad(8, 1, 9, 20),
      makeRoad(9, 9, 4, 20),
    ],
    floods: [makeFloodLink(100, 2), makeFloodLink(101, 3), makeFloodLink(102, 6)],
  });
  return { graph, indexes: buildGraphIndexes(graph) };
}

const { graph, indexes } = buildFixture();
const controller = createStressController(indexes);

interface OverlayOptions {
  readonly revision?: number;
  readonly flooded?: readonly number[];
  readonly submerged?: readonly number[];
  readonly frontier?: readonly number[];
}

/** Overlay in which every road touching a flooded intersection is submerged, as the classifier produces. */
function overlayOf({ revision = 7, flooded = [], submerged = [], frontier = [] }: OverlayOptions = {}): ScenarioOverlay {
  const roadStatus = (ordinal: number): RoadStatus => {
    const road = graph.roads.find((candidate) => candidate.ordinal === ordinal)!;
    if (submerged.includes(ordinal) || flooded.includes(road.fromId) || flooded.includes(road.toId)) return "submerged";
    return frontier.includes(ordinal) ? "frontier" : "dry";
  };
  const roadState = new Map<number, RoadStatus>(graph.roads.map((road) => [road.ordinal, roadStatus(road.ordinal)]));
  return Object.freeze({
    revision,
    input: Object.freeze({ severity: 50, presetId: "custom", nodeIntensity: 1, roadIntensity: 1 }),
    nodeState: new Map<number, NodeState>(graph.intersections.map((node) => [node.id, flooded.includes(node.id) ? "flooded" : "active"])),
    roadState,
    floodedIntersectionIds: Object.freeze([...flooded].sort((a, b) => a - b)),
    submergedRoadOrdinals: Object.freeze([...roadState].filter(([, status]) => status === "submerged").map(([ordinal]) => ordinal)),
  });
}

function stressOf(...ids: number[]): StressOverlay {
  let overlay = createInitialStressOverlay();
  for (const id of ids) overlay = controller.disable(overlay, id).overlay;
  return overlay;
}

function route(outcome: unknown): RouteResult {
  expect(isNoRouteResult(outcome as RouteResult)).toBe(false);
  return outcome as RouteResult;
}

function kpiValue(result: ReturnType<typeof computeLiveKpis>): LiveKpis {
  expect(result.status).toBe("available");
  if (result.status !== "available") throw new Error(result.reason);
  return result.value;
}

/** LiveKpis without the two stress-only counters, which legitimately differ between disabled sets. */
function topologyKpis({ disabledIntersections: _a, disabledFloodedIntersections: _b, ...rest }: LiveKpis) {
  return rest;
}

// ---------------------------------------------------------------------------
// Disabled route exclusion and frontier / submerged semantics
// ---------------------------------------------------------------------------

describe("disabled route exclusion", () => {
  const scenario = overlayOf();
  const query = { originId: 1, destinationId: 4, scenario };

  it("takes the 30 m route through intersection 2 without stress", () => {
    const pair = createRoutingEngine(indexes).computeRoutes(query);
    for (const outcome of [pair.baseline, pair.floodSafe]) {
      expect(route(outcome)).toMatchObject({ roadOrdinals: [0, 1, 2], totalDistanceM: 30 });
    }
  });

  it("excludes a disabled intersection and every incident ROAD (self-loop and parallel included) from both variants", () => {
    const stress = stressOf(2);
    const pair = createRoutingEngine(indexes).computeRoutes({ ...query, stress });
    const incidentTo2 = new Set([0, 1, 5, 6]);
    for (const outcome of [pair.baseline, pair.floodSafe]) {
      const found = route(outcome);
      expect(found.intersectionIds).toEqual([1, 9, 4]);
      expect(found.roadOrdinals).toEqual([8, 9]);
      expect(found.totalDistanceM).toBe(40);
      expect(found.roadOrdinals.some((ordinal) => incidentTo2.has(ordinal))).toBe(false);
      expect(found.stressRevision).toBe(stress.revision);
    }
  });

  it("returns a stamped no-route when every alternative is disabled, and for a disabled endpoint", () => {
    const engine = createRoutingEngine(indexes);
    const closed = stressOf(2, 9);
    for (const kind of ["baseline", "flood-safe"] as const) {
      expect(engine.computeRoute({ ...query, stress: closed }, kind)).toMatchObject({
        status: "no-route",
        code: "NO_ROUTE",
        reason: "no-route",
        stressRevision: 2,
        scenarioRevision: 7,
      });
      for (const endpoint of [{ originId: 4, destinationId: 1 }, { originId: 1, destinationId: 4 }]) {
        expect(engine.computeRoute({ ...endpoint, scenario, stress: stressOf(1, 4) }, kind)).toMatchObject({
          status: "no-route",
          reason: "no-route",
        });
      }
    }
  });

  it("treats an empty stress overlay like no stress apart from the revision stamp", () => {
    const engine = createRoutingEngine(indexes);
    const bare = route(engine.computeRoute(query, "baseline"));
    const empty = route(createRoutingEngine(indexes).computeRoute({ ...query, stress: createInitialStressOverlay() }, "baseline"));
    const { stressRevision, ...rest } = empty;
    expect(stressRevision).toBe(0);
    expect(rest).toEqual(bare);
    expect("stressRevision" in bare).toBe(false);
  });
});

describe("frontier and submerged semantics under stress", () => {
  it("lets baseline use submerged roads while flood-safe uses dry/frontier only, and reports statuses", () => {
    const scenario = overlayOf({ submerged: [0], frontier: [1] });
    const pair = createRoutingEngine(indexes).computeRoutes({ originId: 1, destinationId: 4, scenario });
    expect(route(pair.baseline)).toMatchObject({
      roadOrdinals: [0, 1, 2],
      statusCounts: { dry: 1, frontier: 1, submerged: 1 },
      frontierRoadOrdinals: [1],
    });
    // Road 0 is excluded; the parallel road 6 (12 m) keeps the frontier road 1 eligible.
    expect(route(pair.floodSafe)).toMatchObject({
      roadOrdinals: [6, 1, 2],
      totalDistanceM: 32,
      statusCounts: { dry: 2, frontier: 1, submerged: 0 },
      frontierRoadOrdinals: [1],
    });
  });

  it("keeps a frontier road routable in flood-safe mode when stress removes the other way around", () => {
    const scenario = overlayOf({ frontier: [0, 6] });
    const stress = stressOf(9);
    const found = route(createRoutingEngine(indexes).computeRoute({ originId: 1, destinationId: 4, scenario, stress }, "flood-safe"));
    expect(found).toMatchObject({ roadOrdinals: [0, 1, 2], frontierRoadOrdinals: [0], stressRevision: 1 });
  });

  it("loses only the flood-safe route when submerged roads and a disabled bypass leave no eligible path", () => {
    const scenario = overlayOf({ submerged: [0, 6], frontier: [1] });
    const stress = stressOf(9);
    const engine = createRoutingEngine(indexes);
    const query = { originId: 1, destinationId: 4, scenario, stress };
    expect(route(engine.computeRoute(query, "baseline"))).toMatchObject({
      roadOrdinals: [0, 1, 2],
      statusCounts: { dry: 1, frontier: 1, submerged: 1 },
    });
    const floodSafe = engine.computeRoute(query, "flood-safe");
    expect(floodSafe).toMatchObject({ status: "no-route", reason: "no-route", stressRevision: 1 });

    // The no-route outcome feeds the diagnosis with the same stress.
    const diagnosis = diagnoseNoRoute(graph, indexes, scenario, floodSafe, undefined, stress);
    expect(diagnosis).toMatchObject({
      originReachable: true,
      destinationReachable: false,
      reachableFromOriginCount: 1,
      stressRevision: 1,
    });
    // Submerged roads keep their status; the dry road into disabled 9 is reported unchanged.
    expect(diagnosis?.blockingRoads.map((road) => [road.roadOrdinal, road.status, road.distanceFromOriginM])).toEqual([
      [0, "submerged", 0],
      [6, "submerged", 0],
      [8, "dry", 0],
    ]);
  });

  it("counts frontier roads as exposed risk, not flooded, in the KPIs", () => {
    const scenario = overlayOf({ submerged: [0, 4], frontier: [1, 2] });
    const kpis = kpiValue(computeLiveKpis(graph, scenario, undefined, stressOf(9)));
    expect(kpis.floodedRoadCount).toBe(2);
    expect(kpis.floodedRoadLengthM).toBe(17);
  });
});

// ---------------------------------------------------------------------------
// Weak versus directed connectivity
// ---------------------------------------------------------------------------

describe("weak versus directed connectivity", () => {
  const scenario = overlayOf();

  it("groups intersections joined by a one-way ROAD into one weak component", () => {
    const components = computeActiveComponents(graph, scenario);
    expect(components.componentIdByIntersection.get(5)).toBe("5");
    expect(components.componentIdByIntersection.get(6)).toBe("5");
    expect(components.componentCount).toBe(3);
    expect(components.largestComponentSize).toBe(5);
    expect([...components.componentSizes]).toEqual([["1", 5], ["5", 2], ["7", 2]]);
  });

  it("does not let the weak component imply directed reachability", () => {
    expect(computeDirectedReachability(indexes, scenario, 5, "forward")).toEqual(new Set([5, 6]));
    expect(computeDirectedReachability(indexes, scenario, 6, "forward")).toEqual(new Set([6]));
    expect(computeDirectedReachability(indexes, scenario, 6, "reverse")).toEqual(new Set([6, 5]));
    expect(computeDirectedReachability(indexes, scenario, 5, "reverse")).toEqual(new Set([5]));

    const backward = diagnoseIsolation(graph, indexes, scenario, 6, 5);
    expect(backward.originActiveComponentId).toBe("5");
    expect(backward.destinationActiveComponentId).toBe("5");
    expect(backward.destinationReachable).toBe(false);
    expect(backward.reachableFromOriginCount).toBe(1);

    const forward = diagnoseIsolation(graph, indexes, scenario, 5, 6);
    expect(forward.destinationReachable).toBe(true);
    expect(forward.reachableFromOriginCount).toBe(2);

    const engine = createRoutingEngine(indexes);
    expect(engine.computeRoute({ originId: 6, destinationId: 5, scenario }, "baseline")).toMatchObject({ status: "no-route" });
    expect(route(engine.computeRoute({ originId: 5, destinationId: 6, scenario }, "baseline"))).toMatchObject({ roadOrdinals: [4] });
  });

  it("splits the weak component when stress disables a member or a submerged ROAD cuts it", () => {
    const disabled = computeActiveComponents(graph, scenario, stressOf(6));
    expect(disabled.componentIdByIntersection.has(6)).toBe(false);
    expect(disabled.componentIdByIntersection.get(5)).toBe("5");
    expect(disabled.componentSizes.get("5")).toBe(1);
    expect(disabled.componentCount).toBe(3);

    const cut = computeActiveComponents(graph, overlayOf({ submerged: [4] }));
    expect(cut.componentIdByIntersection.get(5)).toBe("5");
    expect(cut.componentIdByIntersection.get(6)).toBe("6");
    expect(cut.componentCount).toBe(4);
  });

  it("ignores road direction when a disabled intersection splits a component, and ignores frontier roads", () => {
    // Disabling 2 and 9 leaves {1}, {3,4} (joined by two opposite roads), {5,6}, {7,8}.
    const components = computeActiveComponents(graph, overlayOf({ frontier: [2] }), stressOf(2, 9));
    expect([...components.componentSizes]).toEqual([["1", 1], ["3", 2], ["5", 2], ["7", 2]]);
  });

  it("gives the same components for a CompositeActivity and for a scenario plus stress", () => {
    const stress = stressOf(2, 9);
    const activity: CompositeActivity = { scenario, stress };
    expect(computeActiveComponents(graph, activity)).toEqual(computeActiveComponents(graph, scenario, stress));
    expect(computeActiveComponents(graph, scenario, createInitialStressOverlay())).toEqual(
      computeActiveComponents(graph, scenario),
    );
  });
});

// ---------------------------------------------------------------------------
// KPI conservation
// ---------------------------------------------------------------------------

describe("KPI conservation under stress", () => {
  // Flooded {3, 8}; disabled {2, 3, 7}: 3 is flooded and disabled (counted once).
  const scenario = overlayOf({ flooded: [3, 8] });
  const stress = stressOf(2, 3, 7);

  it("conserves active + flooded + disabled-only = total, counting the overlap once", () => {
    const kpis = kpiValue(computeLiveKpis(graph, scenario, undefined, stress));
    expect(kpis).toMatchObject({
      totalIntersections: 9,
      floodedIntersections: 2,
      disabledIntersections: 3,
      disabledFloodedIntersections: 1,
      activeIntersections: 5,
    });
    const disabledOnly = kpis.disabledIntersections - kpis.disabledFloodedIntersections;
    expect(kpis.activeIntersections + kpis.floodedIntersections + disabledOnly).toBe(kpis.totalIntersections);
  });

  it("derives component metrics from the composite network and matches the component module", () => {
    const components = computeActiveComponents(graph, scenario, stress);
    expect([...components.componentSizes.values()].reduce((sum, size) => sum + size, 0)).toBe(components.activeIntersectionCount);
    const kpis = kpiValue(computeLiveKpis(graph, scenario, components, stress));
    expect(kpis).toMatchObject({
      activeComponentCount: 2,
      largestActiveComponentSize: 3,
      fragmentationIndex: 0.4,
      floodedRoadCount: 4,
      floodedRoadLengthM: 10 + 10 + 5 + 4,
    });
    expect(kpis.activeComponentCount).toBe(components.componentCount);
    // Precomputed components give the same answer as computing inside.
    expect(computeLiveKpis(graph, scenario, undefined, stress)).toEqual(computeLiveKpis(graph, scenario, components, stress));
  });

  it("accepts a CompositeActivity in place of a scenario plus stress", () => {
    const activity: CompositeActivity = { scenario, stress };
    expect(computeLiveKpis(graph, activity)).toEqual(computeLiveKpis(graph, scenario, undefined, stress));
  });

  it("reports zero disabled counts and flood-only values without stress", () => {
    const components = computeActiveComponents(graph, scenario);
    const kpis = kpiValue(computeLiveKpis(graph, scenario, components));
    expect(kpis).toMatchObject({
      floodedIntersections: components.floodedIntersectionCount,
      activeIntersections: components.activeIntersectionCount,
      disabledIntersections: 0,
      disabledFloodedIntersections: 0,
    });
    expect(kpis.activeIntersections + kpis.floodedIntersections).toBe(kpis.totalIntersections);
    // An empty stress overlay changes nothing.
    expect(computeLiveKpis(graph, scenario, undefined, createInitialStressOverlay())).toEqual(computeLiveKpis(graph, scenario));
  });

  it("returns unavailable rather than a wrong number when components were computed without the stress", () => {
    const flood = computeActiveComponents(graph, scenario);
    const result = computeLiveKpis(graph, scenario, flood, stress);
    expect(result.status).toBe("unavailable");
    if (result.status === "unavailable") expect(result.reason).toMatch(/do not equal the 9 intersections/);
  });

  it("returns unavailable for a malformed stress overlay", () => {
    const broken = { revision: 1 } as unknown as StressOverlay;
    expect(computeLiveKpis(graph, scenario, undefined, broken)).toEqual({
      status: "unavailable",
      reason: "No stress overlay is available.",
    });
  });

  it("does not mutate the overlays it reads", () => {
    const before = [...stress.disabledIntersectionIds];
    const roadStates = [...scenario.roadState];
    computeLiveKpis(graph, scenario, undefined, stress);
    expect([...stress.disabledIntersectionIds]).toEqual(before);
    expect([...scenario.roadState]).toEqual(roadStates);
  });
});

// ---------------------------------------------------------------------------
// Ranking values, source-data separation
// ---------------------------------------------------------------------------

describe("gauge ranking under stress", () => {
  // Submerged 0, 1, 5 (self-loop) touch intersection 2; 1 touches 3; 4 touches 6.
  const scenario = overlayOf({ submerged: [0, 1, 4, 5] });

  it("ranks by simulated one-hop impact, counting a self-loop once", () => {
    const rows = rankGauges(indexes, scenario);
    expect(rows.map((row) => [row.rank, row.hwm_id, row.floodedRoadLengthM, row.floodedRoadCount])).toEqual([
      [1, 100, 21, 3],
      [2, 101, 10, 1],
      [3, 102, 7, 1],
    ]);
  });

  it("leaves rows identical whatever is disabled, including a gauge's own intersection", () => {
    const base = rankGauges(indexes, scenario);
    for (const stress of [stressOf(2), stressOf(2, 3, 6), stressOf(9)]) {
      const result = rankGaugesWithRevisions(indexes, scenario, stress);
      expect(result.rows).toEqual(base);
      expect(result.rows.map((row) => row.hwm_id)).toEqual([100, 101, 102]);
    }
  });

  it("stamps the wrapper with both revisions and keeps the stress stamp at 0 without stress", () => {
    const stress = stressOf(2, 3);
    expect(rankGaugesWithRevisions(indexes, scenario, stress)).toMatchObject({ scenarioRevision: 7, stressRevision: 2 });
    expect(rankGaugesWithRevisions(indexes, scenario)).toMatchObject({ scenarioRevision: 7, stressRevision: 0 });
    const result = rankGaugesWithRevisions(indexes, scenario, stress);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.rows)).toBe(true);
    // The stamp is on the wrapper, never inside a row.
    for (const row of result.rows) expect("stressRevision" in row).toBe(false);
  });

  it("copies affected_count through as source data and never lets it change the order", () => {
    const stress = stressOf(2);
    const original = rankGaugesWithRevisions(indexes, scenario, stress);
    expect(original.rows.map((row) => [row.hwm_id, row.affected_count])).toEqual([[100, 3], [101, 1], [102, 5]]);

    const altered = buildFixture([0, 0, 999]);
    const alteredResult = rankGaugesWithRevisions(altered.indexes, scenario, stress);
    expect(alteredResult.rows.map((row) => row.hwm_id)).toEqual([100, 101, 102]);
    expect(alteredResult.rows.map((row) => row.affected_count)).toEqual([0, 0, 999]);
    expect(alteredResult.rows.map((row) => row.impactKey)).toEqual(original.rows.map((row) => row.impactKey));
  });
});

// ---------------------------------------------------------------------------
// Isolation diagnosis fields and source-data separation
// ---------------------------------------------------------------------------

describe("isolation diagnosis under stress", () => {
  const scenario = overlayOf({ frontier: [0] });

  it("reports reachability, component ids, counts, and blocking roads for a disabled intersection", () => {
    const stress = stressOf(2);
    const diagnosis = diagnoseIsolation(graph, indexes, scenario, 1, 3, undefined, stress);
    expect(diagnosis).toMatchObject({
      scenarioRevision: 7,
      stressRevision: 1,
      originId: 1,
      destinationId: 3,
      originReachable: true,
      // 1 -> 9 -> 4 -> 3 bypasses the disabled intersection.
      destinationReachable: true,
      originActiveComponentId: "1",
      destinationActiveComponentId: "1",
      activeIntersectionCount: 8,
      reachableFromOriginCount: 4,
      floodedIsolatedIntersectionCount: 0,
    });
    // Both ROADs into disabled 2 leave the reachable set; the frontier status is reported unchanged.
    expect(diagnosis.blockingRoads).toEqual([
      { roadOrdinal: 0, fromId: 1, toId: 2, status: "frontier", distanceFromOriginM: 0 },
      { roadOrdinal: 6, fromId: 1, toId: 2, status: "dry", distanceFromOriginM: 0 },
    ]);
  });

  it("orders blocking roads by distance from the origin, road length, then ordinal", () => {
    const stress = stressOf(2, 9);
    const diagnosis = diagnoseIsolation(graph, indexes, scenario, 1, 3, undefined, stress);
    expect(diagnosis).toMatchObject({
      destinationReachable: false,
      originActiveComponentId: "1",
      destinationActiveComponentId: "3",
      activeIntersectionCount: 7,
      reachableFromOriginCount: 1,
    });
    expect(diagnosis.blockingRoads.map((road) => road.roadOrdinal)).toEqual([0, 6, 8]);
  });

  it("treats disabled endpoints as unreachable with no component and no blocking roads for a disabled origin", () => {
    const disabledDestination = diagnoseIsolation(graph, indexes, scenario, 1, 4, undefined, stressOf(4));
    expect(disabledDestination).toMatchObject({
      originReachable: true,
      destinationReachable: false,
      destinationActiveComponentId: null,
      stressRevision: 1,
    });

    const disabledOrigin = diagnoseIsolation(graph, indexes, scenario, 1, 4, undefined, stressOf(1));
    expect(disabledOrigin).toMatchObject({
      originReachable: false,
      destinationReachable: false,
      originActiveComponentId: null,
      reachableFromOriginCount: 0,
      blockingRoads: [],
    });
  });

  it("counts scenario-flooded intersections only in floodedIsolatedIntersectionCount", () => {
    const flooded = overlayOf({ flooded: [3] });
    const withStress = diagnoseIsolation(graph, indexes, flooded, 1, 4, undefined, stressOf(3, 2, 9));
    expect(withStress.floodedIsolatedIntersectionCount).toBe(1);
    expect(diagnoseIsolation(graph, indexes, overlayOf(), 1, 4, undefined, stressOf(2, 9)).floodedIsolatedIntersectionCount).toBe(0);
  });

  it("matches across CompositeActivity, scenario plus stress, and precomputed components", () => {
    const stress = stressOf(2, 9);
    const viaArgument = diagnoseIsolation(graph, indexes, scenario, 1, 3, undefined, stress);
    expect(diagnoseIsolation(graph, indexes, { scenario, stress }, 1, 3)).toEqual(viaArgument);
    expect(
      diagnoseIsolation(graph, indexes, scenario, 1, 3, computeActiveComponents(graph, scenario, stress), stress),
    ).toEqual(viaArgument);
  });

  it("omits stressRevision and equals the flood-only diagnosis without stress", () => {
    const flood = diagnoseIsolation(graph, indexes, scenario, 1, 4);
    expect("stressRevision" in flood).toBe(false);
    const { stressRevision, ...rest } = diagnoseIsolation(graph, indexes, scenario, 1, 4, undefined, createInitialStressOverlay());
    expect(stressRevision).toBe(0);
    expect(rest).toEqual(flood);
  });

  it("keeps the audited component_id separate from composite component ids", () => {
    const stress = stressOf(2, 9);
    const components = computeActiveComponents(graph, scenario, stress);
    // Composite ids are `String(min member id)`; the audited ids (10, 20, 30) never leak in.
    expect([...components.componentSizes.keys()].sort()).toEqual(["1", "3", "5", "7"]);
    expect(components.componentCount).toBe(4);
    const diagnosis = diagnoseIsolation(graph, indexes, scenario, 1, 3, components, stress);
    // The audited count (3 distinct component_id values) is source metadata and never changes.
    expect(graph.inventory.componentCount).toBe(3);
    expect(diagnosis.verifiedComponentCount).toBe(3);
    expect(diagnoseIsolation(graph, indexes, scenario, 1, 3).verifiedComponentCount).toBe(3);
    expect(diagnoseIsolation(graph, indexes, overlayOf({ flooded: [5, 6] }), 1, 3).verifiedComponentCount).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Topology-preserving stress changes
// ---------------------------------------------------------------------------

describe("topology-preserving stress changes", () => {
  const scenario = overlayOf({ flooded: [3, 8] });
  const query = { originId: 1, destinationId: 4, scenario };

  /** {3} reached by disable 3, disable 8, restore 8: same set as `onlyThree`, higher revision. */
  const onlyThree = stressOf(3);
  const sameSetLaterRevision = (() => {
    let overlay = stressOf(3, 8);
    overlay = controller.restore(overlay, 8).overlay;
    return overlay;
  })();

  it("starts from distinct stress overlays with equal sets and different revisions", () => {
    expect(onlyThree.revision).toBe(1);
    expect(sameSetLaterRevision.revision).toBe(3);
    expect(sameSetLaterRevision.disabledIntersectionIds).toEqual(onlyThree.disabledIntersectionIds);
    expect(sameSetLaterRevision).not.toBe(onlyThree);
  });

  it("keeps route, KPI, ranking, and diagnosis values equal and moves only the stress stamps", () => {
    const engineA = createRoutingEngine(indexes);
    const engineB = createRoutingEngine(indexes);
    for (const kind of ["baseline", "flood-safe"] as const) {
      const a = route(engineA.computeRoute({ ...query, stress: onlyThree }, kind));
      const b = route(engineB.computeRoute({ ...query, stress: sameSetLaterRevision }, kind));
      expect(a.stressRevision).toBe(1);
      expect(b.stressRevision).toBe(3);
      const { stressRevision: _a, ...valuesA } = a;
      const { stressRevision: _b, ...valuesB } = b;
      expect(valuesB).toEqual(valuesA);
    }

    const kpisA = computeLiveKpisWithRevisions(graph, scenario, undefined, onlyThree);
    const kpisB = computeLiveKpisWithRevisions(graph, scenario, undefined, sameSetLaterRevision);
    expect(kpisB.kpis).toEqual(kpisA.kpis);
    expect([kpisA.stressRevision, kpisB.stressRevision]).toEqual([1, 3]);

    const rankingA = rankGaugesWithRevisions(indexes, scenario, onlyThree);
    const rankingB = rankGaugesWithRevisions(indexes, scenario, sameSetLaterRevision);
    expect(rankingB.rows).toEqual(rankingA.rows);
    expect([rankingA.stressRevision, rankingB.stressRevision]).toEqual([1, 3]);

    const { stressRevision: _sa, ...diagnosisA } = diagnoseIsolation(graph, indexes, scenario, 1, 4, undefined, onlyThree);
    const { stressRevision: _sb, ...diagnosisB } = diagnoseIsolation(graph, indexes, scenario, 1, 4, undefined, sameSetLaterRevision);
    expect(diagnosisB).toEqual(diagnosisA);
  });

  it("keeps component and flood-safe values when the extra disabled intersection is already flooded", () => {
    const extra = stressOf(3, 8);
    expect(computeActiveComponents(graph, scenario, extra)).toEqual(computeActiveComponents(graph, scenario, onlyThree));
    expect(computeActiveComponents(graph, scenario, onlyThree)).toEqual(computeActiveComponents(graph, scenario));

    // Only the stress-only counters change.
    const kpisThree = kpiValue(computeLiveKpis(graph, scenario, undefined, onlyThree));
    const kpisExtra = kpiValue(computeLiveKpis(graph, scenario, undefined, extra));
    expect(topologyKpis(kpisExtra)).toEqual(topologyKpis(kpisThree));
    expect([kpisThree.disabledIntersections, kpisExtra.disabledIntersections]).toEqual([1, 2]);
    expect([kpisThree.disabledFloodedIntersections, kpisExtra.disabledFloodedIntersections]).toEqual([1, 2]);

    const safeThree = route(createRoutingEngine(indexes).computeRoute({ ...query, stress: onlyThree }, "flood-safe"));
    const safeNone = route(createRoutingEngine(indexes).computeRoute(query, "flood-safe"));
    expect({ ...safeThree, stressRevision: undefined }).toEqual({ ...safeNone, stressRevision: undefined });
    expect(safeNone.roadOrdinals).toEqual([8, 9]);
  });

  it("changes the baseline route when a flooded intersection is disabled, because baseline otherwise uses its submerged roads", () => {
    const engine = createRoutingEngine(indexes);
    expect(route(engine.computeRoute(query, "baseline")).roadOrdinals).toEqual([0, 1, 2]);
    expect(route(createRoutingEngine(indexes).computeRoute({ ...query, stress: onlyThree }, "baseline")).roadOrdinals).toEqual([8, 9]);
  });

  it("does not change the audited gauge ranking when stress changes the composite topology", () => {
    const withSubmerged = overlayOf({ submerged: [0, 1, 4, 5] });
    const none = rankGauges(indexes, withSubmerged);
    expect(rankGaugesWithRevisions(indexes, withSubmerged, stressOf(2, 3, 6, 9)).rows).toEqual(none);
  });
});

// ---------------------------------------------------------------------------
// Stale-value wrappers
// ---------------------------------------------------------------------------

describe("stale-value wrappers", () => {
  const scenario = overlayOf({ flooded: [8] });

  it("stamps KPIs on the wrapper (not inside LiveKpis) with both revisions", () => {
    const stress = stressOf(2, 9);
    const stamped = computeLiveKpisWithRevisions(graph, scenario, undefined, stress);
    expect(stamped).toMatchObject({ scenarioRevision: 7, stressRevision: 2 });
    expect(stamped.kpis).toEqual(computeLiveKpis(graph, scenario, undefined, stress));
    expect(Object.isFrozen(stamped)).toBe(true);
    const value = kpiValue(stamped.kpis);
    expect("scenarioRevision" in value).toBe(false);
    expect("stressRevision" in value).toBe(false);

    expect(computeLiveKpisWithRevisions(graph, scenario).stressRevision).toBe(0);
    expect(computeLiveKpisWithRevisions(graph, { scenario, stress }).stressRevision).toBe(2);
  });

  it("keeps a retained wrapper's stamps fixed so it is identifiable as stale after a stress change", () => {
    const first = stressOf(2);
    const retainedKpis = computeLiveKpisWithRevisions(graph, scenario, undefined, first);
    const retainedRanking = rankGaugesWithRevisions(indexes, scenario, first);

    const next = controller.disable(first, 9).overlay;
    const currentKpis = computeLiveKpisWithRevisions(graph, scenario, undefined, next);
    const currentRanking = rankGaugesWithRevisions(indexes, scenario, next);

    // The retained wrappers still name the revisions they were computed for ...
    expect([retainedKpis.scenarioRevision, retainedKpis.stressRevision]).toEqual([7, 1]);
    expect([retainedRanking.scenarioRevision, retainedRanking.stressRevision]).toEqual([7, 1]);
    // ... which now differ from the current key, while a fresh wrapper carries it.
    expect(retainedKpis.stressRevision).not.toBe(next.revision);
    expect(retainedRanking.stressRevision).not.toBe(next.revision);
    expect([currentKpis.stressRevision, currentRanking.stressRevision]).toEqual([next.revision, next.revision]);
    // Ranking values are scenario-wide and equal across the two stamps.
    expect(currentRanking.rows).toEqual(retainedRanking.rows);
  });

  it("stamps routes and diagnosis with the stress revision only when stress is supplied", () => {
    const stress = stressOf(2);
    const query = { originId: 1, destinationId: 3, scenario };
    const engine = createRoutingEngine(indexes);
    expect(route(engine.computeRoute({ ...query, stress }, "baseline")).stressRevision).toBe(1);
    expect(diagnoseIsolation(graph, indexes, scenario, 1, 3, undefined, stress).stressRevision).toBe(1);
    expect("stressRevision" in route(createRoutingEngine(indexes).computeRoute(query, "baseline"))).toBe(false);
    expect("stressRevision" in diagnoseIsolation(graph, indexes, scenario, 1, 3)).toBe(false);
  });

  it("retains KPIs and ranking by reference and clears routes when the scenario revision moves (reducer)", () => {
    const fixture = createDeterministicFixture("stale-retained-values");
    const state = createFloodLineHarness({ fixture }).initialState;
    expect(state.analysisKey?.scenarioRevision).toBe(FIXTURE_READY_SCENARIO_REVISION);
    expect(state.scenario?.revision).toBe(FIXTURE_READY_SCENARIO_REVISION + 1);
    expect(isStale(state)).toBe(true);
    expect(state.kpis).not.toBeNull();
    expect(state.ranking).toBe(fixture.analysis?.ranking.rows);
    expect(state.baselineRoute).toBeNull();
    expect(state.floodSafeRoute).toBeNull();
    expect(state.diagnosis).toBeNull();
  });

  describe("stress-driven reducer retention", () => {
    const via = FLOODLINE_HARNESS_IDS.via;

    it("retains KPIs and ranking by reference with a stale marker, and withdraws routes, diagnosis, and chokepoints, when only the stress revision moves", async () => {
      const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
      await harness.runAnalysis();
      const before = harness.getState();
      expect(isStale(before)).toBe(false);
      expect(before.analysisKey).toMatchObject({ scenarioRevision: 1, stressRevision: 0 });

      const after = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: via });
      // Same scenario revision, so the scenario-wide stale marker comes from the stress revision alone.
      expect(after.scenario?.revision).toBe(before.scenario?.revision);
      expect(after.floodLine.stress.revision).toBe(1);
      expect(isStale(after)).toBe(true);
      expect(after.kpis).toBe(before.kpis);
      expect(after.ranking).toBe(before.ranking);
      expect(after.analysisKey).toBe(before.analysisKey);
      expect(after.baselineRoute).toBeNull();
      expect(after.floodSafeRoute).toBeNull();
      expect(after.diagnosis).toBeNull();
      expect(after.floodLine.candidates).toBeNull();
      expect(after.floodLine.impacts).toBeNull();

      // The retained values still name the stress revision they were computed for.
      expect(floodLineView(after).shownRevisions).toEqual({ scenarioRevision: 1, stressRevision: 0 });
      harness.dispose();
    });

    it("clears the stale marker and stamps the replacement values with the current stress revision once the result is accepted", async () => {
      const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
      await harness.runAnalysis();
      harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: via });
      await harness.runAnalysis();
      const settled = harness.getState();
      expect(isStale(settled)).toBe(false);
      expect(settled.analysisKey).toMatchObject({ scenarioRevision: 1, stressRevision: 1 });
      expect(settled.floodLine.candidates?.key.stressRevision).toBe(1);
      expect(settled.floodLine.impacts?.key.stressRevision).toBe(1);
      expect(settled.floodLine.candidates).not.toBeNull();
      expect(floodLineView(settled).shownRevisions).toEqual({ scenarioRevision: 1, stressRevision: 1 });
      harness.dispose();
    });

    it("restoring the closure moves the stress revision again and marks the closure-era values stale", async () => {
      const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
      await harness.runAnalysis();
      harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: via });
      await harness.runAnalysis();
      const restored = harness.dispatch({ type: "FLOODLINE_RESTORE_INTERSECTION", intersectionId: via });
      expect(restored.floodLine.stress.revision).toBe(2);
      expect(isStale(restored)).toBe(true);
      expect(restored.analysisKey?.stressRevision).toBe(1);
      expect(restored.baselineRoute).toBeNull();
      harness.dispose();
    });
  });
});
