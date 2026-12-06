/**
 * Route-aware impact probing (floodline-stress-testing, task 4.2).
 *
 * Covers the probe union, ordering, classification precedence, unavailable
 * and failure handling, and the optional executor integration (task 4.2), then
 * (task 4.3) synthetic mirrors of the verified loop-corridor detour
 * (`169723693`, +1.63 km) and global hard cut (`169596451`, detached 19), the
 * 500 m threshold boundary, endpoint closures, the equivalence of the
 * off-route shortcut to a literal per-member probe, and real-graph fixture
 * checks that run only when the graph asset exists locally.
 *
 * Validates: Requirements 8.5-8.8, 14.5-14.12, 17.3, 17.6-17.7, 18.1, 18.4.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import * as fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";

import { createSynchronousExecutor } from "../../src/analysis/analysisCoordinator";
import type { AnalysisTiming } from "../../src/analysis/analysisCoordinator";
import { discoverChokepoints } from "../../src/analysis/chokepointDiscovery";
import {
  buildProbeUnion,
  classifyProbe,
  computeChokepointsAndImpacts,
  computeRouteAwareImpacts,
  DETOUR_THRESHOLD_M,
  RouteImpactProbeError,
  routeIntermediateIds,
} from "../../src/analysis/routeImpact";
import { createRoutingEngine } from "../../src/analysis/routingEngine";
import type { RoutingEngine } from "../../src/analysis/routingEngine";
import { isNoRouteResult } from "../../src/analysis/analysisTypes";
import type { RouteResult } from "../../src/analysis/analysisTypes";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import { buildGraphSnapshot as buildRealGraphSnapshot } from "../../src/data/graphSnapshot";
import type { GraphSnapshot } from "../../src/data/graphTypes";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import { scenarioInputForPreset } from "../../src/scenario/presetCatalog";
import type { ScenarioOverlay, StressOverlay } from "../../src/scenario/scenarioTypes";
import { createInitialStressOverlay, createStressController } from "../../src/scenario/stressController";
import { buildGraphSnapshot, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";


type RoadSpec = readonly [from: number, to: number, length: number];

function fixture(nodeIds: readonly number[], roads: readonly RoadSpec[]) {
  const graph = buildGraphSnapshot({
    intersections: nodeIds.map((id) => makeIntersection(id)),
    gauges: [],
    roads: roads.map(([from, to, length], ordinal) => makeRoad(ordinal, from, to, length)),
    floods: [],
  });
  const indexes = buildGraphIndexes(graph);
  const scenario: ScenarioOverlay = classifyScenario(
    graph,
    { presetId: "clear-conditions", severity: 0, nodeIntensity: 1, roadIntensity: 1 },
    1,
  );
  return { graph, indexes, scenario, stress: createInitialStressOverlay() };
}

/**
 * Route 1 -> 2 -> 3 -> 4 (100 each, 300 total). Node 2 can be bypassed through
 * 5 (`bypass` meters in total), node 3 cannot (4 hangs off it). Off-route
 * pendant 5 -> 7 -> 8 makes 5 and 7 articulation points.
 */
function loopFixture(bypass: number) {
  return fixture(
    [1, 2, 3, 4, 5, 7, 8],
    [
      [1, 2, 100],
      [2, 3, 100],
      [3, 4, 100],
      [1, 5, bypass / 2],
      [5, 3, bypass / 2],
      [5, 7, 10],
      [7, 8, 10],
    ],
  );
}

function run(f: ReturnType<typeof fixture>, originId: number | null, destinationId: number | null) {
  const routing = createRoutingEngine(f.indexes);
  const out = computeChokepointsAndImpacts({
    snapshot: f.graph,
    routing,
    scenario: f.scenario,
    stress: f.stress,
    originId,
    destinationId,
  });
  return { routing, ...out };
}

describe("classifyProbe", () => {
  it("applies hard_cut, detour (>= 500 m), network_bridge, none in that precedence", () => {
    expect(classifyProbe(1000, null, 5)).toEqual({ label: "hard_cut", distanceDeltaM: null });
    expect(classifyProbe(1000, 1500, 5)).toEqual({ label: "detour", distanceDeltaM: 500 });
    expect(classifyProbe(1000, 1499.99, 5).label).toBe("network_bridge");
    expect(classifyProbe(1000, 1499.99, 0).label).toBe("no-significant-route-impact");
    expect(classifyProbe(1000, 1000, 0)).toEqual({ label: "no-significant-route-impact", distanceDeltaM: 0 });
    expect(DETOUR_THRESHOLD_M).toBe(500);
  });
});

