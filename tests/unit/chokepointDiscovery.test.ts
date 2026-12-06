/**
 * LCC chokepoint discovery (floodline-stress-testing, tasks 4.1 / 4.3).
 *
 * Covers LCC selection and tie-breaking, the iterative Tarjan traversal on
 * deep graphs, self-loop and parallel-edge handling, empty results, candidate
 * ordering and stamping, input immutability, and agreement with the bounded
 * brute-force reference. Route-aware probing lives in `routeImpact.test.ts`.
 *
 * Validates: Requirements 8.2, 8.4-8.5, 14.1-14.4, 17.4-17.5, 18.1, 18.4.
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { discoverChokepoints } from "../../src/analysis/chokepointDiscovery";
import type { ChokepointCandidate } from "../../src/analysis/chokepointDiscovery";
import { computeActiveComponents } from "../../src/analysis/connectedComponents";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import type { ScenarioOverlay, StressOverlay } from "../../src/scenario/scenarioTypes";
import { createInitialStressOverlay, createStressController } from "../../src/scenario/stressController";
import { buildGraphSnapshot, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";
import { stressFixtureCaseArbitrary } from "../../src/testFixtures/scenarioGenerators";
import { compositeActiveRoads, isCompositeNodeActive, referenceArticulationAnalysis } from "../property/propertyTestHelpers";

type RoadSpec = readonly [from: number, to: number];

function fixture(nodeIds: readonly number[], roads: readonly RoadSpec[]) {
  const graph = buildGraphSnapshot({
    intersections: nodeIds.map((id) => makeIntersection(id)),
    gauges: [],
    roads: roads.map(([from, to], ordinal) => makeRoad(ordinal, from, to, 10)),
    floods: [],
  });
  const scenario: ScenarioOverlay = classifyScenario(
    graph,
    { presetId: "clear-conditions", severity: 0, nodeIntensity: 1, roadIntensity: 1 },
    1,
  );
  return { graph, scenario, stress: createInitialStressOverlay() };
}

function stressWith(ids: readonly number[], known: Iterable<number>): StressOverlay {
  const controller = createStressController({
    intersectionById: new Map([...known].map((id) => [id, makeIntersection(id)])),
  });
  let overlay = createInitialStressOverlay();
  for (const id of ids) overlay = controller.disable(overlay, id).overlay;
  return overlay;
}

function discover(f: ReturnType<typeof fixture>, stress: StressOverlay = f.stress) {
  return discoverChokepoints(f.graph, { scenario: f.scenario, stress });
}

/** `[id, detachedCount]` pairs, the compact shape most assertions use. */
const pairs = (candidates: readonly ChokepointCandidate[]) => candidates.map((c) => [c.intersectionId, c.detachedCount]);

describe("LCC selection", () => {
  it("picks the largest weak component regardless of its minimum ID", () => {
    // {1, 2} is smaller than the chain {10, 11, 12}, so the chain is the LCC.
    const f = fixture(
      [1, 2, 10, 11, 12],
      [
        [1, 2],
        [10, 11],
        [11, 12],
      ],
    );
    const result = discover(f);
    expect(result.lccId).toBe("10");
    expect(result.lccSize).toBe(3);
    expect(pairs(result.candidates)).toEqual([[11, 1]]);
    expect(result.candidates[0]!.detachedPercentage).toBe(50);
  });

  it("breaks an equal-size tie with the smallest minimum Intersection ID, whatever the record order", () => {
    const ids = [10, 11, 12, 1, 2, 3];
    const roads: RoadSpec[] = [
      [10, 11],
      [11, 12],
      [1, 2],
      [2, 3],
    ];
    const forward = discover(fixture(ids, roads));
    const reversed = discover(fixture([...ids].reverse(), [...roads].reverse()));
    for (const result of [forward, reversed]) {
      expect(result.lccId).toBe("1");
      expect(result.lccSize).toBe(3);
      expect(pairs(result.candidates)).toEqual([[2, 1]]);
    }
  });

  it("derives the LCC from the composite network, so a disabled intersection can split it", () => {
    const f = fixture(
      [1, 2, 3, 4, 5],
      [
        [1, 2],
        [2, 3],
        [3, 4],
        [4, 5],
      ],
    );
    const stress = stressWith([2], [1, 2, 3, 4, 5]);
    const result = discover(f, stress);
    // {1} and {3,4,5} remain; {3,4,5} is the LCC with root 3, and 4 detaches 5.
    expect(result.lccId).toBe("3");
    expect(result.lccSize).toBe(3);
    expect(pairs(result.candidates)).toEqual([[4, 1]]);
    expect(result.key.stressRevision).toBe(stress.revision);
    expect(result.candidates[0]).toMatchObject({ scenarioRevision: 1, stressRevision: stress.revision });
  });

  it("reuses supplied components without changing the result", () => {
    const f = fixture(
      [1, 2, 3],
      [
        [1, 2],
        [2, 3],
      ],
    );
    const components = computeActiveComponents(f.graph, { scenario: f.scenario, stress: f.stress });
    expect(discoverChokepoints(f.graph, { scenario: f.scenario, stress: f.stress }, { components })).toEqual(discover(f));
  });
});

