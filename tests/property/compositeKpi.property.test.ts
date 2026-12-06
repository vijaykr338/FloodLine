/**
 * Property 4: Composite component and KPI conservation
 * (floodline-stress-testing, task 3.4).
 *
 * For every bounded multigraph, scenario, and disabled set that overlaps
 * flooded intersections:
 * - composite component sizes sum to the composite-active intersection count;
 * - active + scenario-flooded + (disabled - disabledFlooded) = total, where the
 *   expected counts are derived here from the overlay and the disabled set
 *   (not from `accountIntersections`);
 * - the derived KPI fields equal those counts, for each stress input form
 *   (overlay + stress, `CompositeActivity`, precomputed components);
 * - fragmentation follows `1 - largest / active`, and the component
 *   partition matches an independent reference with disabled nodes removed;
 * - without stress, the disabled counts are 0 and the flood-only accounting
 *   still conserves the total.
 *
 * **Validates: Requirements 7.4, 7.5**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { computeActiveComponents } from "../../src/analysis/connectedComponents";
import { computeLiveKpis, computeLiveKpisWithRevisions } from "../../src/analysis/fragmentationKpis";
import type { LiveKpis } from "../../src/analysis/fragmentationKpis";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { IntersectionId } from "../../src/data/graphTypes";
import type { CompositeActivity } from "../../src/scenario/classifyScenario";
import type { StressOverlay } from "../../src/scenario/scenarioTypes";
import { createInitialStressOverlay, createStressController } from "../../src/scenario/stressController";
import { disabledOverlapCaseArbitrary, stressFixtureCaseArbitrary } from "../../src/testFixtures/scenarioGenerators";
import type { StressFixtureCase } from "../../src/testFixtures/scenarioGenerators";
import {
  approxEqual,
  componentPartition,
  floodlinePropertyComment,
  floodlinePropertyConfig,
  referenceFragmentationIndex,
  referenceWeakComponents,
} from "./propertyTestHelpers";
import type { OverlayNodeState, ScenarioOverlayLike } from "./propertyTestHelpers";

/** Builds the real stress overlay for the fixture's disabled IDs via the production controller. */
function stressOverlayFor(fixture: Pick<StressFixtureCase, "graph" | "disabledIds">): StressOverlay {
  const controller = createStressController(buildGraphIndexes(fixture.graph));
  let overlay = createInitialStressOverlay();
  for (const id of fixture.disabledIds) {
    const transition = controller.disable(overlay, id);
    expect(transition.status).toBe("applied");
    overlay = transition.overlay;
  }
  return overlay;
}

interface ExpectedCounts {
  readonly total: number;
  readonly active: number;
  readonly scenarioFlooded: number;
  readonly disabled: number;
  readonly disabledFlooded: number;
  readonly disabledOnly: number;
}

/** Independent oracle: counts straight from the overlay's flooded IDs and the disabled ID list. */
function expectedCounts(fixture: StressFixtureCase, disabledIds: readonly IntersectionId[]): ExpectedCounts {
  const flooded = new Set<IntersectionId>(fixture.overlay.floodedIntersectionIds);
  const disabled = new Set<IntersectionId>(disabledIds);
  const ids = fixture.graph.intersections.map((node) => node.id);
  const total = ids.length;
  const scenarioFlooded = ids.filter((id) => flooded.has(id)).length;
  const disabledCount = ids.filter((id) => disabled.has(id)).length;
  const disabledFlooded = ids.filter((id) => disabled.has(id) && flooded.has(id)).length;
  const active = ids.filter((id) => !disabled.has(id) && !flooded.has(id)).length;
  return {
    total,
    active,
    scenarioFlooded,
    disabled: disabledCount,
    disabledFlooded,
    disabledOnly: disabledCount - disabledFlooded,
  };
}

function expectKpisMatch(kpis: LiveKpis, expected: ExpectedCounts, sizes: readonly number[]): void {
  expect(kpis.totalIntersections).toBe(expected.total);
  expect(kpis.activeIntersections).toBe(expected.active);
  expect(kpis.floodedIntersections).toBe(expected.scenarioFlooded);
  expect(kpis.disabledIntersections).toBe(expected.disabled);
  expect(kpis.disabledFloodedIntersections).toBe(expected.disabledFlooded);
  // Conservation: the disabled-and-flooded overlap is counted once.
  expect(kpis.activeIntersections + kpis.floodedIntersections + (kpis.disabledIntersections - kpis.disabledFloodedIntersections)).toBe(
    kpis.totalIntersections,
  );
  expect(kpis.activeComponentCount).toBe(sizes.length);
  expect(kpis.largestActiveComponentSize).toBe(sizes.length === 0 ? 0 : Math.max(...sizes));
  expect(kpis.fragmentationIndex).toBeGreaterThanOrEqual(0);
  expect(kpis.fragmentationIndex).toBeLessThanOrEqual(1);
  expect(
    approxEqual(kpis.fragmentationIndex, referenceFragmentationIndex(kpis.largestActiveComponentSize, expected.active)),
  ).toBe(true);
}