describe("computeRouteAwareImpacts", () => {
  it("probes the deduplicated union in ascending ID, skips unemitted endpoints, and orders impacts deterministically", () => {
    const f = loopFixture(1000);
    const { chokepoints, impacts, routing } = run(f, 1, 4);

    // Articulation candidates, ranked by detached count then ID: 5 (7, 8), then 3 (4) and 7 (8).
    expect(chokepoints.candidates.map((c) => [c.intersectionId, c.detachedCount])).toEqual([
      [5, 2],
      [3, 1],
      [7, 1],
    ]);

    const route = routing.computeRoute(
      { originId: 1, destinationId: 4, scenario: f.scenario, stress: f.stress },
      "flood-safe",
    ) as RouteResult;
    expect(routeIntermediateIds(route)).toEqual([2, 3]);
    expect(buildProbeUnion(chokepoints.candidates, route)).toEqual([2, 3, 5, 7]);

    // Candidate order first (discovery ranking), then route-only intermediates ascending.
    expect(impacts.impacts.map((i) => [i.candidateId, i.label])).toEqual([
      [5, "network_bridge"],
      [3, "hard_cut"],
      [7, "network_bridge"],
      [2, "detour"],
    ]);
    expect(impacts.complete).toBe(true);

    const byId = new Map(impacts.impacts.map((i) => [i.candidateId, i]));
    expect(byId.get(3)).toMatchObject({
      currentDistanceM: 300,
      replacementDistanceM: null,
      distanceDeltaM: null,
      detachedCount: 1,
      reason: "candidate-closure",
    });
    // Route-derived metrics are kept for both candidate sources.
    expect(byId.get(2)).toMatchObject({
      currentDistanceM: 300,
      replacementDistanceM: 1100,
      distanceDeltaM: 800,
      detachedCount: 0,
      detachedPercentage: 0,
      reason: null,
    });
    expect(byId.get(5)).toMatchObject({ replacementDistanceM: 300, distanceDeltaM: 0, detachedCount: 2 });
    expect(impacts.impacts.every((i) => i.key === impacts.key)).toBe(true);
    expect(impacts.key).toEqual({ scenarioRevision: 1, stressRevision: 0, originId: 1, destinationId: 4 });
  });

  it("only searches on-route members and leaves the route cache and overlays untouched", () => {
    const f = loopFixture(1000);
    const routing = createRoutingEngine(f.indexes);
    const chokepoints = discoverChokepoints(f.graph, { scenario: f.scenario, stress: f.stress }, { originId: 1, destinationId: 4 });
    let blockedCalls = 0;
    const spy: Pick<RoutingEngine, "computeRoute"> = {
      computeRoute(query, kind) {
        if (query.blockedIntersectionId !== undefined && query.blockedIntersectionId !== null) blockedCalls += 1;
        return routing.computeRoute(query, kind);
      },
    };
    const roadStateBefore = [...f.scenario.roadState.entries()];
    const result = computeRouteAwareImpacts({
      routing: spy,
      scenario: f.scenario,
      stress: f.stress,
      originId: 1,
      destinationId: 4,
      chokepoints,
    });
    expect(result.probedIds).toEqual([2, 3, 5, 7]);
    expect(result.searchCount).toBe(2); // 2 and 3 are on the route; 5 and 7 are not
    expect(blockedCalls).toBe(2);
    expect(routing.cacheSize).toBe(1); // only the single current-route computation was cached
    expect([...f.scenario.roadState.entries()]).toEqual(roadStateBefore);
    expect(f.stress.disabledIntersectionIds).toEqual([]);
  });

  it("classifies a small bypass as no-significant-route-impact and exactly 500 m as detour", () => {
    // Bypass 300 m total vs 200 m through node 2: delta 100.
    const small = run(loopFixture(300), 1, 4).impacts.impacts.find((i) => i.candidateId === 2);
    expect(small).toMatchObject({ label: "no-significant-route-impact", distanceDeltaM: 100, detachedCount: 0 });
    // Bypass 700 m total: delta exactly 500.
    const boundary = run(loopFixture(700), 1, 4).impacts.impacts.find((i) => i.candidateId === 2);
    expect(boundary).toMatchObject({ label: "detour", distanceDeltaM: 500 });
  });

  it("evaluates an emitted endpoint candidate normally (hard_cut) and does not probe the other endpoint", () => {
    // 0 - 1 - 2 - 3 chain: 1 (origin) and 2 are articulation points; 3 (destination) is a leaf.
    const f = fixture(
      [0, 1, 2, 3],
      [
        [0, 1, 10],
        [1, 2, 10],
        [2, 3, 10],
      ],
    );
    const { impacts } = run(f, 1, 3);
    expect(impacts.impacts.map((i) => [i.candidateId, i.label])).toEqual([
      [1, "hard_cut"],
      [2, "hard_cut"],
    ]);
  });

  it("returns unavailable/no-current-flood-safe-route without probing or hard cuts, retaining bridge data", () => {
    // Directed 3 -> 2 -> 1 only: undirected articulation at 2, but no 1 -> 3 route.
    const f = fixture(
      [1, 2, 3],
      [
        [3, 2, 10],
        [2, 1, 10],
      ],
    );
    const routing = createRoutingEngine(f.indexes);
    let calls = 0;
    const counting: Pick<RoutingEngine, "computeRoute"> = {
      computeRoute(query, kind) {
        calls += 1;
        return routing.computeRoute(query, kind);
      },
    };
    const chokepoints = discoverChokepoints(f.graph, { scenario: f.scenario, stress: f.stress }, { originId: 1, destinationId: 3 });
    const result = computeRouteAwareImpacts({
      routing: counting,
      scenario: f.scenario,
      stress: f.stress,
      originId: 1,
      destinationId: 3,
      chokepoints,
    });
    expect(calls).toBe(1); // only the current-route search
    expect(result.complete).toBe(false);
    expect(result.probedIds).toEqual([]);
    expect(result.impacts).toHaveLength(1);
    expect(result.impacts[0]).toMatchObject({
      candidateId: 2,
      label: "unavailable",
      reason: "no-current-flood-safe-route",
      currentDistanceM: null,
      replacementDistanceM: null,
      distanceDeltaM: null,
      detachedCount: 1,
    });

    // Missing endpoints behave the same and never search.
    const none = run(loopFixture(1000), null, null);
    expect(none.impacts.complete).toBe(false);
    expect(none.impacts.impacts.every((i) => i.label === "unavailable" && i.reason === "no-current-flood-safe-route")).toBe(true);
    expect(none.impacts.impacts.map((i) => i.candidateId)).toEqual(none.chokepoints.candidates.map((c) => c.intersectionId));
    expect(none.timings.baseRoutingMs).toBe(0);
  });

  it("treats a disabled endpoint as no current route", () => {
    const f = loopFixture(1000);
    const stress = createStressController(f.indexes).disable(f.stress, 1).overlay;
    const routing = createRoutingEngine(f.indexes);
    const out = computeChokepointsAndImpacts({
      snapshot: f.graph,
      routing,
      scenario: f.scenario,
      stress,
      originId: 1,
      destinationId: 4,
    });
    expect(out.impacts.complete).toBe(false);
    expect(out.impacts.impacts.every((i) => i.label === "unavailable")).toBe(true);
    expect(out.impacts.key.stressRevision).toBe(stress.revision);
  });

  it("rejects probe failures instead of guessing a label", () => {
    const f = loopFixture(1000);
    const real = createRoutingEngine(f.indexes);
    const chokepoints = discoverChokepoints(f.graph, { scenario: f.scenario, stress: f.stress }, { originId: 1, destinationId: 4 });
    const input = { scenario: f.scenario, stress: f.stress, originId: 1, destinationId: 4, chokepoints } as const;

    const throwing: Pick<RoutingEngine, "computeRoute"> = {
      computeRoute(query, kind) {
        if (query.blockedIntersectionId === 2) throw new Error("boom");
        return real.computeRoute(query, kind);
      },
    };
    expect(() => computeRouteAwareImpacts({ ...input, routing: throwing })).toThrow(RouteImpactProbeError);

    const inconsistent: Pick<RoutingEngine, "computeRoute"> = {
      computeRoute(query, kind) {
        const outcome = real.computeRoute(query, kind);
        return query.blockedIntersectionId === 3 && isNoRouteResult(outcome)
          ? { ...outcome, code: "INVALID_ENDPOINT", reason: "unknown-origin" }
          : outcome;
      },
    };
    expect(() => computeRouteAwareImpacts({ ...input, routing: inconsistent })).toThrow(/intersection 3/);
  });

  it("is deterministic for equal inputs", () => {
    const f = loopFixture(1000);
    const a = run(f, 1, 4).impacts;
    const b = run(f, 1, 4).impacts;
    expect(b).toEqual(a);
  });
});

