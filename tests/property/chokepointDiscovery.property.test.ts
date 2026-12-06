/**
 * Property 6: Tarjan discovery is deterministic and reference-equivalent
 * (floodline-stress-testing, task 4.4).
 *
 * For bounded multigraphs (self-loops, parallel and reverse roads, isolated
 * nodes, several weak components) with a flood scenario and a disabled set
 * that overlaps flooded intersections, `discoverChokepoints` agrees with the
 * bounded brute-force reference (`referenceArticulationAnalysis`) on the LCC,
 * candidate IDs, detached counts, percentages, and sorted rank keys, and its
 * output does not depend on intersection, road, or parallel-edge order.
 *
 * **Validates: Requirements 14.1, 14.2, 14.3, 14.4, 18.3, 18.4**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { discoverChokepoints } from "../../src/analysis/chokepointDiscovery";
import type { ChokepointResult } from "../../src/analysis/chokepointDiscovery";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { GraphSnapshot, IntersectionId } from "../../src/data/graphTypes";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import type { CompositeActivity } from "../../src/scenario/classifyScenario";
import type { StressOverlay } from "../../src/scenario/scenarioTypes";
import { createInitialStressOverlay, createStressController } from "../../src/scenario/stressController";
import {
  buildGraphSnapshot,
  makeRoad,
  multigraphSnapshotArbitrary,
  permutedSnapshotArbitrary,
  permuteSnapshotRecords,
  seededPermutation,
} from "../../src/testFixtures/graphGenerators";
import {
  FIXTURE_SCENARIO_REVISION,
  stressFixtureCaseArbitrary,
  validScenarioInputArbitrary,
} from "../../src/testFixtures/scenarioGenerators";
import {
  compositeActiveRoads,
  firstArticulationMismatch,
  floodlinePropertyComment,
  floodlinePropertyConfig,
  isCompositeNodeActive,
  referenceArticulationAnalysis,
} from "./propertyTestHelpers";
import type { ReferenceArticulationResult } from "./propertyTestHelpers";

/** Real stress overlay for `disabledIds` through the production controller. */
function stressOverlayFor(graph: GraphSnapshot, disabledIds: readonly IntersectionId[]): StressOverlay {
  const controller = createStressController(buildGraphIndexes(graph));
  let overlay = createInitialStressOverlay();
  for (const id of disabledIds) {
    const transition = controller.disable(overlay, id);
    expect(transition.status).toBe("applied");
    overlay = transition.overlay;
  }
  return overlay;
}

function referenceFor(graph: GraphSnapshot, activity: CompositeActivity): ReferenceArticulationResult {
  const disabled = activity.stress.disabledIntersectionSet;
  return referenceArticulationAnalysis(graph, {
    isNodeActive: (id) => isCompositeNodeActive(activity.scenario, disabled, id),
    roadFilter: compositeActiveRoads(activity.scenario, disabled),
  });
}

/** Asserts `result` equals the reference: LCC, candidate IDs, counts, percentages, rank keys, empty reason. */
function expectReferenceEquivalent(
  result: ChokepointResult,
  reference: ReferenceArticulationResult,
  activity: CompositeActivity,
): void {
  expect(result.lccSize).toBe(reference.lccSize);
  expect(result.lccId).toBe(reference.rootId === null ? null : String(reference.rootId));
  expect(firstArticulationMismatch(reference.candidates, result.candidates)).toBeNull();

  if (reference.emptyReason === null) {
    expect(result.status).toBe("available");
    expect(result.reason).toBeNull();
  } else {
    expect(result.status).toBe("empty");
    expect(result.reason).toBe(reference.emptyReason === "no-active-lcc" ? "no-active-lcc" : "no-articulation-candidates");
  }

  // Sorted by rank key; percentages in [0, 100]; revisions stamped everywhere.
  for (let index = 0; index < result.candidates.length; index += 1) {
    const candidate = result.candidates[index]!;
    expect(candidate.detachedPercentage).toBeGreaterThan(0);
    expect(candidate.detachedPercentage).toBeLessThanOrEqual(100);
    expect(candidate.scenarioRevision).toBe(activity.scenario.revision);
    expect(candidate.stressRevision).toBe(activity.stress.revision);
    const previous = result.candidates[index - 1];
    if (previous !== undefined) {
      const keyOrder = previous.rankKey[0] - candidate.rankKey[0] || previous.rankKey[1] - candidate.rankKey[1];
      expect(keyOrder).toBeLessThan(0);
    }
  }
  expect(result.key.scenarioRevision).toBe(activity.scenario.revision);
  expect(result.key.stressRevision).toBe(activity.stress.revision);
}

