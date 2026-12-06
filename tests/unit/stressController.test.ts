/**
 * Stress controller unit tests (task 2.2): validation, immutable set identity,
 * sorted IDs, duplicate/no-op operations, restore-all, unknown and invalid IDs.
 *
 * Requirements 4.4, 4.5, 4.6, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 18.1.
 */
import { describe, expect, it } from "vitest";

import { buildGraphIndexes } from "../../src/data/graphIndexes";
import { createStressController, createInitialStressOverlay } from "../../src/scenario/stressController";
import * as scenarioController from "../../src/scenario/scenarioController";
import type { StressOverlay } from "../../src/scenario/scenarioTypes";
import {
  buildGraphSnapshot,
  makeIntersection,
  makeRoad,
} from "../../src/testFixtures/graphGenerators";

const graph = buildGraphIndexes(
  buildGraphSnapshot({
    intersections: [10, 20, 30, 40, 50].map((id) => makeIntersection(id)),
    gauges: [],
    roads: [makeRoad(0, 10, 20, 5), makeRoad(1, 20, 30, 5)],
    floods: [],
  }),
);
const controller = createStressController(graph);

function applyDisable(overlay: StressOverlay, id: unknown): StressOverlay {
  const transition = controller.disable(overlay, id);
  expect(transition.status).toBe("applied");
  return transition.overlay;
}

describe("initial stress overlay", () => {
  it("is revision 0 with no closures and is frozen", () => {
    const overlay = controller.createInitialOverlay();
    expect(overlay.revision).toBe(0);
    expect(overlay.disabledIntersectionIds).toEqual([]);
    expect(overlay.disabledIntersectionSet.size).toBe(0);
    expect(Object.isFrozen(overlay)).toBe(true);
    expect(Object.isFrozen(overlay.disabledIntersectionIds)).toBe(true);
    expect(Object.isFrozen(overlay.disabledIntersectionSet)).toBe(true);
  });

  it("creates a fresh, independent overlay each time (fresh graph session starts at zero)", () => {
    const a = createInitialStressOverlay();
    const b = createInitialStressOverlay();
    expect(a).not.toBe(b);
    expect(a).toEqual(b);
    const advanced = applyDisable(a, 10);
    expect(createInitialStressOverlay().revision).toBe(0);
    expect(advanced.revision).toBe(1);
  });

  it("re-exports the public boundary from scenarioController", () => {
    expect(scenarioController.createStressController).toBe(createStressController);
    expect(scenarioController.createInitialStressOverlay).toBe(createInitialStressOverlay);
  });
});

describe("disable", () => {
  it("applies a valid closure with exactly one revision increment and a new overlay", () => {
    const initial = controller.createInitialOverlay();
    const transition = controller.disable(initial, 30);
    expect(transition.status).toBe("applied");
    expect(transition.error).toBeNull();
    expect(transition.overlay).not.toBe(initial);
    expect(transition.overlay.revision).toBe(1);
    expect(transition.overlay.disabledIntersectionIds).toEqual([30]);
    expect(transition.overlay.disabledIntersectionSet.has(30)).toBe(true);
  });

  it("does not alter the input overlay", () => {
    const initial = controller.createInitialOverlay();
    controller.disable(initial, 30);
    expect(initial.revision).toBe(0);
    expect(initial.disabledIntersectionIds).toEqual([]);
    expect(initial.disabledIntersectionSet.size).toBe(0);
  });

  it("keeps IDs sorted ascending and deduplicated regardless of closure order", () => {
    let overlay = controller.createInitialOverlay();
    for (const id of [40, 10, 50, 20]) overlay = applyDisable(overlay, id);
    expect(overlay.disabledIntersectionIds).toEqual([10, 20, 40, 50]);
    expect([...overlay.disabledIntersectionSet].sort((a, b) => a - b)).toEqual([10, 20, 40, 50]);
    expect(overlay.disabledIntersectionSet.size).toBe(overlay.disabledIntersectionIds.length);
    expect(overlay.revision).toBe(4);
  });

  it("produces the same ID list for any closure order", () => {
    const build = (order: number[]): readonly number[] =>
      order.reduce<StressOverlay>((acc, id) => applyDisable(acc, id), controller.createInitialOverlay())
        .disabledIntersectionIds;
    expect(build([10, 30, 50])).toEqual(build([50, 10, 30]));
    expect(build([10, 30, 50])).toEqual(build([30, 50, 10]));
  });

  it("treats a duplicate disable as a no-op that returns the identical overlay", () => {
    const once = applyDisable(controller.createInitialOverlay(), 20);
    const transition = controller.disable(once, 20);
    expect(transition.status).toBe("unchanged");
    expect(transition.overlay).toBe(once);
    expect(transition.overlay.revision).toBe(1);
    expect(transition.error?.code).toBe("ALREADY_DISABLED");
    expect(transition.error?.intersectionId).toBe(20);
  });
});