describe("executor integration", () => {
  it("delivers chokepoints, impacts, and phase timings for a stress request", () => {
    const f = loopFixture(1000);
    const timings: AnalysisTiming[] = [];
    const executor = createSynchronousExecutor({
      snapshot: f.graph,
      indexes: f.indexes,
      onTiming: (t) => timings.push(t),
    });

    const stressed = executor.run({ overlay: f.scenario, originId: 1, destinationId: 4, stress: f.stress }, 2) as Awaited<
      ReturnType<typeof executor.run>
    >;
    expect(stressed.chokepoints.candidates.map((c) => c.intersectionId)).toEqual([5, 3, 7]);
    expect(stressed.impacts.impacts.map((i) => i.label)).toEqual(["network_bridge", "hard_cut", "network_bridge", "detour"]);
    expect(stressed.impacts.key).toEqual(stressed.chokepoints.key);
    expect(timings[0]).toMatchObject({ requestToken: 2 });
    for (const field of ["chokepointDiscoveryMs", "chokepointBaseRoutingMs", "chokepointUnionMs", "chokepointProbesMs"] as const) {
      expect(typeof timings[0]?.[field]).toBe("number");
    }
  });

  it("surfaces a stress request without endpoints as unavailable impacts", () => {
    const f = loopFixture(1000);
    const executor = createSynchronousExecutor({ snapshot: f.graph, indexes: f.indexes });
    const result = executor.run({ overlay: f.scenario, originId: null, destinationId: null, stress: f.stress }, 1) as Awaited<
      ReturnType<typeof executor.run>
    >;
    expect(result.impacts.complete).toBe(false);
    expect(result.impacts.impacts.every((i) => i.label === "unavailable")).toBe(true);
  });
});