describe("iterative Tarjan traversal", () => {
  it("handles a 50,000-node path without recursion", () => {
    const n = 50_000;
    const ids = Array.from({ length: n }, (_, i) => i + 1);
    const f = fixture(
      ids,
      ids.slice(1).map((id): RoadSpec => [id - 1, id]),
    );
    const result = discover(f);
    expect(result.lccSize).toBe(n);
    expect(result.candidates).toHaveLength(n - 2);
    expect(result.candidates[0]).toMatchObject({ intersectionId: 2, detachedCount: n - 2 });
  });

  it("handles a deep cycle (no articulation point) without recursion", () => {
    const n = 30_000;
    const ids = Array.from({ length: n }, (_, i) => i + 1);
    const f = fixture(
      ids,
      ids.map((id): RoadSpec => [id, (id % n) + 1]),
    );
    const result = discover(f);
    expect(result.status).toBe("empty");
    expect(result.reason).toBe("no-articulation-candidates");
    expect(result.lccSize).toBe(n);
  });

  it("treats the smallest-ID root as a candidate only when it has two DFS subtrees", () => {
    // Path whose smallest ID (1) sits in the middle: the root has two DFS children.
    const half = 10_000;
    const mid = half;
    const total = 2 * half + 1;
    const idAt = (position: number): number => Math.abs(position - mid) * 2 + (position < mid ? 1 : 0) + 1;
    const ids = Array.from({ length: total }, (_, p) => idAt(p));
    const f = fixture(
      ids,
      Array.from({ length: total - 1 }, (_, p): RoadSpec => [idAt(p), idAt(p + 1)]),
    );
    const result = discover(f);
    expect(idAt(mid)).toBe(1);
    expect(result.candidates).toHaveLength(total - 2);
    expect(result.candidates[0]).toMatchObject({ intersectionId: 1, detachedCount: total - 1 });
    expect(result.candidates[0]!.detachedPercentage).toBe(100);
    // IDs are 1 (middle), then 3 and 4 for its neighbors; each cuts off the rest of its own arm.
    expect(pairs(result.candidates.slice(1, 3))).toEqual([
      [3, half - 1],
      [4, half - 1],
    ]);
  });

  it("does not emit a root that has a single DFS child, and emits a star hub that is the root", () => {
    const chain = discover(
      fixture(
        [1, 2, 3],
        [
          [1, 2],
          [2, 3],
        ],
      ),
    );
    expect(pairs(chain.candidates)).toEqual([[2, 1]]);

    const star = discover(
      fixture(
        [1, 2, 3, 4],
        [
          [1, 2],
          [1, 3],
          [1, 4],
        ],
      ),
    );
    expect(pairs(star.candidates)).toEqual([[1, 3]]);
    expect(star.candidates[0]!.detachedPercentage).toBe(100);

    // Hub with the largest ID: the root (1) is a leaf and the hub detaches the other leaves.
    const hub = discover(
      fixture(
        [1, 2, 3, 4, 5],
        [
          [5, 1],
          [5, 2],
          [5, 3],
          [5, 4],
        ],
      ),
    );
    expect(pairs(hub.candidates)).toEqual([[5, 3]]);
  });
});