describe("restore", () => {
  it("re-enables one closure with exactly one revision increment", () => {
    const closed = [10, 20, 30].reduce<StressOverlay>((acc, id) => applyDisable(acc, id), controller.createInitialOverlay());
    const transition = controller.restore(closed, 20);
    expect(transition.status).toBe("applied");
    expect(transition.error).toBeNull();
    expect(transition.overlay).not.toBe(closed);
    expect(transition.overlay.revision).toBe(closed.revision + 1);
    expect(transition.overlay.disabledIntersectionIds).toEqual([10, 30]);
    expect(transition.overlay.disabledIntersectionSet.has(20)).toBe(false);
    // The prior overlay is untouched.
    expect(closed.disabledIntersectionIds).toEqual([10, 20, 30]);
  });

  it("treats restoring a not-disabled intersection as a no-op with the identical overlay", () => {
    const closed = applyDisable(controller.createInitialOverlay(), 10);
    const transition = controller.restore(closed, 20);
    expect(transition.status).toBe("unchanged");
    expect(transition.overlay).toBe(closed);
    expect(transition.overlay.revision).toBe(1);
    expect(transition.error?.code).toBe("NOT_DISABLED");
    expect(transition.error?.intersectionId).toBe(20);
  });

  it("treats a second restore of the same ID as a no-op", () => {
    const closed = applyDisable(controller.createInitialOverlay(), 10);
    const restored = controller.restore(closed, 10).overlay;
    const again = controller.restore(restored, 10);
    expect(again.status).toBe("unchanged");
    expect(again.overlay).toBe(restored);
    expect(again.error?.code).toBe("NOT_DISABLED");
  });
});

describe("restoreAll", () => {
  it("clears every closure with one revision increment", () => {
    const closed = [50, 10, 30].reduce<StressOverlay>((acc, id) => applyDisable(acc, id), controller.createInitialOverlay());
    const transition = controller.restoreAll(closed);
    expect(transition.status).toBe("applied");
    expect(transition.error).toBeNull();
    expect(transition.overlay.revision).toBe(closed.revision + 1);
    expect(transition.overlay.disabledIntersectionIds).toEqual([]);
    expect(transition.overlay.disabledIntersectionSet.size).toBe(0);
    expect(closed.disabledIntersectionIds).toEqual([10, 30, 50]);
  });

  it("is a no-op on an empty overlay and returns the identical overlay without an error", () => {
    const initial = controller.createInitialOverlay();
    const transition = controller.restoreAll(initial);
    expect(transition.status).toBe("unchanged");
    expect(transition.overlay).toBe(initial);
    expect(transition.overlay.revision).toBe(0);
    expect(transition.error).toBeNull();
  });

  it("is a no-op on a second call after clearing", () => {
    const closed = applyDisable(controller.createInitialOverlay(), 10);
    const cleared = controller.restoreAll(closed).overlay;
    const again = controller.restoreAll(cleared);
    expect(again.status).toBe("unchanged");
    expect(again.overlay).toBe(cleared);
    expect(cleared.revision).toBe(2);
  });
});