// ===========================================================================
// Task 4.3: fixtures, thresholds, endpoints, precedence, shortcut equivalence
// ===========================================================================

/**
 * Synthetic mirror of the verified loop-corridor detour `169723693`: intersection 2
 * is a mid-route corridor node inside a cycle (1-2-3-5), so it is not an
 * articulation point. Closing it forces the 1-5-3 loop, which is exactly
 * 1630.09 m longer. Node 5 also carries a pendant (8), so 5 is the only emitted
 * articulation candidate (off the route).
 */
function loopCorridorFixture() {
  return fixture(
    [1, 2, 3, 5, 8],
    [
      [1, 2, 6000.12],
      [2, 3, 5822.36], // current route: 11822.48 m
      [1, 5, 6500.25],
      [5, 3, 6952.32], // bypass: 13452.57 m
      [5, 8, 10],
    ],
  );
}

/**
 * Synthetic mirror of the verified global hard cut `169596451`: the route
 * 1 -> 50 -> 60 passes through 50, which detaches the destination and its 18
 * leaves (19 intersections) when removed.
 */
function globalHardCutFixture() {
  const leaves = Array.from({ length: 18 }, (_, i) => 61 + i);
  return fixture(
    [1, 50, 60, ...leaves],
    [
      [1, 50, 100],
      [50, 60, 100],
      ...leaves.map((leaf): RoadSpec => [60, leaf, 10]),
    ],
  );
}

/**
 * Route 1-2-3-4 (100 m each) with a 1-5-3 bypass of `bypass` meters around node 2
 * (delta for closing node 2 is `bypass - 200`). With `pendant`, a leaf (9) hangs off
 * node 2, which makes 2 an emitted articulation candidate.
 */
function thresholdFixture(bypass: number, pendant: boolean) {
  return fixture(
    pendant ? [1, 2, 3, 4, 5, 9] : [1, 2, 3, 4, 5],
    [
      [1, 2, 100],
      [2, 3, 100],
      [3, 4, 100],
      [1, 5, bypass / 2],
      [5, 3, bypass / 2],
      ...(pendant ? ([[2, 9, 10]] as RoadSpec[]) : []),
    ],
  );
}

describe("loop-corridor detour (mirror of 169723693)", () => {
  it("ranks a non-articulation route intermediate as a +1.63 km detour next to articulation candidates", () => {
    const f = loopCorridorFixture();
    const { chokepoints, impacts } = run(f, 1, 3);

    expect(chokepoints.candidates.map((c) => c.intersectionId)).toEqual([5]);
    expect(impacts.complete).toBe(true);
    expect(impacts.impacts.map((i) => [i.candidateId, i.label])).toEqual([
      [5, "network_bridge"], // articulation candidate, off route
      [2, "detour"], // route intermediate only
    ]);

    const corridor = impacts.impacts.find((i) => i.candidateId === 2)!;
    expect(corridor.currentDistanceM).toBeCloseTo(11822.48, 6);
    expect(corridor.replacementDistanceM).toBeCloseTo(13452.57, 6);
    expect(corridor.distanceDeltaM).toBeCloseTo(1630.09, 6);
    expect(corridor).toMatchObject({ detachedCount: 0, detachedPercentage: 0, reason: null });
  });

  it("does not probe the route endpoints and still classifies the corridor without any candidate", () => {
    const f = fixture(
      [1, 2, 3, 5],
      [
        [1, 2, 6000.12],
        [2, 3, 5822.36],
        [1, 5, 6500.25],
        [5, 3, 6952.32],
      ],
    );
    const out = run(f, 1, 3);
    expect(out.chokepoints.status).toBe("empty");
    expect(out.impacts.impacts.map((i) => [i.candidateId, i.label])).toEqual([[2, "detour"]]);
    expect(out.impacts.impacts[0]!.distanceDeltaM).toBeCloseTo(1630.09, 6);
  });
});