describe("self-loops and parallel edges", () => {
  const path: RoadSpec[] = [
    [1, 2],
    [2, 3],
  ];

  it("ignores self-loops: they neither create articulation points nor hide them", () => {
    const loops: RoadSpec[] = [
      [1, 1],
      [2, 2],
      [3, 3],
      [2, 2],
    ];
    const plain = discover(fixture([1, 2, 3], path));
    const withLoops = discover(fixture([1, 2, 3], [...path, ...loops]));
    expect(pairs(withLoops.candidates)).toEqual([[2, 1]]);
    expect(withLoops.candidates).toEqual(plain.candidates);
  });

  it("reports a single self-looped intersection as an LCC of one with no candidates", () => {
    const result = discover(fixture([7], [[7, 7]]));
    expect(result).toMatchObject({ status: "empty", reason: "no-articulation-candidates", lccId: "7", lccSize: 1 });
    expect(result.candidates).toEqual([]);
  });

  it("keeps parallel ROADs as distinct edges without changing vertex cuts", () => {
    // 1=2 doubled, 2-3 single: only 2 is an articulation point.
    expect(
      pairs(
        discover(
          fixture(
            [1, 2, 3],
            [
              [1, 2],
              [1, 2],
              [2, 3],
            ],
          ),
        ).candidates,
      ),
    ).toEqual([[2, 1]]);

    // Both roads doubled: the vertex cut at 2 survives (parallel edges never join 1 and 3).
    const doubled = discover(
      fixture(
        [1, 2, 3],
        [
          [1, 2],
          [1, 2],
          [2, 3],
          [2, 3],
        ],
      ),
    );
    expect(pairs(doubled.candidates)).toEqual([[2, 1]]);

    // A two-node component joined only by parallel roads has nothing to detach.
    const twin = discover(
      fixture(
        [1, 2],
        [
          [1, 2],
          [1, 2],
          [1, 2],
        ],
      ),
    );
    expect(twin).toMatchObject({ status: "empty", reason: "no-articulation-candidates", lccSize: 2 });
  });

  it("treats opposite-direction roads between the same pair as parallel undirected edges", () => {
    // 1-2 single, 2<->3 antiparallel: 3 hangs off 2 through two edges, so 2 detaches {3} exactly once.
    const antiparallel = discover(
      fixture(
        [1, 2, 3],
        [
          [1, 2],
          [2, 3],
          [3, 2],
        ],
      ),
    );
    expect(pairs(antiparallel.candidates)).toEqual([[2, 1]]);

    // Only a 2-cycle of antiparallel roads: nothing to detach.
    const pair = discover(
      fixture(
        [1, 2],
        [
          [1, 2],
          [2, 1],
        ],
      ),
    );
    expect(pair.reason).toBe("no-articulation-candidates");
    expect(pair.lccSize).toBe(2);
  });

  it("is not changed by reordering parallel roads or adding a parallel road to a cycle edge", () => {
    const base: RoadSpec[] = [
      [1, 2],
      [2, 3],
      [3, 1],
      [3, 4],
    ];
    const withParallel: RoadSpec[] = [...base, [1, 2], [3, 1], [3, 4]];
    expect(pairs(discover(fixture([1, 2, 3, 4], base)).candidates)).toEqual([[3, 1]]);
    expect(pairs(discover(fixture([1, 2, 3, 4], withParallel)).candidates)).toEqual([[3, 1]]);
    expect(pairs(discover(fixture([4, 3, 2, 1], [...withParallel].reverse())).candidates)).toEqual([[3, 1]]);
  });
});

describe("empty results", () => {
  it("returns no-active-lcc for an empty graph", () => {
    const result = discover(fixture([], []));
    expect(result).toMatchObject({ status: "empty", reason: "no-active-lcc", lccId: null, lccSize: 0 });
    expect(result.candidates).toEqual([]);
    expect(Object.isFrozen(result.candidates)).toBe(true);
  });

  it("returns no-active-lcc when every intersection is disabled", () => {
    const f = fixture(
      [1, 2],
      [
        [1, 2],
      ],
    );
    const stress = stressWith([1, 2], [1, 2]);
    const result = discover(f, stress);
    expect(result).toMatchObject({ status: "empty", reason: "no-active-lcc", lccId: null, lccSize: 0 });
    expect(result.key.stressRevision).toBe(stress.revision);
  });

  it.each([
    ["a triangle", [1, 2, 3], [[1, 2], [2, 3], [3, 1]] as RoadSpec[], 3],
    ["a single isolated intersection", [5], [] as RoadSpec[], 1],
    ["a two-node edge", [1, 2], [[1, 2]] as RoadSpec[], 2],
  ])("returns no-articulation-candidates for %s", (_label, ids, roads, size) => {
    const result = discover(fixture(ids, roads));
    expect(result).toMatchObject({ status: "empty", reason: "no-articulation-candidates", lccSize: size });
    expect(result.lccId).toBe(String(Math.min(...ids)));
    expect(result.candidates).toEqual([]);
  });

  it("stamps the key with the supplied endpoints and defaults them to null", () => {
    const f = fixture([1], []);
    expect(discover(f).key).toEqual({ scenarioRevision: 1, stressRevision: 0, originId: null, destinationId: null });
    const keyed = discoverChokepoints(f.graph, { scenario: f.scenario, stress: f.stress }, { originId: 1, destinationId: 9 });
    expect(keyed.key).toEqual({ scenarioRevision: 1, stressRevision: 0, originId: 1, destinationId: 9 });
  });
});