describe("Property 6: Tarjan discovery is deterministic and reference-equivalent", () => {
  // Feature: floodline-stress-testing, Property 6: Tarjan discovery is deterministic and reference-equivalent
  it("matches the brute-force reference on composite activity with flooded-and-disabled overlap", () => {
    expect(floodlinePropertyComment(6)).toContain("Property 6");
    fc.assert(
      fc.property(stressFixtureCaseArbitrary(), (fixture) => {
        const stress = stressOverlayFor(fixture.graph, fixture.disabledIds);
        const activity: CompositeActivity = { scenario: fixture.overlay, stress };
        const result = discoverChokepoints(fixture.graph, activity);
        expectReferenceEquivalent(result, referenceFor(fixture.graph, activity), activity);
      }),
      floodlinePropertyConfig(6),
    );
  });

  // Feature: floodline-stress-testing, Property 6: Tarjan discovery is deterministic and reference-equivalent
  it("is identical for permuted and reversed intersection, road, and parallel-edge order", () => {
    const caseArbitrary = fc
      .tuple(
        permutedSnapshotArbitrary(multigraphSnapshotArbitrary()),
        validScenarioInputArbitrary,
        fc.array(fc.nat(10_000), { maxLength: 8 }),
      )
      .map(([permutedCase, scenario, picks]) => {
        const ids = permutedCase.original.intersections.map((node) => node.id).sort((a, b) => a - b);
        const disabledIds = [...new Set(picks.map((raw) => ids[raw % ids.length] as IntersectionId))].sort((a, b) => a - b);
        return { ...permutedCase, scenario, disabledIds };
      });

    fc.assert(
      fc.property(caseArbitrary, ({ original, permuted, reversed, scenario, disabledIds }) => {
        // One overlay for all orderings: it is keyed by intersection ID and road ordinal, not by position.
        const overlay = classifyScenario(original, scenario, FIXTURE_SCENARIO_REVISION);
        const stress = stressOverlayFor(original, disabledIds);
        const activity: CompositeActivity = { scenario: overlay, stress };

        const base = discoverChokepoints(original, activity);
        expectReferenceEquivalent(base, referenceFor(original, activity), activity);

        for (const variant of [permuted, reversed]) {
          const other = discoverChokepoints(variant, activity);
          expect(other).toEqual(base);
          expectReferenceEquivalent(other, referenceFor(variant, activity), activity);
        }
      }),
      floodlinePropertyConfig(6),
    );
  });

  // Feature: floodline-stress-testing, Property 6: Tarjan discovery is deterministic and reference-equivalent
  it("ignores additional parallel roads and self-loops, and the order they are inserted in", () => {
    fc.assert(
      fc.property(stressFixtureCaseArbitrary(), fc.integer({ min: 0, max: 2 ** 31 - 1 }), (fixture, seed) => {
        const stress = stressOverlayFor(fixture.graph, fixture.disabledIds);
        const activity: CompositeActivity = { scenario: fixture.overlay, stress };
        const base = discoverChokepoints(fixture.graph, activity);

        // A fresh-ordinal parallel copy of every road (same endpoints, so the same
        // undirected adjacency) and a self-loop per intersection.
        // Copies take new ordinals, which the scenario overlay does not list, so they
        // are `dry`; they can only add edges between the same endpoints.
        const nextOrdinal = fixture.graph.roads.reduce((max, road) => Math.max(max, road.ordinal), -1) + 1;
        const extras = [
          ...fixture.graph.roads.map((road, index) =>
            makeRoad(nextOrdinal + index, road.fromId, road.toId, road.length_m, "dry"),
          ),
          ...fixture.graph.intersections.map((node, index) =>
            makeRoad(nextOrdinal + fixture.graph.roads.length + index, node.id, node.id, 1, "dry"),
          ),
        ];
        const roads = [...fixture.graph.roads, ...extras];
        const order = seededPermutation(roads.length, seed);
        const augmented = buildGraphSnapshot({
          intersections: fixture.graph.intersections,
          gauges: fixture.graph.gauges,
          roads: order.map((index) => roads[index]!),
          floods: fixture.graph.floods,
        });

        const result = discoverChokepoints(augmented, activity);
        // A parallel copy of a submerged road is dry and active, so it can legitimately
        // reconnect the graph: the oracle is the reference on the augmented graph.
        expectReferenceEquivalent(result, referenceFor(augmented, activity), activity);
        if (fixture.overlay.submergedRoadOrdinals.length === 0) {
          // No road was inactive for flood reasons: parallel copies and self-loops add no connectivity.
          expect(result.candidates).toEqual(base.candidates);
          expect(result.lccId).toBe(base.lccId);
        }

        // The same augmented graph, reordered again, gives the identical result.
        const shuffled = permuteSnapshotRecords(augmented, seed + 17);
        expect(discoverChokepoints(shuffled, activity)).toEqual(result);
      }),
      floodlinePropertyConfig(6),
    );
  });
});
