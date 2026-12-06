import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { GraphSnapshot, RoadStatus } from "../../src/data/graphTypes";
import {
  buildGraphSnapshot,
  coordinateMutationArbitrary,
  graphSnapshotArbitrary,
  makeFloodLink,
  makeGauge,
  makeIntersection,
  makeRoad,
  roadStatusArbitrary,
} from "../../src/testFixtures/graphGenerators";
import {
  PROPERTY_RUNS,
  activeNetworkRoads,
  allRoads,
  approxEqual,
  assertValidSnapshotFixture,
  bruteForceShortestPath,
  componentPartition,
  deepEqualStructural,
  firstRankingViolation,
  isRankingOrdered,
  notSubmergedRoads,
  propertyComment,
  propertyConfig,
  referenceActiveReachable,
  referenceFragmentationIndex,
  referenceRankGauges,
  referenceReachable,
  referenceShortestPath,
  referenceWeakComponents,
  validateOverlayCoverage,
  validateSnapshotFixture,
  verifyPathCost,
} from "../property/propertyTestHelpers";
import type { OverlayNodeState, ScenarioOverlayLike } from "../property/propertyTestHelpers";

/**
 * 1 -> 2 -> 4 (1 + 1), 1 -> 3 -> 4 (1 + 1) ties, 1 -> 4 direct 5 (submerged),
 * 4 -> 5 (2), and an isolated node 6.
 */
function sampleGraph(): GraphSnapshot {
  return buildGraphSnapshot({
    intersections: [1, 2, 3, 4, 5, 6].map((id) => makeIntersection(id, { component_id: id === 6 ? 1 : 0 })),
    roads: [
      makeRoad(0, 1, 2, 1),
      makeRoad(1, 2, 4, 1),
      makeRoad(2, 1, 3, 1),
      makeRoad(3, 3, 4, 1),
      makeRoad(4, 1, 4, 5, "submerged"),
      makeRoad(5, 4, 5, 2, "frontier"),
    ],
    gauges: [makeGauge(10)],
    floods: [makeFloodLink(10, 4)],
  });
}

function overlayOf(
  graph: GraphSnapshot,
  flooded: readonly number[],
  roadStatuses: Record<number, RoadStatus> = {},
): ScenarioOverlayLike {
  return {
    nodeState: new Map<number, OverlayNodeState>(
      graph.intersections.map((n) => [n.id, flooded.includes(n.id) ? "flooded" : "active"]),
    ),
    roadState: new Map<number, RoadStatus>(graph.roads.map((r) => [r.ordinal, roadStatuses[r.ordinal] ?? r.status])),
  };
}

describe("property configuration", () => {
  it("never allows fewer than 100 runs", () => {
    expect(PROPERTY_RUNS).toBeGreaterThanOrEqual(100);
    expect(propertyConfig(1).numRuns).toBe(PROPERTY_RUNS);
    expect(propertyConfig("supporting check", { numRuns: 5 }).numRuns).toBe(PROPERTY_RUNS);
    expect(propertyConfig(2, { numRuns: 250 }).numRuns).toBe(250);
    expect(propertyConfig(2, { numRuns: Number.NaN }).numRuns).toBe(PROPERTY_RUNS);
    expect(propertyConfig(3, { seed: 42 }).seed).toBe(42);
    expect(() => propertyConfig("  ")).toThrow();
  });

  it("formats the required feature comment", () => {
    expect(propertyComment(4)).toBe(
      "// Feature: flood-resilience-routing, Property 4: Flood-safe route and metric conservation",
    );
    expect(propertyComment(13)).toBe(
      "// Feature: flood-resilience-routing, Property 13: Isolation diagnosis reference behavior",
    );
  });
});