describe("candidate ordering and shape", () => {
  // Rooted at 1: 9 detaches {3, 30, 2, 20}; 3 and 2 each detach one leaf.
  const ids = [1, 9, 3, 30, 2, 20];
  const roads: RoadSpec[] = [
    [1, 9],
    [9, 3],
    [3, 30],
    [9, 2],
    [2, 20],
  ];

  it("sorts by descending detached count, then ascending Intersection ID, and computes percentages", () => {
    const result = discover(fixture(ids, roads));
    expect(pairs(result.candidates)).toEqual([
      [9, 4],
      [2, 1],
      [3, 1],
    ]);
    expect(result.candidates.map((c) => c.detachedPercentage)).toEqual([80, 20, 20]);
    expect(result.candidates.map((c) => c.rankKey)).toEqual([
      [-4, 9],
      [-1, 2],
      [-1, 3],
    ]);
    for (const candidate of result.candidates) {
      expect(candidate).toMatchObject({ lccSize: 6, scenarioRevision: 1, stressRevision: 0 });
      expect(Object.isFrozen(candidate)).toBe(true);
    }
    expect(result.status).toBe("available");
    expect(result.reason).toBeNull();
  });

  it("is identical for permuted records, adjacency order, and reversed roads", () => {
    const expected = discover(fixture(ids, roads));
    const permutations: Array<[number[], RoadSpec[]]> = [
      [[...ids].reverse(), [...roads].reverse()],
      [[20, 3, 1, 30, 9, 2], [roads[3]!, roads[0]!, roads[4]!, roads[2]!, roads[1]!]],
      // Flip every road's direction: undirected projection must not change.
      [ids, roads.map(([a, b]): RoadSpec => [b, a])],
    ];
    for (const [permutedIds, permutedRoads] of permutations) {
      expect(discover(fixture(permutedIds, permutedRoads))).toEqual(expected);
    }
  });

  it("never mutates the snapshot or the overlays", () => {
    const f = fixture(ids, roads);
    const graphBefore = JSON.stringify(f.graph);
    const roadStateBefore = [...f.scenario.roadState.entries()];
    const nodeStateBefore = [...f.scenario.nodeState.entries()];
    discover(f);
    expect(JSON.stringify(f.graph)).toBe(graphBefore);
    expect([...f.scenario.roadState.entries()]).toEqual(roadStateBefore);
    expect([...f.scenario.nodeState.entries()]).toEqual(nodeStateBefore);
    expect(f.stress.revision).toBe(0);
    expect(f.stress.disabledIntersectionIds).toEqual([]);
  });
});

describe("agreement with the brute-force reference", () => {
  it("matches the reference on generated multigraphs with flooded and disabled overlap", () => {
    fc.assert(
      fc.property(stressFixtureCaseArbitrary({ invalidCoordinates: false }), (c) => {
        const stress = stressWith(c.disabledIds, c.graph.intersections.map((n) => n.id));
        const result = discoverChokepoints(c.graph, { scenario: c.overlay, stress });
        const disabled = stress.disabledIntersectionSet;
        const ref = referenceArticulationAnalysis(c.graph, {
          isNodeActive: (id) => isCompositeNodeActive(c.overlay, disabled, id),
          roadFilter: compositeActiveRoads(c.overlay, disabled),
        });
        expect(result.lccSize).toBe(ref.lccSize);
        expect(result.reason).toBe(ref.emptyReason === "no-articulation-candidate" ? "no-articulation-candidates" : ref.emptyReason);
        expect(
          result.candidates.map((x) => [x.intersectionId, x.detachedCount, x.detachedPercentage, x.rankKey]),
        ).toEqual(ref.candidates.map((x) => [x.intersectionId, x.detachedCount, x.detachedPercentage, x.rankKey]));
        expect(result.key.stressRevision).toBe(stress.revision);
      }),
      { numRuns: 200 },
    );
  });
});