describe("global hard cut (mirror of 169596451)", () => {
  it("labels an on-route articulation point that detaches 19 intersections as hard_cut", () => {
    const f = globalHardCutFixture();
    const { chokepoints, impacts } = run(f, 1, 60);
    const cut = impacts.impacts.find((i) => i.candidateId === 50)!;
    expect(cut).toMatchObject({
      label: "hard_cut",
      reason: "candidate-closure",
      detachedCount: 19,
      replacementDistanceM: null,
      distanceDeltaM: null,
      currentDistanceM: 200,
    });
    expect(cut.detachedPercentage).toBe(95); // 19 of 20 other LCC members
    // Ranked first by detached count, ahead of the destination articulation (18 leaves).
    expect(chokepoints.candidates.map((c) => [c.intersectionId, c.detachedCount])).toEqual([
      [50, 19],
      [60, 18],
    ]);
    expect(impacts.impacts.map((i) => i.candidateId)).toEqual([50, 60]);
  });
});

describe("500-meter threshold boundaries", () => {
  // Bypass 699.75 / 700 / 700.25 m give deltas of 499.5 + 0.25 steps around 500 (exactly representable).
  it.each([
    [699.75, 499.75, "no-significant-route-impact", "network_bridge"],
    [700, 500, "detour", "detour"],
    [700.25, 500.25, "detour", "detour"],
  ] as const)(
    "bypass %d m (delta %d): plain intermediate is %s, articulation intermediate is %s",
    (bypass, delta, plainLabel, bridgeLabel) => {
      const plain = run(thresholdFixture(bypass, false), 1, 4).impacts.impacts.find((i) => i.candidateId === 2)!;
      expect(plain).toMatchObject({ label: plainLabel, distanceDeltaM: delta, detachedCount: 0 });

      const bridge = run(thresholdFixture(bypass, true), 1, 4).impacts.impacts.find((i) => i.candidateId === 2)!;
      expect(bridge).toMatchObject({ label: bridgeLabel, distanceDeltaM: delta, detachedCount: 1 });
    },
  );

  it("keeps the distances on every non-hard-cut label and none on a hard_cut", () => {
    const { impacts } = run(thresholdFixture(700, true), 1, 4);
    for (const impact of impacts.impacts) {
      if (impact.label === "hard_cut") {
        expect(impact).toMatchObject({ replacementDistanceM: null, distanceDeltaM: null });
      } else {
        expect(impact.currentDistanceM).toBe(300);
        expect(impact.replacementDistanceM).not.toBeNull();
        expect(impact.distanceDeltaM).toBe(impact.replacementDistanceM! - 300);
      }
    }
  });
});

describe("impact precedence", () => {
  it("hard_cut outranks detour and network_bridge for a route-cutting articulation point", () => {
    const { impacts } = run(thresholdFixture(700, true), 1, 4);
    const byId = new Map(impacts.impacts.map((i) => [i.candidateId, i]));
    // Node 3 detaches 4 (bridge), has no replacement route (hard_cut), and keeps its detached count.
    expect(byId.get(3)).toMatchObject({ label: "hard_cut", detachedCount: 1, reason: "candidate-closure" });
    // Node 2 is an articulation point (bridge) whose closure also costs 500 m (detour wins).
    expect(byId.get(2)).toMatchObject({ label: "detour", detachedCount: 1, reason: null });
  });

  it("network_bridge applies only when the closure is neither a hard cut nor a detour", () => {
    // Off-route articulation point 5 in the loop-corridor graph: unchanged route, but detaches 8.
    const bridge = run(loopCorridorFixture(), 1, 3).impacts.impacts.find((i) => i.candidateId === 5)!;
    expect(bridge).toMatchObject({ label: "network_bridge", distanceDeltaM: 0, detachedCount: 1 });
  });

  it("lists each Intersection once even when it is both a candidate and a route intermediate", () => {
    const { impacts, chokepoints } = run(thresholdFixture(700, true), 1, 4);
    const ids = impacts.impacts.map((i) => i.candidateId);
    expect(new Set(ids).size).toBe(ids.length);
    // 2 and 3 are candidates and on-route; 5 is neither route intermediate nor candidate.
    expect(ids).toEqual(chokepoints.candidates.map((c) => c.intersectionId));
    expect(buildProbeUnion([{ intersectionId: 3 }, { intersectionId: 3 }, { intersectionId: 9 }], {
      intersectionIds: [1, 2, 3, 4],
    } as unknown as RouteResult)).toEqual([2, 3, 9]);
  });
});