describe("equality helpers", () => {
  it("compares Maps, Sets, arrays, and objects structurally", () => {
    expect(deepEqualStructural(new Map([[1, { a: [1, 2] }]]), new Map([[1, { a: [1, 2] }]]))).toBe(true);
    expect(deepEqualStructural(new Map([[1, 1], [2, 2]]), new Map([[2, 2], [1, 1]]))).toBe(true);
    expect(deepEqualStructural(new Map([[1, 1]]), new Map([[1, 2]]))).toBe(false);
    expect(deepEqualStructural(new Set([1, 2, 3]), new Set([3, 2, 1]))).toBe(true);
    expect(deepEqualStructural(new Set([{ a: 1 }]), new Set([{ a: 1 }]))).toBe(true);
    expect(deepEqualStructural(new Set([1]), new Set([2]))).toBe(false);
    expect(deepEqualStructural([1, 2], [2, 1])).toBe(false);
    expect(deepEqualStructural([1], new Set([1]))).toBe(false);
    expect(deepEqualStructural({ a: 1, b: undefined }, { a: 1 })).toBe(false);
    expect(deepEqualStructural(Number.NaN, Number.NaN)).toBe(true);
    expect(deepEqualStructural(0, -0)).toBe(true);
    expect(deepEqualStructural(null, undefined)).toBe(false);
  });

  it("terminates on cyclic structures", () => {
    const a: { self?: unknown } = {};
    a.self = a;
    const b: { self?: unknown } = {};
    b.self = b;
    expect(deepEqualStructural(a, b)).toBe(true);
  });

  it("applies absolute tolerance near zero and relative tolerance for large values", () => {
    expect(approxEqual(0.1 + 0.2, 0.3)).toBe(true);
    expect(approxEqual(1e9, 1e9 + 0.5)).toBe(true);
    expect(approxEqual(1, 1.001)).toBe(false);
    expect(approxEqual(1, 1.001, 1e-2)).toBe(true);
    expect(approxEqual(Number.NaN, Number.NaN)).toBe(true);
    expect(approxEqual(Number.POSITIVE_INFINITY, 1e308)).toBe(false);
  });
});

describe("reference shortest path", () => {
  const graph = sampleGraph();

  it("finds minimum distances with and without submerged roads", () => {
    expect(referenceShortestPath(graph, allRoads, 1, 4)).toBe(2);
    expect(referenceShortestPath(graph, allRoads, 1, 5)).toBe(4);
    expect(referenceShortestPath(graph, allRoads, 1, 1)).toBe(0);
    expect(referenceShortestPath(graph, allRoads, 4, 1)).toBeNull();
    expect(referenceShortestPath(graph, allRoads, 1, 6)).toBeNull();
    expect(referenceShortestPath(graph, allRoads, 1, 999)).toBeNull();
    const cut = overlayOf(graph, [], { 1: "submerged", 3: "submerged" });
    // Roads 1 (2->4), 3 (3->4), and the direct road 4 are all submerged.
    expect(referenceShortestPath(graph, notSubmergedRoads(cut), 1, 4)).toBeNull();
  });

  it("uses a longer detour when the short road is not allowed", () => {
    const detour = buildGraphSnapshot({
      intersections: [1, 2, 3].map((id) => makeIntersection(id)),
      roads: [makeRoad(0, 1, 3, 1, "submerged"), makeRoad(1, 1, 2, 4), makeRoad(2, 2, 3, 4)],
      gauges: [],
      floods: [],
    });
    const overlay = overlayOf(detour, []);
    expect(referenceShortestPath(detour, allRoads, 1, 3)).toBe(1);
    expect(referenceShortestPath(detour, notSubmergedRoads(overlay), 1, 3)).toBe(8);
  });

  it("agrees with brute force on generated small graphs", () => {
    fc.assert(
      fc.property(
        graphSnapshotArbitrary({ maxIntersections: 6, maxRoads: 12 }),
        fc.nat(5),
        fc.nat(5),
        (g, a, b) => {
          const origin = g.intersections[a % g.intersections.length]?.id as number;
          const destination = g.intersections[b % g.intersections.length]?.id as number;
          const filters = [allRoads, (road: { status: RoadStatus }) => road.status !== "submerged"];
          for (const filter of filters) {
            const fast = referenceShortestPath(g, filter, origin, destination);
            const slow = bruteForceShortestPath(g, filter, origin, destination);
            expect(fast === null).toBe(slow === null);
            if (fast !== null && slow !== null) expect(approxEqual(fast, slow)).toBe(true);
          }
        },
      ),
      propertyConfig("reference shortest path vs brute force"),
    );
  });

  it("verifies path structure, filter, and cost", () => {
    const good = { roadOrdinals: [0, 1], intersectionIds: [1, 2, 4] };
    expect(verifyPathCost(graph, good, { expectedCost: 2 })).toEqual({ ok: true, cost: 2, problems: [] });
    expect(verifyPathCost(graph, { roadOrdinals: [], intersectionIds: [1] }, { expectedCost: 0 }).ok).toBe(true);
    expect(verifyPathCost(graph, good, { expectedCost: 3 }).ok).toBe(false);
    expect(verifyPathCost(graph, { roadOrdinals: [0, 3], intersectionIds: [1, 2, 4] }).ok).toBe(false);
    expect(verifyPathCost(graph, { roadOrdinals: [0], intersectionIds: [1] }).ok).toBe(false);
    expect(verifyPathCost(graph, { roadOrdinals: [99], intersectionIds: [1, 2] }).ok).toBe(false);
    const direct = { roadOrdinals: [4], intersectionIds: [1, 4] };
    expect(verifyPathCost(graph, direct).ok).toBe(true);
    expect(verifyPathCost(graph, direct, { roadFilter: notSubmergedRoads(overlayOf(graph, [])) }).ok).toBe(false);
  });
});

