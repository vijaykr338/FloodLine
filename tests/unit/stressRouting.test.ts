/**
 * Stress-aware routing and components (floodline-stress-testing, task 3.1).
 *
 * Covers the new optional `stress` / `blockedIntersectionId` seams of
 * `createRoutingEngine`, `shortestPath`, and `computeActiveComponents`. The
 * broader unit coverage (KPIs, ranking, diagnosis) belongs to task 3.3.
 *
 * Validates: Requirements 6.1-6.3, 7.1-7.4.
 */
import { describe, expect, it } from "vitest";

import { isNoRouteResult } from "../../src/analysis/analysisTypes";
import { computeActiveComponents, computeDirectedReachability } from "../../src/analysis/connectedComponents";
import { createRoutingEngine } from "../../src/analysis/routingEngine";
import { shortestPath } from "../../src/analysis/shortestPath";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { RoadStatus } from "../../src/data/graphTypes";
import type { CompositeActivity } from "../../src/scenario/classifyScenario";
import type { NodeState, ScenarioOverlay } from "../../src/scenario/scenarioTypes";
import { createInitialStressOverlay, createStressController } from "../../src/scenario/stressController";
import { buildGraphSnapshot, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";

/**
 * Diamond 1 -> 2 -> 4 (1 + 1) and 1 -> 3 -> 4 (2 + 2), a self-loop on 2 and a
 * parallel 1 -> 2 road. Ordinals: 0:1>2, 1:2>4, 2:1>3, 3:3>4, 4:2>2, 5:1>2.
 */
const graph = buildGraphSnapshot({
  intersections: [1, 2, 3, 4, 5].map((id) => makeIntersection(id)),
  gauges: [],
  roads: [
    makeRoad(0, 1, 2, 1),
    makeRoad(1, 2, 4, 1),
    makeRoad(2, 1, 3, 2),
    makeRoad(3, 3, 4, 2),
    makeRoad(4, 2, 2, 1),
    makeRoad(5, 1, 2, 3),
  ],
  floods: [],
});
const indexes = buildGraphIndexes(graph);

function overlayWith(roadStatus: Readonly<Record<number, RoadStatus>> = {}, flooded: readonly number[] = []): ScenarioOverlay {
  return Object.freeze({
    revision: 7,
    input: Object.freeze({ severity: 50, presetId: "custom", nodeIntensity: 1, roadIntensity: 1 }),
    nodeState: new Map<number, NodeState>(graph.intersections.map((n) => [n.id, flooded.includes(n.id) ? "flooded" : "active"])),
    roadState: new Map<number, RoadStatus>(graph.roads.map((r) => [r.ordinal, roadStatus[r.ordinal] ?? "dry"])),
    floodedIntersectionIds: Object.freeze([...flooded]),
    submergedRoadOrdinals: Object.freeze(
      Object.entries(roadStatus)
        .filter(([, status]) => status === "submerged")
        .map(([ordinal]) => Number(ordinal)),
    ),
  });
}

function stressOf(...ids: number[]) {
  const controller = createStressController(indexes);
  let overlay = createInitialStressOverlay();
  for (const id of ids) overlay = controller.disable(overlay, id).overlay;
  return overlay;
}

describe("stress-aware routing", () => {
  const scenario = overlayWith();
  const query = { originId: 1, destinationId: 4, scenario };

  it("keeps the no-stress result identical and unstamped", () => {
    const outcome = createRoutingEngine(indexes).computeRoute(query, "baseline");
    expect(isNoRouteResult(outcome)).toBe(false);
    expect(outcome).toMatchObject({ roadOrdinals: [0, 1], totalDistanceM: 2, scenarioRevision: 7 });
    expect("stressRevision" in outcome).toBe(false);
  });

  it("routes around a disabled intersection in both variants and stamps the stress revision", () => {
    const stress = stressOf(2);
    const engine = createRoutingEngine(indexes);
    for (const kind of ["baseline", "flood-safe"] as const) {
      const outcome = engine.computeRoute({ ...query, stress }, kind);
      expect(isNoRouteResult(outcome)).toBe(false);
      if (isNoRouteResult(outcome)) continue;
      expect(outcome.intersectionIds).toEqual([1, 3, 4]);
      expect(outcome.roadOrdinals).toEqual([2, 3]);
      expect(outcome.stressRevision).toBe(stress.revision);
      expect(outcome.scenarioRevision).toBe(7);
    }
  });

  it("rejects disabled endpoints with a stamped no-route, even when origin equals destination", () => {
    const stress = stressOf(1, 4);
    const engine = createRoutingEngine(indexes);
    for (const kind of ["baseline", "flood-safe"] as const) {
      const outcome = engine.computeRoute({ ...query, stress }, kind);
      expect(outcome).toMatchObject({ status: "no-route", code: "NO_ROUTE", reason: "no-route", stressRevision: 2 });
      const same = engine.computeRoute({ originId: 1, destinationId: 1, scenario, stress }, kind);
      expect(isNoRouteResult(same)).toBe(true);
    }
    // Not disabled: origin equals destination is the zero-road route.
    expect(engine.computeRoute({ originId: 3, destinationId: 3, scenario, stress }, "baseline")).toMatchObject({
      roadOrdinals: [],
      totalDistanceM: 0,
    });
  });

  it("keeps baseline permissive of submerged roads and flood-safe limited to dry/frontier", () => {
    const flooded = overlayWith({ 0: "submerged", 2: "frontier" });
    const engine = createRoutingEngine(indexes);
    const stress = stressOf(5);
    const baseline = engine.computeRoute({ ...query, scenario: flooded, stress }, "baseline");
    const floodSafe = engine.computeRoute({ ...query, scenario: flooded, stress }, "flood-safe");
    expect(baseline).toMatchObject({ roadOrdinals: [0, 1], statusCounts: { submerged: 1 } });
    // Road 0 is submerged: flood-safe may use parallel road 5 (3 m) or the frontier road 2 (still eligible).
    // Both paths total 4 m with two roads, so the smaller ordinal sequence [2, 3] wins.
    expect(floodSafe).toMatchObject({ roadOrdinals: [2, 3], totalDistanceM: 4, frontierRoadOrdinals: [2] });
    expect(floodSafe).toMatchObject({ statusCounts: { dry: 1, frontier: 1, submerged: 0 } });
  });

  it("blocks one intersection per query without caching or cloning, and composes with stress", () => {
    const stress = stressOf(5);
    const engine = createRoutingEngine(indexes);
    const normal = engine.computeRoute({ ...query, stress }, "flood-safe");
    expect(engine.cacheSize).toBe(1);

    const probe = engine.computeRoute({ ...query, stress, blockedIntersectionId: 2 }, "flood-safe");
    expect(probe).toMatchObject({ roadOrdinals: [2, 3], stressRevision: stress.revision });
    expect(engine.cacheSize).toBe(1);
    expect(engine.computeRoute({ ...query, stress }, "flood-safe")).toBe(normal);

    const noDetour = engine.computeRoute({ ...query, stress: stressOf(2), blockedIntersectionId: 3 }, "baseline");
    expect(noDetour).toMatchObject({ status: "no-route", reason: "no-route" });
    // A blocked endpoint is a no-route as well.
    expect(engine.computeRoute({ ...query, blockedIntersectionId: 4 }, "baseline")).toMatchObject({ status: "no-route" });
    // Without a stress overlay a blocked probe still works and carries no stress stamp.
    const bare = engine.computeRoute({ ...query, blockedIntersectionId: 2 }, "baseline");
    expect(bare).toMatchObject({ roadOrdinals: [2, 3] });
    expect("stressRevision" in bare).toBe(false);
  });

  it("keys the cache on the stress revision and drops it when either overlay object changes", () => {
    const engine = createRoutingEngine(indexes);
    const stress = stressOf(2);
    const first = engine.computeRoute({ ...query, stress }, "baseline");
    expect(engine.computeRoute({ ...query, stress }, "baseline")).toBe(first);
    expect(engine.cachedStressRevision).toBe(stress.revision);

    // A new stress object (even with the same revision) invalidates.
    const sameRevision = stressOf(2);
    const second = engine.computeRoute({ ...query, stress: sameRevision }, "baseline");
    expect(second).not.toBe(first);
    expect(engine.cacheSize).toBe(1);

    // Moving to a higher revision invalidates and changes the route.
    const higher = stressOf(2, 3);
    expect(engine.computeRoute({ ...query, stress: higher }, "baseline")).toMatchObject({ status: "no-route" });
    expect(engine.cachedStressRevision).toBe(higher.revision);

    // A new scenario object at the same revision still invalidates.
    const otherScenario = overlayWith();
    const third = engine.computeRoute({ ...query, scenario: otherScenario, stress: higher }, "baseline");
    expect(engine.cacheSize).toBe(1);
    expect(third).toMatchObject({ status: "no-route" });

    // Dropping stress entirely clears the stress stamp.
    engine.computeRoute(query, "baseline");
    expect(engine.cachedStressRevision).toBeNull();
  });

  it("does not mutate the stress overlay, scenario overlay, or graph indexes", () => {
    const stress = stressOf(2);
    const ids = [...stress.disabledIntersectionIds];
    const states = [...scenario.roadState.entries()];
    const outgoing = [...indexes.roadsByFrom.entries()].map(([id, roads]) => [id, roads.length]);
    const engine = createRoutingEngine(indexes);
    engine.computeRoutes({ ...query, stress });
    engine.computeRoute({ ...query, stress, blockedIntersectionId: 3 }, "baseline");
    expect([...stress.disabledIntersectionIds]).toEqual(ids);
    expect([...scenario.roadState.entries()]).toEqual(states);
    expect([...indexes.roadsByFrom.entries()].map(([id, roads]) => [id, roads.length])).toEqual(outgoing);
  });

  it("shortestPath honors stress and blocked ids directly and ignores unknown disabled ids", () => {
    const stress = stressOf(2);
    expect(shortestPath(indexes, 1, 4, { stress })).toMatchObject({ found: true, roadOrdinals: [2, 3] });
    expect(shortestPath(indexes, 1, 4, { stress, blockedIntersectionId: 3 })).toMatchObject({ found: false, reason: "no-route" });
    expect(shortestPath(indexes, 2, 2, { stress })).toMatchObject({ found: false, reason: "no-route" });
    expect(shortestPath(indexes, 1, 4, { blockedIntersectionId: 99 })).toMatchObject({ found: true, roadOrdinals: [0, 1] });
  });
});

describe("stress-aware components and reachability", () => {
  it("removes disabled intersections from components and keeps flooded-and-disabled counted once", () => {
    const scenario = overlayWith({}, [3]);
    const stress = stressOf(2, 3);
    const components = computeActiveComponents(graph, scenario, stress);
    expect([...components.componentIdByIntersection.keys()].sort()).toEqual([1, 4, 5]);
    // 1 and 4 are only linked through disabled 2 and flooded/disabled 3.
    expect(components.componentCount).toBe(3);
    expect(components.activeIntersectionCount).toBe(3);
    expect(components.floodedIntersectionCount).toBe(2);
    // An empty stress overlay equals the flood-only result.
    expect(computeActiveComponents(graph, scenario, createInitialStressOverlay())).toEqual(
      computeActiveComponents(graph, scenario),
    );
  });

  it("directed reachability over a composite activity excludes disabled nodes and incident roads", () => {
    const scenario = overlayWith();
    const activity: CompositeActivity = { scenario, stress: stressOf(2) };
    expect([...computeDirectedReachability(indexes, activity, 1, "forward")].sort()).toEqual([1, 3, 4]);
    expect([...computeDirectedReachability(indexes, scenario, 1, "forward")].sort()).toEqual([1, 2, 3, 4]);
    expect(computeDirectedReachability(indexes, activity, 2, "forward").size).toBe(0);
  });
});