describe("endpoint closures", () => {
  // Chain 0-1-2-3 (directed 0 -> 1 -> 2 -> 3).
  const chain = () =>
    fixture(
      [0, 1, 2, 3],
      [
        [0, 1, 10],
        [1, 2, 10],
        [2, 3, 10],
      ],
    );

  it("evaluates a destination articulation candidate as hard_cut and never probes the root origin", () => {
    const f = chain();
    const routing = createRoutingEngine(f.indexes);
    const chokepoints = discoverChokepoints(f.graph, { scenario: f.scenario, stress: f.stress }, { originId: 0, destinationId: 2 });
    const result = computeRouteAwareImpacts({
      routing,
      scenario: f.scenario,
      stress: f.stress,
      originId: 0,
      destinationId: 2,
      chokepoints,
    });
    // 0 (origin, LCC root) is not a candidate; 1 is on-route; 2 is the destination and a candidate.
    expect(result.probedIds).toEqual([1, 2]);
    expect(result.impacts.map((i) => [i.candidateId, i.label])).toEqual([
      [1, "hard_cut"],
      [2, "hard_cut"],
    ]);
    expect(result.impacts.every((i) => i.currentDistanceM === 20 && i.replacementDistanceM === null)).toBe(true);
  });

  it("treats a closed origin that is an emitted candidate as hard_cut", () => {
    const f = chain();
    const out = run(f, 1, 3);
    expect(out.impacts.impacts.find((i) => i.candidateId === 1)).toMatchObject({ label: "hard_cut", reason: "candidate-closure" });
  });
});

describe("unavailable routes", () => {
  it("is unavailable, with bridge data retained, when the endpoints lie in different components", () => {
    const f = fixture(
      [1, 2, 3, 10, 11],
      [
        [1, 2, 10],
        [2, 3, 10],
        [10, 11, 10],
      ],
    );
    const { chokepoints, impacts } = run(f, 1, 11);
    expect(chokepoints.candidates.map((c) => c.intersectionId)).toEqual([2]);
    expect(impacts.complete).toBe(false);
    expect(impacts.impacts).toHaveLength(1);
    expect(impacts.impacts[0]).toMatchObject({
      candidateId: 2,
      label: "unavailable",
      reason: "no-current-flood-safe-route",
      detachedCount: 1,
      currentDistanceM: null,
    });
    expect(impacts.impacts.some((i) => i.label === "hard_cut" || i.label === "detour")).toBe(false);
  });

  it("honors a caller-supplied null or no-route current route without searching", () => {
    const f = loopFixture(1000);
    const routing = createRoutingEngine(f.indexes);
    const noRoute = routing.computeRoute(
      { originId: 4, destinationId: 1, scenario: f.scenario, stress: f.stress },
      "flood-safe",
    );
    expect(isNoRouteResult(noRoute)).toBe(true);
    const chokepoints = discoverChokepoints(f.graph, { scenario: f.scenario, stress: f.stress }, { originId: 4, destinationId: 1 });
    let calls = 0;
    const counting: Pick<RoutingEngine, "computeRoute"> = {
      computeRoute(query, kind) {
        calls += 1;
        return routing.computeRoute(query, kind);
      },
    };
    for (const currentRoute of [null, noRoute]) {
      const result = computeRouteAwareImpacts({
        routing: counting,
        scenario: f.scenario,
        stress: f.stress,
        originId: 4,
        destinationId: 1,
        chokepoints,
        currentRoute,
      });
      expect(result.complete).toBe(false);
      expect(result.impacts.map((i) => i.label)).toEqual(chokepoints.candidates.map(() => "unavailable"));
    }
    expect(calls).toBe(0);
  });

  it("keeps an unavailable result free of candidates when discovery is empty", () => {
    const f = fixture([1, 2], []);
    const out = run(f, 1, 2);
    expect(out.chokepoints.reason).toBe("no-articulation-candidates");
    expect(out.impacts).toMatchObject({ complete: false, impacts: [] });
  });
});