describe("unknown intersection IDs", () => {
  const unknownIds = [0, 11, 999, -1, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER];

  it.each(unknownIds)("rejects disable of safe but absent ID %s", (id) => {
    const overlay = applyDisable(controller.createInitialOverlay(), 10);
    const transition = controller.disable(overlay, id);
    expect(transition.status).toBe("rejected");
    expect(transition.overlay).toBe(overlay);
    expect(transition.error?.code).toBe("UNKNOWN_INTERSECTION");
    expect(transition.error?.intersectionId).toBe(id);
  });

  it.each(unknownIds)("rejects restore of safe but absent ID %s", (id) => {
    const overlay = applyDisable(controller.createInitialOverlay(), 10);
    const transition = controller.restore(overlay, id);
    expect(transition.status).toBe("rejected");
    expect(transition.overlay).toBe(overlay);
    expect(transition.error?.code).toBe("UNKNOWN_INTERSECTION");
  });
});

describe("invalid intersection IDs", () => {
  const invalidIds: unknown[] = [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    2 ** 53,
    "10",
    "",
    null,
    undefined,
    true,
    {},
    [10],
    10n,
    Symbol("id"),
  ];

  it.each(invalidIds.map((value) => [String(typeof value === "symbol" ? "symbol" : value), value] as const))(
    "rejects %s for disable and restore with the identical overlay",
    (_label, value) => {
      const overlay = applyDisable(controller.createInitialOverlay(), 10);
      for (const op of [controller.disable, controller.restore]) {
        const transition = op(overlay, value);
        expect(transition.status).toBe("rejected");
        expect(transition.overlay).toBe(overlay);
        expect(transition.overlay.revision).toBe(1);
        expect(transition.error?.code).toBe("INVALID_INTERSECTION_ID");
        expect(transition.error?.intersectionId).toBe(value);
        expect(typeof transition.error?.message).toBe("string");
      }
    },
  );

  it("never throws for a hostile value whose coercion throws", () => {
    const hostile = {
      toString() {
        throw new Error("boom");
      },
      valueOf() {
        throw new Error("boom");
      },
    };
    const overlay = controller.createInitialOverlay();
    expect(() => controller.disable(overlay, hostile)).not.toThrow();
    expect(controller.disable(overlay, hostile).error?.code).toBe("INVALID_INTERSECTION_ID");
  });
});

describe("immutable overlays", () => {
  it("throws on every lookup-set mutator", () => {
    const overlay = applyDisable(controller.createInitialOverlay(), 10);
    const set = overlay.disabledIntersectionSet as Set<number>;
    expect(() => set.add(20)).toThrow(TypeError);
    expect(() => set.delete(10)).toThrow(TypeError);
    expect(() => set.clear()).toThrow(TypeError);
    expect([...set]).toEqual([10]);
  });

  it("freezes the overlay and its ID list", () => {
    const overlay = applyDisable(controller.createInitialOverlay(), 10);
    expect(Object.isFrozen(overlay)).toBe(true);
    expect(Object.isFrozen(overlay.disabledIntersectionIds)).toBe(true);
    expect(() => (overlay.disabledIntersectionIds as number[]).push(20)).toThrow(TypeError);
    expect(() => {
      (overlay as { revision: number }).revision = 9;
    }).toThrow(TypeError);
  });

  it("gives each overlay its own set and list instances", () => {
    const first = applyDisable(controller.createInitialOverlay(), 10);
    const second = applyDisable(first, 20);
    expect(second.disabledIntersectionSet).not.toBe(first.disabledIntersectionSet);
    expect(second.disabledIntersectionIds).not.toBe(first.disabledIntersectionIds);
    expect([...first.disabledIntersectionSet]).toEqual([10]);
    expect(first.disabledIntersectionIds).toEqual([10]);
  });

  it("keeps the set and the ID list in agreement", () => {
    const overlay = [30, 10, 20].reduce<StressOverlay>((acc, id) => applyDisable(acc, id), controller.createInitialOverlay());
    expect([...overlay.disabledIntersectionSet]).toEqual([...overlay.disabledIntersectionIds]);
  });

  it("freezes transitions and their errors", () => {
    const overlay = controller.createInitialOverlay();
    const rejected = controller.disable(overlay, "x");
    expect(Object.isFrozen(rejected)).toBe(true);
    expect(Object.isFrozen(rejected.error)).toBe(true);
  });
});
