/**
 * Composite activity unit tests (task 2.2): composite road/node filtering,
 * flooded-and-disabled overlap, self-loops, parallel ROAD ordinals, and
 * incident-road exclusion.
 *
 * Requirements 4.3, 4.6, 5.2, 5.3, 5.4, 18.1.
 */
import { describe, expect, it } from "vitest";

import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { IntersectionId, RoadRecord, RoadStatus } from "../../src/data/graphTypes";
import {
  incidentRoadOrdinals,
  isCompositeIntersectionActive,
  isCompositeRoadActive,
} from "../../src/scenario/classifyScenario";
import type { CompositeActivity } from "../../src/scenario/classifyScenario";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import type { NodeState, ScenarioOverlay, StressOverlay } from "../../src/scenario/scenarioTypes";
import { createStressController } from "../../src/scenario/stressController";
import { buildGraphSnapshot, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";

/*
 * Graph (ids 1..7):
 *   ord 0: 1 -> 2 (parallel pair)      ord 1: 1 -> 2
 *   ord 2: 2 -> 3                      ord 3: 3 -> 3 (self-loop)
 *   ord 4: 3 -> 4                      ord 5: 4 -> 5
 *   ord 6: 6 -> 7 (isolated from the rest)
 *   ord 7: 2 -> 1 (reverse of the parallel pair)
 * Node 4 is flooded in the scenario; road ordinal 5 is submerged.
 */
const roads: RoadRecord[] = [
  makeRoad(0, 1, 2, 10),
  makeRoad(1, 1, 2, 12),
  makeRoad(2, 2, 3, 5),
  makeRoad(3, 3, 3, 1),
  makeRoad(4, 3, 4, 5),
  makeRoad(5, 4, 5, 5),
  makeRoad(6, 6, 7, 5),
  makeRoad(7, 2, 1, 10),
];
const snapshot = buildGraphSnapshot({
  intersections: [1, 2, 3, 4, 5, 6, 7].map((id) => makeIntersection(id)),
  gauges: [],
  roads,
  floods: [],
});
const indexes = buildGraphIndexes(snapshot);
const controller = createStressController(indexes);
const roadByOrdinal = new Map(roads.map((road) => [road.ordinal, road]));

function scenario(flooded: readonly IntersectionId[], submerged: readonly number[]): ScenarioOverlay {
  const nodeState = new Map<IntersectionId, NodeState>(
    snapshot.intersections.map((node) => [node.id, flooded.includes(node.id) ? "flooded" : "active"]),
  );
  const roadState = new Map<number, RoadStatus>(
    roads.map((road) => [road.ordinal, submerged.includes(road.ordinal) ? "submerged" : "dry"]),
  );
  return {
    revision: 1,
    input: { severity: 50, presetId: "custom", nodeIntensity: 1, roadIntensity: 1 },
    nodeState,
    roadState,
    floodedIntersectionIds: [...flooded].sort((a, b) => a - b),
    submergedRoadOrdinals: [...submerged].sort((a, b) => a - b),
  };
}

function stress(...ids: IntersectionId[]): StressOverlay {
  let overlay = controller.createInitialOverlay();
  for (const id of ids) overlay = controller.disable(overlay, id).overlay;
  return overlay;
}

function activity(flooded: readonly IntersectionId[], submerged: readonly number[], ...disabled: IntersectionId[]): CompositeActivity {
  return { scenario: scenario(flooded, submerged), stress: stress(...disabled) };
}

function activeRoadOrdinals(a: CompositeActivity): number[] {
  return roads.filter((road) => isCompositeRoadActive(a, road)).map((road) => road.ordinal);
}

describe("isCompositeIntersectionActive", () => {
  it("is active when neither flooded nor disabled", () => {
    const a = activity([4], [], 2);
    expect(isCompositeIntersectionActive(a, 1)).toBe(true);
    expect(isCompositeIntersectionActive(a, 3)).toBe(true);
  });

  it("is inactive when flooded only", () => {
    const a = activity([4], []);
    expect(isCompositeIntersectionActive(a, 4)).toBe(false);
  });

  it("is inactive when disabled only, with the scenario node still active", () => {
    const a = activity([4], [], 2);
    expect(a.scenario.nodeState.get(2)).toBe("active");
    expect(isCompositeIntersectionActive(a, 2)).toBe(false);
  });

  it("is inactive when both flooded and disabled (overlap), and stays inactive if either source clears", () => {
    const both = activity([4], [], 4);
    expect(isCompositeIntersectionActive(both, 4)).toBe(false);

    // Restoring the closure leaves it inactive because the flood remains.
    const restored: CompositeActivity = { scenario: both.scenario, stress: controller.restore(both.stress, 4).overlay };
    expect(restored.stress.disabledIntersectionSet.has(4)).toBe(false);
    expect(isCompositeIntersectionActive(restored, 4)).toBe(false);

    // Clearing the flood leaves it inactive because the closure remains.
    const unflooded: CompositeActivity = { scenario: scenario([], []), stress: both.stress };
    expect(isCompositeIntersectionActive(unflooded, 4)).toBe(false);
  });

  it("treats an id absent from the scenario as active unless disabled", () => {
    const a = activity([], []);
    expect(isCompositeIntersectionActive(a, 999)).toBe(true);
  });

  it("is all-active with no flooding and no closures", () => {
    const a = activity([], []);
    expect(snapshot.intersections.every((node) => isCompositeIntersectionActive(a, node.id))).toBe(true);
  });
});

describe("isCompositeRoadActive", () => {
  it("keeps every road active with no flooding, submersion, or closures", () => {
    expect(activeRoadOrdinals(activity([], []))).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("excludes a submerged road even when both endpoints are active", () => {
    const a = activity([], [2]);
    expect(isCompositeRoadActive(a, roadByOrdinal.get(2)!)).toBe(false);
    expect(activeRoadOrdinals(a)).toEqual([0, 1, 3, 4, 5, 6, 7]);
  });

  it("does not exclude frontier or dry roads", () => {
    const a = activity([], []);
    const frontierRoad: RoadRecord = { ...roadByOrdinal.get(2)!, status: "frontier" };
    const scenarioWithFrontier: ScenarioOverlay = {
      ...a.scenario,
      roadState: new Map<number, RoadStatus>([...a.scenario.roadState, [2, "frontier"]]),
    };
    expect(isCompositeRoadActive({ ...a, scenario: scenarioWithFrontier }, frontierRoad)).toBe(true);
    expect(isCompositeRoadActive(a, roadByOrdinal.get(2)!)).toBe(true);
  });

  it("excludes every road incident to a disabled intersection, in either direction", () => {
    const a = activity([], [], 2);
    // Node 2 touches ordinals 0, 1, 2, and 7.
    expect(activeRoadOrdinals(a)).toEqual([3, 4, 5, 6]);
  });

  it("excludes a road whose only inactive endpoint is flooded in the scenario", () => {
    const a = activity([4], []);
    // Node 4 touches ordinals 4 and 5.
    expect(activeRoadOrdinals(a)).toEqual([0, 1, 2, 3, 6, 7]);
  });

  it("never marks a road active when either endpoint is composite-inactive", () => {
    const a = activity([4], [6], 1, 3);
    for (const road of roads) {
      if (isCompositeRoadActive(a, road)) {
        expect(isCompositeIntersectionActive(a, road.fromId)).toBe(true);
        expect(isCompositeIntersectionActive(a, road.toId)).toBe(true);
        expect(a.scenario.roadState.get(road.ordinal)).not.toBe("submerged");
      }
    }
    expect(activeRoadOrdinals(a)).toEqual([]);
  });

  it("combines a submerged road with disabled nodes without double counting", () => {
    const a = activity([], [6], 3);
    // Node 3 touches ordinals 2, 3, 4; ordinal 6 is submerged.
    expect(activeRoadOrdinals(a)).toEqual([0, 1, 5, 7]);
  });

  it("excludes a self-loop when its single node is disabled", () => {
    const a = activity([], [], 3);
    expect(isCompositeRoadActive(a, roadByOrdinal.get(3)!)).toBe(false);
  });

  it("excludes a self-loop when its single node is flooded", () => {
    const a = activity([3], []);
    expect(isCompositeRoadActive(a, roadByOrdinal.get(3)!)).toBe(false);
  });

  it("keeps a self-loop active when its node is untouched", () => {
    const a = activity([4], [], 1);
    expect(isCompositeRoadActive(a, roadByOrdinal.get(3)!)).toBe(true);
  });

  it("evaluates parallel roads independently by ROAD ordinal", () => {
    // Submerging only ordinal 0 leaves its parallel twin (ordinal 1) active.
    const a = activity([], [0]);
    expect(isCompositeRoadActive(a, roadByOrdinal.get(0)!)).toBe(false);
    expect(isCompositeRoadActive(a, roadByOrdinal.get(1)!)).toBe(true);
  });

  it("excludes both parallel roads when a shared endpoint is disabled", () => {
    const a = activity([], [], 1);
    expect(isCompositeRoadActive(a, roadByOrdinal.get(0)!)).toBe(false);
    expect(isCompositeRoadActive(a, roadByOrdinal.get(1)!)).toBe(false);
  });

  it("does not change scenario node or road state", () => {
    const a = activity([4], [5], 2, 4);
    const nodeBefore = [...a.scenario.nodeState];
    const roadBefore = [...a.scenario.roadState];
    activeRoadOrdinals(a);
    snapshot.intersections.forEach((node) => isCompositeIntersectionActive(a, node.id));
    expect([...a.scenario.nodeState]).toEqual(nodeBefore);
    expect([...a.scenario.roadState]).toEqual(roadBefore);
    expect(a.scenario.floodedIntersectionIds).toEqual([4]);
    expect(a.scenario.submergedRoadOrdinals).toEqual([5]);
  });

  it("works with an overlay produced by classifyScenario", () => {
    const classified = classifyScenario(
      snapshot,
      { severity: 100, presetId: "custom", nodeIntensity: 1, roadIntensity: 1 },
      1,
    );
    const a: CompositeActivity = { scenario: classified, stress: stress(6) };
    // Nothing in this fixture is exposed, so the scenario floods nothing.
    expect(classified.floodedIntersectionIds).toEqual([]);
    expect(isCompositeIntersectionActive(a, 6)).toBe(false);
    expect(isCompositeRoadActive(a, roadByOrdinal.get(6)!)).toBe(false);
    expect(isCompositeRoadActive(a, roadByOrdinal.get(0)!)).toBe(true);
  });
});

describe("incidentRoadOrdinals", () => {
  it("is empty when nothing is disabled", () => {
    expect(incidentRoadOrdinals(activity([4], [5]), indexes)).toEqual([]);
  });

  it("lists every incident ordinal, ascending, including both directions", () => {
    expect(incidentRoadOrdinals(activity([], [], 2), indexes)).toEqual([0, 1, 2, 7]);
  });

  it("lists parallel ROAD ordinals separately", () => {
    const ordinals = incidentRoadOrdinals(activity([], [], 1), indexes);
    expect(ordinals).toEqual([0, 1, 7]);
  });

  it("counts a self-loop once", () => {
    const ordinals = incidentRoadOrdinals(activity([], [], 3), indexes);
    expect(ordinals).toEqual([2, 3, 4]);
    expect(ordinals.filter((value) => value === 3)).toHaveLength(1);
  });

  it("deduplicates a road shared by two disabled endpoints", () => {
    // Ordinals 0, 1, 7 join nodes 1 and 2 and must each appear once.
    expect(incidentRoadOrdinals(activity([], [], 1, 2), indexes)).toEqual([0, 1, 2, 7]);
  });

  it("is ascending regardless of closure order", () => {
    expect(incidentRoadOrdinals(activity([], [], 6, 4, 1), indexes)).toEqual([0, 1, 4, 5, 6, 7]);
    expect(incidentRoadOrdinals(activity([], [], 1, 4, 6), indexes)).toEqual([0, 1, 4, 5, 6, 7]);
  });

  it("includes incident roads of a node that is also flooded (overlap)", () => {
    expect(incidentRoadOrdinals(activity([4], [], 4), indexes)).toEqual([4, 5]);
  });

  it("ignores a flooded node that is not disabled", () => {
    expect(incidentRoadOrdinals(activity([4], []), indexes)).toEqual([]);
  });

  it("agrees with isCompositeRoadActive: incident roads are exactly the closure-excluded roads", () => {
    for (const disabled of [[2], [3], [1, 6], [1, 2, 3, 4, 5, 6, 7]] as const) {
      const a = activity([], [], ...disabled);
      const incident = new Set(incidentRoadOrdinals(a, indexes));
      for (const road of roads) {
        expect(incident.has(road.ordinal)).toBe(!isCompositeRoadActive(a, road));
      }
    }
  });

  it("returns a frozen list and skips disabled ids that have no index entry", () => {
    const a: CompositeActivity = { scenario: scenario([], []), stress: stress(2) };
    const result = incidentRoadOrdinals(a, indexes);
    expect(Object.isFrozen(result)).toBe(true);
    const sparse = { incidentRoadsByIntersection: new Map<IntersectionId, readonly RoadRecord[]>() };
    expect(incidentRoadOrdinals(a, sparse)).toEqual([]);
  });
});