describe("off-route shortcut is equivalent to a literal per-member probe", () => {
  /** Probe every union member with a real blocked-intersection search and classify it. */
  function literalImpacts(
    f: { graph: GraphSnapshot; indexes: ReturnType<typeof buildGraphIndexes>; scenario: ScenarioOverlay },
    stress: StressOverlay,
    originId: number,
    destinationId: number,
  ) {
    const routing = createRoutingEngine(f.indexes);
    const current = routing.computeRoute({ originId, destinationId, scenario: f.scenario, stress }, "flood-safe");
    if (isNoRouteResult(current)) return null;
    const chokepoints = discoverChokepoints(f.graph, { scenario: f.scenario, stress }, { originId, destinationId });
    const detachedById = new Map(chokepoints.candidates.map((c) => [c.intersectionId, c.detachedCount]));
    const literal = new Map<number, { replacement: number | null; label: string }>();
    for (const id of buildProbeUnion(chokepoints.candidates, current)) {
      const outcome = routing.computeRoute(
        { originId, destinationId, scenario: f.scenario, stress, blockedIntersectionId: id },
        "flood-safe",
      );
      const replacement = isNoRouteResult(outcome) ? null : outcome.totalDistanceM;
      literal.set(id, {
        replacement,
        label: classifyProbe(current.totalDistanceM, replacement, detachedById.get(id) ?? 0).label,
      });
    }
    return literal;
  }

  function expectEquivalent(
    f: Parameters<typeof literalImpacts>[0],
    stress: StressOverlay,
    originId: number,
    destinationId: number,
  ): number {
    const literal = literalImpacts(f, stress, originId, destinationId);
    if (literal === null) return 0;
    const routing = createRoutingEngine(f.indexes);
    const out = computeChokepointsAndImpacts({ snapshot: f.graph, routing, scenario: f.scenario, stress, originId, destinationId });
    expect(out.impacts.complete).toBe(true);
    expect(out.impacts.impacts.map((i) => i.candidateId).sort((a, b) => a - b)).toEqual([...literal.keys()].sort((a, b) => a - b));
    for (const impact of out.impacts.impacts) {
      const expected = literal.get(impact.candidateId)!;
      expect(impact.label, `label of ${impact.candidateId}`).toBe(expected.label);
      if (expected.replacement === null) expect(impact.replacementDistanceM).toBeNull();
      else expect(impact.replacementDistanceM).toBeCloseTo(expected.replacement, 9);
    }
    return literal.size;
  }

  it("matches on hand-built graphs with on-route and off-route members", () => {
    for (const [f, o, d] of [
      [loopFixture(1000), 1, 4],
      [loopCorridorFixture(), 1, 3],
      [thresholdFixture(700, true), 1, 4],
      [globalHardCutFixture(), 1, 60],
    ] as const) {
      expect(expectEquivalent(f, f.stress, o, d)).toBeGreaterThan(0);
    }
  });

  it("matches on generated multigraphs with self-loops, parallel roads, floods, and closures", () => {
    let compared = 0;
    // Random trees (two-way roads, so routes exist) plus extra directed roads, which may be
    // self-loops or parallel to existing roads. Small integer lengths force equal-cost ties.
    const generated = fc.integer({ min: 4, max: 12 }).chain((n) => {
      const ids = Array.from({ length: n }, (_, i) => i + 1);
      const pick = fc.constantFrom(...ids);
      return fc
        .record({
          parents: fc.tuple(...ids.slice(1).map((id) => fc.record({ id: fc.constant(id), parent: fc.integer({ min: 1, max: id - 1 }), len: fc.integer({ min: 1, max: 10 }) }))),
          extra: fc.array(fc.tuple(pick, pick, fc.integer({ min: 1, max: 10 })), { maxLength: 8 }),
          originId: pick,
          destinationId: pick,
          closed: fc.uniqueArray(pick, { maxLength: 2 }),
          severity: fc.constantFrom(0, 0, 0.35, 0.7),
        })
        .map(({ parents, extra, ...rest }) => {
          const specs: RoadSpec[] = [
            ...parents.flatMap((p): RoadSpec[] => [[p.id, p.parent, p.len], [p.parent, p.id, p.len]]),
            ...extra,
          ];
          const graph = buildGraphSnapshot({
            intersections: ids.map((id) => makeIntersection(id)),
            gauges: [],
            roads: specs.map(([from, to, length], ordinal) => makeRoad(ordinal, from, to, length)),
            floods: [],
          });
          return { graph, ...rest };
        });
    });
    fc.assert(
      fc.property(generated, (c) => {
        const controller = createStressController({
          intersectionById: new Map(c.graph.intersections.map((n) => [n.id, n] as const)),
        });
        let stress = createInitialStressOverlay();
        for (const id of c.closed) {
          if (id !== c.originId && id !== c.destinationId) stress = controller.disable(stress, id).overlay;
        }
        const scenario = classifyScenario(
          c.graph,
          { presetId: "clear-conditions", severity: c.severity, nodeIntensity: 1, roadIntensity: 1 },
          1,
        );
        const f = { graph: c.graph, indexes: buildGraphIndexes(c.graph), scenario };
        compared += expectEquivalent(f, stress, c.originId, c.destinationId);
      }),
      { numRuns: 200 },
    );
    expect(compared).toBeGreaterThan(50);
  });
});