describe("Property 4: Composite component and KPI conservation", () => {
  // Feature: floodline-stress-testing, Property 4: Composite component and KPI conservation
  it("component sizes sum to composite-active intersections and match an independent partition", () => {
    expect(floodlinePropertyComment(4)).toContain("Property 4");
    let overlapCases = 0;
    fc.assert(
      fc.property(disabledOverlapCaseArbitrary(), (fixture) => {
        const stress = stressOverlayFor(fixture);
        const expected = expectedCounts(fixture, stress.disabledIntersectionIds);
        if (expected.disabledFlooded > 0) overlapCases += 1;

        const components = computeActiveComponents(fixture.graph, fixture.overlay, stress);
        const sizes = [...components.componentSizes.values()];
        const sizeSum = sizes.reduce((total, size) => total + size, 0);

        expect(sizeSum).toBe(expected.active);
        expect(components.activeIntersectionCount).toBe(expected.active);
        expect(components.componentCount).toBe(sizes.length);
        expect(components.largestComponentSize).toBe(sizes.length === 0 ? 0 : Math.max(...sizes));
        // Inactive = scenario-flooded plus disabled-only; the overlap is counted once.
        expect(components.floodedIntersectionCount).toBe(expected.scenarioFlooded + expected.disabledOnly);
        expect(sizeSum + expected.scenarioFlooded + expected.disabledOnly).toBe(expected.total);
        expect(components.componentIdByIntersection.size).toBe(expected.active);

        // Independent reference: disabled intersections removed like flooded ones.
        const disabled = new Set(stress.disabledIntersectionIds);
        const asRemoved: ScenarioOverlayLike = {
          roadState: fixture.overlay.roadState,
          nodeState: new Map<IntersectionId, OverlayNodeState>(
            fixture.graph.intersections.map((node) => [
              node.id,
              disabled.has(node.id) || fixture.overlay.nodeState.get(node.id) === "flooded" ? "flooded" : "active",
            ]),
          ),
        };
        const reference = referenceWeakComponents(fixture.graph, asRemoved);
        expect(reference.activeIntersectionCount).toBe(expected.active);
        expect(componentPartition(components.componentIdByIntersection)).toEqual(
          componentPartition(reference.componentIdByIntersection),
        );
      }),
      floodlinePropertyConfig(4),
    );
    // The generator must exercise the flooded-and-disabled overlap.
    expect(overlapCases).toBeGreaterThan(0);
  });

  // Feature: floodline-stress-testing, Property 4: Composite component and KPI conservation
  it("derived KPI fields equal the independent counts for every stress input form", () => {
    fc.assert(
      fc.property(stressFixtureCaseArbitrary(), (fixture) => {
        const stress = stressOverlayFor(fixture);
        const activity: CompositeActivity = { scenario: fixture.overlay, stress };
        const expected = expectedCounts(fixture, stress.disabledIntersectionIds);
        const components = computeActiveComponents(fixture.graph, activity);
        const sizes = [...components.componentSizes.values()];

        const forms = [
          computeLiveKpis(fixture.graph, fixture.overlay, undefined, stress),
          computeLiveKpis(fixture.graph, activity),
          computeLiveKpis(fixture.graph, activity, components),
          computeLiveKpis(fixture.graph, fixture.overlay, components, stress),
        ];
        for (const result of forms) {
          expect(result.status).toBe("available");
          if (result.status !== "available") return;
          expectKpisMatch(result.value, expected, sizes);
        }
        // All forms agree exactly.
        const [first, ...rest] = forms;
        for (const other of rest) expect(other).toEqual(first);

        // Revision stamping keeps the same values.
        const stamped = computeLiveKpisWithRevisions(fixture.graph, activity, components);
        expect(stamped.stressRevision).toBe(stress.revision);
        expect(stamped.scenarioRevision).toBe(fixture.overlay.revision);
        expect(stamped.kpis).toEqual(first);
      }),
      floodlinePropertyConfig(4),
    );
  });

  // Feature: floodline-stress-testing, Property 4: Composite component and KPI conservation
  it("without stress the disabled counts are 0 and flood-only counts conserve the total", () => {
    fc.assert(
      fc.property(disabledOverlapCaseArbitrary(), (fixture) => {
        const expected = expectedCounts(fixture, []);
        const components = computeActiveComponents(fixture.graph, fixture.overlay);
        const sizes = [...components.componentSizes.values()];
        const result = computeLiveKpis(fixture.graph, fixture.overlay);
        expect(result.status).toBe("available");
        if (result.status !== "available") return;
        expect(result.value.disabledIntersections).toBe(0);
        expect(result.value.disabledFloodedIntersections).toBe(0);
        expect(sizes.reduce((total, size) => total + size, 0) + expected.scenarioFlooded).toBe(expected.total);
        expectKpisMatch(result.value, expected, sizes);

        // An empty stress overlay changes nothing.
        const empty = computeLiveKpis(fixture.graph, fixture.overlay, undefined, createInitialStressOverlay());
        expect(empty).toEqual(result);
      }),
      floodlinePropertyConfig(4),
    );
  });

  // Feature: floodline-stress-testing, Property 4: Composite component and KPI conservation
  it("rejects components that do not conserve the composite total instead of repairing them", () => {
    fc.assert(
      fc.property(
        disabledOverlapCaseArbitrary().filter((fixture) => fixture.disabledOnlyIds.length > 0),
        (fixture) => {
          const stress = stressOverlayFor(fixture);
          // Flood-only components ignore the closures, so they cannot account for disabled-only intersections.
          const floodOnly = computeActiveComponents(fixture.graph, fixture.overlay);
          const result = computeLiveKpis(fixture.graph, fixture.overlay, floodOnly, stress);
          expect(result.status).toBe("unavailable");
        },
      ),
      floodlinePropertyConfig(4),
    );
  });
});
