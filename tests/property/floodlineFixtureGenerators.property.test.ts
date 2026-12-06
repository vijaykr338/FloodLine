/**
 * Sanity checks for the FloodLine stress-testing fixture generators and the
 * brute-force articulation reference (floodline-stress-testing, task 1.2).
 * These are supporting checks of the generators themselves, not numbered
 * correctness properties; each runs at least 100 seeded cases.
 *
 * **Validates: Requirements 14.1, 14.2, 14.3, 14.4, 18.3, 18.4**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { GraphSnapshot, IntersectionId } from "../../src/data/graphTypes";
import {
  absentIntersectionId,
  disconnectedComponentsArbitrary,
  equalCostRouteArbitrary,
  FLOODLINE_FIXTURE_LIMITS,
  haveSameRoadIdentity,
  invalidIntersectionIdArbitrary,
  isSafeIntersectionId,
  makeIntersection,
  makeRoad,
  multigraphSnapshotArbitrary,
  permutedSnapshotArbitrary,
  permuteSnapshotRecords,
  seededPermutation,
  buildGraphSnapshot,
} from "../../src/testFixtures/graphGenerators";
import {
  describeEndpointKind,
  requestFreshnessKey,
  stressFixtureCaseArbitrary,
  stressOperationArbitrary,
  supersededRequestCaseArbitrary,
} from "../../src/testFixtures/scenarioGenerators";
import {
  allRoads,
  bruteForceShortestPath,
  componentPartition,
  deepEqualStructural,
  FLOODLINE_BASE_SEED,
  floodlinePropertyComment,
  floodlinePropertyConfig,
  PROPERTY_RUNS,
  referenceArticulationAnalysis,
  referenceShortestPath,
  referenceWeakComponents,
  validateSnapshotFixture,
} from "./propertyTestHelpers";
import type { ScenarioOverlayLike } from "./propertyTestHelpers";

const noOverlay: ScenarioOverlayLike = { nodeState: new Map(), roadState: new Map() };

function pathGraph(ids: readonly number[], extraRoads: [number, number][] = []): GraphSnapshot {
  const roads = [
    ...ids.slice(1).map((id, index) => [ids[index] as number, id] as [number, number]),
    ...extraRoads,
  ].map(([from, to], ordinal) => makeRoad(ordinal, from, to, 1));
  return buildGraphSnapshot({
    intersections: ids.map((id) => makeIntersection(id)),
    gauges: [],
    roads,
    floods: [],
  });
}

describe("floodlinePropertyConfig", () => {
  it("never runs fewer than 100 cases and is reproducible", () => {
    expect(floodlinePropertyConfig(6, { numRuns: 5 }).numRuns).toBeGreaterThanOrEqual(PROPERTY_RUNS);
    expect(floodlinePropertyConfig(6).numRuns).toBe(PROPERTY_RUNS);
    expect(floodlinePropertyConfig(6).seed).toBe(floodlinePropertyConfig(6).seed);
    expect(floodlinePropertyConfig(6).seed).not.toBe(floodlinePropertyConfig(7).seed);
    expect(floodlinePropertyConfig(6, { seed: 42 }).seed).toBe(42);
    expect(typeof FLOODLINE_BASE_SEED).toBe("number");
    expect(() => floodlinePropertyConfig("  ")).toThrow();
    expect(floodlinePropertyComment(6)).toBe(
      "// Feature: floodline-stress-testing, Property 6: Tarjan discovery is deterministic and reference-equivalent",
    );
  });
});

describe("referenceArticulationAnalysis", () => {
  it("finds the middle of a path, ignoring self-loops and parallel roads", () => {
    const graph = pathGraph([10, 20, 30, 40], [
      [20, 20],
      [20, 30],
    ]);
    const result = referenceArticulationAnalysis(graph);
    expect(result.rootId).toBe(10);
    expect(result.lccSize).toBe(4);
    // Removing 20 detaches {30, 40}; removing 30 detaches {40}; the root has one child.
    expect(result.candidates.map((c) => [c.intersectionId, c.detachedCount])).toEqual([
      [20, 2],
      [30, 1],
    ]);
    expect(result.candidates[0]?.detachedPercentage).toBeCloseTo((2 / 3) * 100);
    expect(result.candidates[0]?.rankKey).toEqual([-2, 20]);
    expect(result.emptyReason).toBeNull();
  });

  it("treats a root with two or more children as a candidate that detaches everything else", () => {
    const star = pathGraph([1, 2, 3]);
    const hub = buildGraphSnapshot({
      intersections: [1, 2, 3].map((id) => makeIntersection(id)),
      gauges: [],
      roads: [makeRoad(0, 1, 2, 1), makeRoad(1, 1, 3, 1)],
      floods: [],
    });
    expect(referenceArticulationAnalysis(star).candidates.map((c) => c.intersectionId)).toEqual([2]);
    const result = referenceArticulationAnalysis(hub);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({ intersectionId: 1, detachedCount: 2, detachedPercentage: 100 });
  });

  it("reports explicit empty reasons", () => {
    expect(referenceArticulationAnalysis(pathGraph([5, 6, 7], [[7, 5]])).emptyReason).toBe("no-articulation-candidate");
    expect(referenceArticulationAnalysis(pathGraph([5])).emptyReason).toBe("no-articulation-candidate");
    const none = referenceArticulationAnalysis(pathGraph([5, 6]), { isNodeActive: () => false });
    expect(none).toMatchObject({ emptyReason: "no-active-lcc", lccSize: 0, rootId: null });
  });

  it("breaks LCC size ties by the smallest member id and is bounded", () => {
    const twoPairs = buildGraphSnapshot({
      intersections: [9, 8, 2, 1].map((id) => makeIntersection(id)),
      gauges: [],
      roads: [makeRoad(0, 9, 8, 1), makeRoad(1, 2, 1, 1)],
      floods: [],
    });
    expect(referenceArticulationAnalysis(twoPairs).lccMembers).toEqual([1, 2]);
    const big = pathGraph(Array.from({ length: 65 }, (_, index) => index + 1));
    expect(() => referenceArticulationAnalysis(big)).toThrow(RangeError);
  });

  it("agrees with removal-increases-components on generated multigraphs and under record permutation", () => {
    fc.assert(
      fc.property(permutedSnapshotArbitrary(), ({ original, permuted, reversed }) => {
        const reference = referenceArticulationAnalysis(original);
        expect(deepEqualStructural(referenceArticulationAnalysis(permuted), reference)).toBe(true);
        expect(deepEqualStructural(referenceArticulationAnalysis(reversed), reference)).toBe(true);

        // Independent check: v is an articulation point exactly when removing it splits the rest of the LCC.
        const lcc = new Set(reference.lccMembers);
        const expectedIds: IntersectionId[] = [];
        for (const id of reference.lccMembers) {
          const nodeState = new Map<IntersectionId, "active" | "flooded">(
            original.intersections.map((node) => [node.id, lcc.has(node.id) && node.id !== id ? "active" : "flooded"]),
          );
          if (referenceWeakComponents(original, { nodeState, roadState: new Map() }).sizes.length >= 2) {
            expectedIds.push(id);
          }
        }
        expect(reference.candidates.map((c) => c.intersectionId).sort((a, b) => a - b)).toEqual(expectedIds);
      }),
      floodlinePropertyConfig("fixtures: articulation reference"),
    );
  });
});

describe("multigraphSnapshotArbitrary", () => {
  it("is bounded, valid, uses stable ordinals and safe ids, and draws self-loops and parallel roads", () => {
    let selfLoops = 0;
    let parallels = 0;
    fc.assert(
      fc.property(multigraphSnapshotArbitrary(), (graph) => {
        expect(validateSnapshotFixture(graph)).toEqual([]);
        expect(graph.intersections.length).toBeLessThanOrEqual(FLOODLINE_FIXTURE_LIMITS.maxIntersections);
        expect(graph.roads.length).toBeLessThanOrEqual(FLOODLINE_FIXTURE_LIMITS.maxRoads);
        expect(graph.roads.map((road) => road.ordinal)).toEqual(graph.roads.map((_, index) => index));
        expect(graph.intersections.every((node) => isSafeIntersectionId(node.id))).toBe(true);
        const seen = new Set<string>();
        for (const road of graph.roads) {
          if (road.fromId === road.toId) selfLoops += 1;
          const key = `${road.fromId}>${road.toId}`;
          if (seen.has(key)) parallels += 1;
          seen.add(key);
        }
      }),
      floodlinePropertyConfig("fixtures: multigraph"),
    );
    expect(selfLoops).toBeGreaterThan(0);
    expect(parallels).toBeGreaterThan(0);
  });

  it("omits self-loops when asked", () => {
    fc.assert(
      fc.property(multigraphSnapshotArbitrary({ allowSelfLoops: false }), (graph) => {
        expect(graph.roads.some((road) => road.fromId === road.toId)).toBe(false);
      }),
      floodlinePropertyConfig("fixtures: no self-loops"),
    );
  });
});

describe("disconnectedComponentsArbitrary", () => {
  it("produces at least two weak components matching the declared partition", () => {
    let withIsolated = 0;
    fc.assert(
      fc.property(disconnectedComponentsArbitrary(), (fixture) => {
        expect(validateSnapshotFixture(fixture.snapshot)).toEqual([]);
        expect(fixture.components.length).toBeGreaterThanOrEqual(2);
        const reference = referenceWeakComponents(fixture.snapshot, noOverlay);
        expect(componentPartition(reference.componentIdByIntersection)).toEqual(fixture.components);
        if (fixture.isolatedIds.length > 0) withIsolated += 1;
      }),
      floodlinePropertyConfig("fixtures: disconnected components"),
    );
    expect(withIsolated).toBeGreaterThan(0);
  });
});

describe("equalCostRouteArbitrary", () => {
  it("has several routes of identical shortest length and a strictly longer decoy", () => {
    fc.assert(
      fc.property(equalCostRouteArbitrary(), (fixture) => {
        expect(validateSnapshotFixture(fixture.snapshot)).toEqual([]);
        const { snapshot, originId, destinationId, distanceM } = fixture;
        expect(referenceShortestPath(snapshot, allRoads, originId, destinationId)).toBe(distanceM);
        expect(bruteForceShortestPath(snapshot, allRoads, originId, destinationId)).toBe(distanceM);
        expect(fixture.branches.length).toBeGreaterThanOrEqual(2);
        const lengths = fixture.branches.map((ordinals) =>
          ordinals.reduce((sum, ordinal) => sum + (snapshot.roads[ordinal]?.length_m ?? Number.NaN), 0),
        );
        expect(new Set(lengths)).toEqual(new Set([distanceM]));
        if (fixture.decoyOrdinal !== null) {
          expect(snapshot.roads[fixture.decoyOrdinal]?.length_m).toBe(distanceM + 1);
        }
        for (const ordinal of fixture.duplicateOrdinals) expect(ordinal).toBeGreaterThan(0);
      }),
      floodlinePropertyConfig("fixtures: equal-cost routes"),
    );
  });
});

describe("deterministic permutations", () => {
  it("are reproducible permutations that keep road identity and the inventory", () => {
    expect(seededPermutation(8, 7)).toEqual(seededPermutation(8, 7));
    expect([...seededPermutation(8, 7)].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    fc.assert(
      fc.property(permutedSnapshotArbitrary(), ({ original, permuted, reversed, seed }) => {
        expect(haveSameRoadIdentity(original, permuted)).toBe(true);
        expect(haveSameRoadIdentity(original, reversed)).toBe(true);
        expect(deepEqualStructural(permuted.inventory, original.inventory)).toBe(true);
        expect(deepEqualStructural(permuteSnapshotRecords(original, seed), permuted)).toBe(true);
      }),
      floodlinePropertyConfig("fixtures: permutations"),
    );
  });
});

describe("stress fixture cases", () => {
  it("overlap flooded and disabled sets, retain invalid coordinates, and classify endpoints", () => {
    let overlap = 0;
    let invalid = 0;
    const kinds = new Set<string>();
    fc.assert(
      fc.property(stressFixtureCaseArbitrary(), (fixture) => {
        expect(validateSnapshotFixture(fixture.graph, { allowInvalidCoordinates: true })).toEqual([]);
        const ids = new Set(fixture.graph.intersections.map((node) => node.id));
        expect([...fixture.disabledIds]).toEqual([...new Set(fixture.disabledIds)].sort((a, b) => a - b));
        expect(fixture.disabledIds.every((id) => ids.has(id))).toBe(true);
        expect(fixture.floodedAndDisabledIds.length + fixture.disabledOnlyIds.length).toBe(fixture.disabledIds.length);
        expect(fixture.floodedAndDisabledIds.length + fixture.floodedOnlyIds.length).toBe(
          fixture.overlay.floodedIntersectionIds.length,
        );
        expect(fixture.endpointKind).toBe(
          describeEndpointKind(fixture.graph, fixture.overlay, fixture.disabledIds, fixture.originId, fixture.destinationId),
        );
        if (fixture.endpointKind === "unknown") {
          expect(ids.has(fixture.originId) && ids.has(fixture.destinationId)).toBe(false);
        }
        if (fixture.floodedAndDisabledIds.length > 0) overlap += 1;
        if (fixture.invalidCoordinateIds.length > 0) invalid += 1;
        kinds.add(fixture.endpointKind);
      }),
      floodlinePropertyConfig("fixtures: stress cases"),
    );
    expect(overlap).toBeGreaterThan(0);
    expect(invalid).toBeGreaterThan(0);
    expect(kinds.has("same")).toBe(true);
    expect(kinds.has("disabled")).toBe(true);
  });

  it("generates known, unknown, and invalid stress ids", () => {
    const ids = [100, 200, 300];
    const seen = new Set<string>();
    fc.assert(
      fc.property(stressOperationArbitrary(ids), (operation) => {
        seen.add(operation.idKind);
        if (operation.idKind === "known") expect(ids).toContain(operation.id);
        if (operation.idKind === "unknown") {
          expect(isSafeIntersectionId(operation.id)).toBe(true);
          expect(ids).not.toContain(operation.id);
        }
        if (operation.idKind === "invalid") expect(isSafeIntersectionId(operation.id)).toBe(false);
      }),
      floodlinePropertyConfig("fixtures: stress operations"),
    );
    expect(seen).toEqual(new Set(["known", "unknown", "invalid"]));
    expect(absentIntersectionId(ids)).toBe(301);
  });

  it("rejects every invalid id shape", () => {
    fc.assert(
      fc.property(invalidIntersectionIdArbitrary, (value) => {
        expect(isSafeIntersectionId(value)).toBe(false);
      }),
      floodlinePropertyConfig("fixtures: invalid ids"),
    );
  });
});

describe("supersededRequestCaseArbitrary", () => {
  it("pairs an older request with a newer one that differs in exactly the declared field", () => {
    const orders = new Set<string>();
    fc.assert(
      fc.property(supersededRequestCaseArbitrary(), ({ graph, older, newer, difference, completionOrder }) => {
        orders.add(completionOrder);
        const ids = new Set(graph.intersections.map((node) => node.id));
        expect(ids.has(older.originId) && ids.has(older.destinationId)).toBe(true);
        expect(ids.has(newer.originId) && ids.has(newer.destinationId)).toBe(true);
        expect(newer.token).toBeGreaterThan(older.token);
        const sameKey = requestFreshnessKey(older) === requestFreshnessKey(newer);
        expect(sameKey).toBe(difference === "token-only");
        if (difference === "origin") expect(newer.originId).not.toBe(older.originId);
        if (difference === "destination") expect(newer.destinationId).not.toBe(older.destinationId);
        if (difference === "scenarioRevision") expect(newer.scenarioRevision).toBeGreaterThan(older.scenarioRevision);
        if (difference === "stressRevision") expect(newer.stressRevision).toBeGreaterThan(older.stressRevision);
      }),
      floodlinePropertyConfig("fixtures: superseded requests"),
    );
    expect(orders).toEqual(new Set(["older-first", "newer-first"]));
  });
});
