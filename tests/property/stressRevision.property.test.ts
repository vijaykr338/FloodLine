/**
 * Property 2: Stress mutation idempotence and revision discipline.
 *
 * For any valid stress overlay and audited intersection ID, applying the same
 * disable or restore operation twice changes the disabled set and increments
 * `Stress_Revision` exactly once. Duplicate disable and not-disabled restore
 * are `unchanged` (error `ALREADY_DISABLED` / `NOT_DISABLED`) and return the
 * identical overlay. Invalid and unknown IDs are `rejected` and also return
 * the identical overlay, with the revision untouched.
 *
 * **Validates: Requirements 4.4, 4.5, 6.2, 6.3, 15.1, 15.2**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { IntersectionId } from "../../src/data/graphTypes";
import { createStressController } from "../../src/scenario/stressController";
import type { StressOverlay, StressTransition } from "../../src/scenario/scenarioTypes";
import { stressFixtureCaseArbitrary, stressOperationArbitrary } from "../../src/testFixtures/scenarioGenerators";
import type { StressOperationFixture } from "../../src/testFixtures/scenarioGenerators";
import { floodlinePropertyConfig } from "./propertyTestHelpers";

const sameIds = (overlay: StressOverlay): number[] => [...overlay.disabledIntersectionIds];

/** Overlay invariants every transition result must keep. */
function expectWellFormed(overlay: StressOverlay): void {
  const ids = overlay.disabledIntersectionIds;
  expect(ids).toEqual([...new Set(ids)].sort((a, b) => a - b));
  expect(overlay.disabledIntersectionSet.size).toBe(ids.length);
  for (const id of ids) expect(overlay.disabledIntersectionSet.has(id)).toBe(true);
}

describe("Property 2: Stress mutation idempotence and revision discipline", () => {
  // Feature: floodline-stress-testing, Property 2: Stress mutation idempotence and revision discipline
  it("repeating a valid disable/restore changes the set and revision once; invalid and no-op mutations keep the overlay", () => {
    const caseArbitrary = stressFixtureCaseArbitrary({ invalidCoordinates: false }).chain((fixture) => {
      const ids = fixture.graph.intersections.map((node) => node.id);
      return fc.record({
        fixture: fc.constant(fixture),
        history: fc.array(stressOperationArbitrary(ids), { maxLength: 6 }),
        operation: stressOperationArbitrary(ids),
      });
    });

    fc.assert(
      fc.property(caseArbitrary, ({ fixture, history, operation }) => {
        const controller = createStressController(buildGraphIndexes(fixture.graph));

        // Reach an arbitrary valid overlay: seed closures, then random history (some of it no-ops or rejected).
        let overlay = controller.createInitialOverlay();
        let expectedRevision = 0;
        const applyTracked = (op: StressOperationFixture): StressTransition => {
          const transition = op.operation === "disable" ? controller.disable(overlay, op.id) : controller.restore(overlay, op.id);
          if (transition.status === "applied") expectedRevision += 1;
          overlay = transition.overlay;
          return transition;
        };
        for (const id of fixture.disabledIds) applyTracked({ operation: "disable", idKind: "known", id });
        for (const op of history) applyTracked(op);
        expect(overlay.revision).toBe(expectedRevision);
        expectWellFormed(overlay);

        const before = overlay;
        const beforeIds = sameIds(before);
        const { id } = operation;
        const run = (from: StressOverlay): StressTransition =>
          operation.operation === "disable" ? controller.disable(from, id) : controller.restore(from, id);

        const first = run(before);
        const second = run(first.overlay);
        expectWellFormed(first.overlay);
        expectWellFormed(second.overlay);

        if (operation.idKind === "known") {
          const wasDisabled = before.disabledIntersectionSet.has(id as IntersectionId);
          const wantsDisabled = operation.operation === "disable";
          const noOpCode = wantsDisabled ? "ALREADY_DISABLED" : "NOT_DISABLED";

          if (wasDisabled !== wantsDisabled) {
            // First application changes the set and bumps the revision exactly once.
            expect(first.status).toBe("applied");
            expect(first.error).toBeNull();
            expect(first.overlay).not.toBe(before);
            expect(first.overlay.revision).toBe(before.revision + 1);
            const expectedIds = wantsDisabled
              ? [...beforeIds, id as number].sort((a, b) => a - b)
              : beforeIds.filter((value) => value !== id);
            expect(sameIds(first.overlay)).toEqual(expectedIds);
          } else {
            // Already in the requested state: a valid no-op.
            expect(first.status).toBe("unchanged");
            expect(first.error?.code).toBe(noOpCode);
            expect(first.overlay).toBe(before);
          }

          // The repeat is always a no-op that returns the identical overlay.
          expect(second.status).toBe("unchanged");
          expect(second.error?.code).toBe(noOpCode);
          expect(second.error?.intersectionId).toBe(id);
          expect(second.overlay).toBe(first.overlay);

          // Net effect of two applications: the revision moved at most once.
          const moved = wasDisabled !== wantsDisabled ? 1 : 0;
          expect(second.overlay.revision).toBe(before.revision + moved);
          expect(second.overlay.disabledIntersectionSet.has(id as IntersectionId)).toBe(wantsDisabled);
        } else {
          const expectedCode =
            operation.idKind === "unknown" ||
            (typeof id === "number" && Number.isSafeInteger(id))
              ? "UNKNOWN_INTERSECTION"
              : "INVALID_INTERSECTION_ID";
          for (const transition of [first, second]) {
            expect(transition.status).toBe("rejected");
            expect(transition.error?.code).toBe(expectedCode);
            expect(transition.error?.intersectionId).toBe(id);
            expect(transition.overlay).toBe(before);
          }
          expect(second.overlay.revision).toBe(before.revision);
          expect(sameIds(second.overlay)).toEqual(beforeIds);
        }

        // Input overlay is never mutated.
        expect(sameIds(before)).toEqual(beforeIds);
      }),
      floodlinePropertyConfig(2),
    );
  });

  // Feature: floodline-stress-testing, Property 2: Stress mutation idempotence and revision discipline
  it("restoreAll twice clears the set and increments the revision once; on an empty overlay it is a no-op", () => {
    fc.assert(
      fc.property(
        stressFixtureCaseArbitrary({ invalidCoordinates: false }),
        (fixture) => {
          const controller = createStressController(buildGraphIndexes(fixture.graph));
          let overlay = controller.createInitialOverlay();
          for (const id of fixture.disabledIds) overlay = controller.disable(overlay, id).overlay;

          const first = controller.restoreAll(overlay);
          const second = controller.restoreAll(first.overlay);

          if (overlay.disabledIntersectionIds.length === 0) {
            expect(first.status).toBe("unchanged");
            expect(first.overlay).toBe(overlay);
          } else {
            expect(first.status).toBe("applied");
            expect(first.overlay.revision).toBe(overlay.revision + 1);
            expect(first.overlay.disabledIntersectionIds).toEqual([]);
          }
          expect(second.status).toBe("unchanged");
          expect(second.overlay).toBe(first.overlay);
        },
      ),
      floodlinePropertyConfig("2: restoreAll idempotence"),
    );
  });
});