describe("reference reachability and components", () => {
  const graph = sampleGraph();

  it("follows road direction for forward and reverse reachability", () => {
    expect([...referenceReachable(graph, allRoads, 1)].sort()).toEqual([1, 2, 3, 4, 5]);
    expect([...referenceReachable(graph, allRoads, 4, "reverse")].sort()).toEqual([1, 2, 3, 4]);
    expect([...referenceReachable(graph, allRoads, 6)]).toEqual([6]);
    expect(referenceReachable(graph, allRoads, 999).size).toBe(0);
  });

  it("restricts reachability to the active network", () => {
    const overlay = overlayOf(graph, [2], { 4: "submerged" });
    expect([...referenceActiveReachable(graph, overlay, 1)].sort()).toEqual([1, 3, 4, 5]);
    expect(referenceActiveReachable(graph, overlay, 2).size).toBe(0);
    expect(activeNetworkRoads(overlay)(graph.roads[0] as never)).toBe(false);
  });

  it("computes weak components with flooded nodes excluded", () => {
    const clear = referenceWeakComponents(graph, overlayOf(graph, [], { 4: "dry" }));
    expect(clear.sizes).toEqual([5, 1]);
    expect(clear.membersByComponentId.get("1")).toEqual([1, 2, 3, 4, 5]);
    expect(clear.membersByComponentId.get("6")).toEqual([6]);

    // Flooding node 4 splits 5 off and leaves 1-2, 1-3 together.
    const split = referenceWeakComponents(graph, overlayOf(graph, [4]));
    expect(split.sizes).toEqual([3, 1, 1]);
    expect(split.floodedIntersectionCount).toBe(1);
    expect(split.activeIntersectionCount).toBe(5);
    expect(componentPartition(split.componentIdByIntersection)).toEqual([[1, 2, 3], [5], [6]]);
  });

  it("computes the fragmentation index with its zero and bounds cases", () => {
    expect(referenceFragmentationIndex(0, 0)).toBe(0);
    expect(referenceFragmentationIndex(5, 6)).toBeCloseTo(1 / 6, 12);
    expect(referenceFragmentationIndex(3, 3)).toBe(0);
  });

  it("conserves counts on generated overlays", () => {
    fc.assert(
      fc.property(
        graphSnapshotArbitrary(),
        fc.array(fc.boolean(), { minLength: 25, maxLength: 25 }),
        fc.array(roadStatusArbitrary, { minLength: 80, maxLength: 80 }),
        (g, floodedFlags, statuses) => {
          const flooded = g.intersections.filter((_, i) => floodedFlags[i]).map((n) => n.id);
          const overlay = overlayOf(
            g,
            flooded,
            Object.fromEntries(g.roads.map((r, i) => [r.ordinal, statuses[i] as RoadStatus])),
          );
          expect(validateOverlayCoverage(g, overlay)).toEqual([]);
          const result = referenceWeakComponents(g, overlay);
          expect(result.sizes.reduce((sum, size) => sum + size, 0)).toBe(result.activeIntersectionCount);
          expect(result.activeIntersectionCount + flooded.length).toBe(g.intersections.length);
          const index = referenceFragmentationIndex(result.largestComponentSize, result.activeIntersectionCount);
          expect(index).toBeGreaterThanOrEqual(0);
          expect(index).toBeLessThanOrEqual(1);
        },
      ),
      propertyConfig("reference components conservation"),
    );
  });

  it("reports overlay entries that are missing or unknown", () => {
    const overlay: ScenarioOverlayLike = {
      nodeState: new Map<number, OverlayNodeState>([[1, "active"], [77, "flooded"]]),
      roadState: new Map<number, RoadStatus>([[0, "dry"], [42, "dry"]]),
    };
    const issues = validateOverlayCoverage(graph, overlay);
    expect(issues).toContain("nodeState missing intersection 2");
    expect(issues).toContain("nodeState has unknown intersection 77");
    expect(issues).toContain("roadState missing road ordinal 5");
    expect(issues).toContain("roadState has unknown road ordinal 42");
  });
});