// ---------------------------------------------------------------------------
// Real-graph fixtures (skipped when the audited asset is not available locally)
// ---------------------------------------------------------------------------

const RECORDS_PATH = resolve(process.cwd(), "public", "graph-compact.records.json");
const MANIFEST_PATH = resolve(process.cwd(), "public", "graph-compact.manifest.json");
const REAL_GRAPH_AVAILABLE = existsSync(RECORDS_PATH) && existsSync(MANIFEST_PATH);
const describeReal = REAL_GRAPH_AVAILABLE ? describe : describe.skip;

describeReal(
  REAL_GRAPH_AVAILABLE
    ? "real graph (helene-peak, 3471362460 -> 169659519)"
    : "real graph SKIPPED: public/graph-compact.records.json or manifest not available locally",
  () => {
    const ORIGIN = 3471362460;
    const DESTINATION = 169659519;
    let snapshot: GraphSnapshot;
    let scenario: ScenarioOverlay;
    let routing: RoutingEngine;
    let indexes: ReturnType<typeof buildGraphIndexes>;
    let out: ReturnType<typeof computeChokepointsAndImpacts>;

    beforeAll(() => {
      const records = JSON.parse(readFileSync(RECORDS_PATH, "utf8"));
      const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
      const built = buildRealGraphSnapshot(records, manifest);
      if (!built.ok) throw new Error("graph asset failed snapshot validation");
      snapshot = built.snapshot;
      indexes = buildGraphIndexes(snapshot);
      scenario = classifyScenario(snapshot, scenarioInputForPreset("helene-peak"), 1);
      routing = createRoutingEngine(indexes);
      out = computeChokepointsAndImpacts({
        snapshot,
        routing,
        scenario,
        stress: createInitialStressOverlay(),
        originId: ORIGIN,
        destinationId: DESTINATION,
      });
    });

    it("labels the loop-corridor intersection 169723693 as a +1630.09 m detour that is not an articulation candidate", () => {
      expect(out.impacts.complete).toBe(true);
      expect(out.chokepoints.candidates.some((c) => c.intersectionId === 169723693)).toBe(false);
      const impact = out.impacts.impacts.find((i) => i.candidateId === 169723693)!;
      expect(impact.label).toBe("detour");
      expect(impact.distanceDeltaM).toBeCloseTo(1630.09, 2);
      expect(impact.currentDistanceM).toBeCloseTo(11822.48, 2);
      expect(impact.detachedCount).toBe(0);
      expect(impact.reason).toBeNull();
    });

    it("labels the global articulation point 169596451 as a hard_cut detaching 19 intersections", () => {
      const candidate = out.chokepoints.candidates.find((c) => c.intersectionId === 169596451)!;
      expect(candidate.detachedCount).toBe(19);
      const impact = out.impacts.impacts.find((i) => i.candidateId === 169596451)!;
      expect(impact).toMatchObject({
        label: "hard_cut",
        detachedCount: 19,
        reason: "candidate-closure",
        replacementDistanceM: null,
        distanceDeltaM: null,
      });
    });

    it("is unavailable without endpoints and agrees with a literal probe on a deterministic sample", () => {
      const none = computeChokepointsAndImpacts({
        snapshot,
        routing,
        scenario,
        stress: createInitialStressOverlay(),
        originId: null,
        destinationId: null,
      });
      expect(none.impacts.complete).toBe(false);
      expect(none.impacts.impacts[0]).toMatchObject({ label: "unavailable", reason: "no-current-flood-safe-route" });

      // Both fixtures plus every ~250th impact (on-route and off-route members) against a real blocked search.
      const sample = out.impacts.impacts.filter((i, index) => i.candidateId === 169723693 || i.candidateId === 169596451 || index % 250 === 0);
      expect(sample.length).toBeGreaterThan(10);
      const stress = createInitialStressOverlay();
      for (const impact of sample) {
        const probe = routing.computeRoute(
          { originId: ORIGIN, destinationId: DESTINATION, scenario, stress, blockedIntersectionId: impact.candidateId },
          "flood-safe",
        );
        if (isNoRouteResult(probe)) {
          expect(impact.label, `candidate ${impact.candidateId}`).toBe("hard_cut");
        } else {
          expect(impact.replacementDistanceM, `candidate ${impact.candidateId}`).toBeCloseTo(probe.totalDistanceM, 6);
        }
      }
    });
  },
);