describe("ranking order helpers", () => {
  const row = (
    hwm_id: number,
    floodedRoadLengthM: number,
    floodedRoadCount: number,
    linkedIntersectionHwmCount: number,
  ) => ({ hwm_id, floodedRoadLengthM, floodedRoadCount, linkedIntersectionHwmCount });

  it("accepts correctly ordered rows and orders each key in turn", () => {
    const ordered = [row(9, 10, 1, 1), row(8, 5, 3, 3), row(7, 5, 2, 4), row(3, 5, 2, 2), row(4, 5, 2, 2)];
    expect(isRankingOrdered(ordered)).toBe(true);
    expect(isRankingOrdered([])).toBe(true);
    expect(isRankingOrdered([ordered[1] as never, ordered[0] as never])).toBe(false);
    expect(isRankingOrdered([row(7, 5, 2, 2), row(7, 5, 2, 2)])).toBe(false);
    expect(firstRankingViolation([row(4, 5, 2, 2), row(3, 5, 2, 2)])).toContain("ranks before");
  });

  it("checks rank values when present and sorts references deterministically", () => {
    expect(isRankingOrdered([{ ...row(1, 2, 1, 1), rank: 1 }, { ...row(2, 1, 1, 1), rank: 2 }])).toBe(true);
    expect(isRankingOrdered([{ ...row(1, 2, 1, 1), rank: 1 }, { ...row(2, 1, 1, 1), rank: 3 }])).toBe(false);
    const shuffled = [row(3, 0, 0, 0), row(1, 7, 0, 0), row(2, 0, 0, 0)];
    expect(referenceRankGauges(shuffled).map((r) => r.hwm_id)).toEqual([1, 2, 3]);
    expect(isRankingOrdered(referenceRankGauges(shuffled))).toBe(true);
  });
});

describe("fixture validation", () => {
  it("accepts generated snapshots", () => {
    fc.assert(
      fc.property(graphSnapshotArbitrary(), (g) => {
        expect(validateSnapshotFixture(g)).toEqual([]);
        expect(() => assertValidSnapshotFixture(g)).not.toThrow();
      }),
      propertyConfig("generated snapshots validate"),
    );
  });

  it("flags invalid coordinates unless explicitly allowed", () => {
    fc.assert(
      fc.property(coordinateMutationArbitrary(), ({ snapshot, invalidIntersectionIds }) => {
        expect(validateSnapshotFixture(snapshot, { allowInvalidCoordinates: true })).toEqual([]);
        expect(validateSnapshotFixture(snapshot).length > 0).toBe(invalidIntersectionIds.length > 0);
      }),
      propertyConfig("coordinate mutation validation"),
    );
  });

  it("reports broken records", () => {
    const base = sampleGraph();
    const broken: GraphSnapshot = {
      ...base,
      intersections: [...base.intersections, makeIntersection(1)],
      roads: [...base.roads, makeRoad(0, 1, 777, -3)],
      gauges: [...base.gauges, makeGauge(11)],
      floods: [...base.floods, makeFloodLink(10, 888)],
    };
    const text = validateSnapshotFixture(broken).join("\n");
    expect(text).toContain("duplicate intersection id 1");
    expect(text).toContain("duplicate road ordinal 0");
    expect(text).toContain("unknown endpoint");
    expect(text).toContain("not finite and non-negative");
    expect(text).toContain("gauge 11 has 0 FLOODS links");
    expect(text).toContain("gauge 10 has 2 FLOODS links");
    expect(text).toContain("unknown intersection 888");
    expect(text).toContain("inventory");
    expect(() => assertValidSnapshotFixture(broken)).toThrow(/Invalid graph fixture/);
  });
});
