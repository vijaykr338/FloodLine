/**
 * Property 6: Active component and fragmentation conservation.
 *
 * For every bounded graph and scenario overlay:
 * - active component sizes plus the flooded intersection count equal the
 *   total intersection count;
 * - active component sizes sum to the active intersection count;
 * - the components match an independent union-find reference (same
 *   partition, same count, same largest size);
 * - `Fragmentation_Index` is 0 with no active intersections, otherwise
 *   `1 - largestActiveComponentSize / activeIntersectionCount` within
 *   tolerance, and always lies in [0, 1].
 *
 * **Validates: Requirements 7.4, 8.3**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { computeActiveComponents } from "../../src/analysis/connectedComponents";
import { computeLiveKpis } from "../../src/analysis/fragmentationKpis";
import { buildGraphSnapshot, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";
import { mixedScenarioCaseArbitrary, prepareScenario } from "./analysisPropertySupport";
import {
  approxEqual,
  componentPartition,
  propertyConfig,
  referenceFragmentationIndex,
  referenceWeakComponents,
  validateOverlayCoverage,
} from "./propertyTestHelpers";

describe("Property 6: Active component and fragmentation conservation", () => {
  // Feature: flood-resilience-routing, Property 6: Active component and fragmentation conservation
  it("component sizes and flooded intersections conserve the total, and fragmentation follows its formula", () => {
    fc.assert(
      fc.property(mixedScenarioCaseArbitrary, ({ graph, scenario }) => {
        const { overlay } = prepareScenario(graph, scenario);
        expect(validateOverlayCoverage(graph, overlay)).toEqual([]);

        const components = computeActiveComponents(graph, overlay);
        const sizes = [...components.componentSizes.values()];
        const sizeSum = sizes.reduce((total, size) => total + size, 0);
        const total = graph.intersections.length;
        const flooded = overlay.floodedIntersectionIds.length;

        expect(sizeSum + flooded).toBe(total);
        expect(sizeSum).toBe(components.activeIntersectionCount);
        expect(components.floodedIntersectionCount).toBe(flooded);
        expect(components.componentCount).toBe(sizes.length);
        expect(components.largestComponentSize).toBe(sizes.length === 0 ? 0 : Math.max(...sizes));

        // Independent reference: same partition of the active intersections.
        const reference = referenceWeakComponents(graph, overlay);
        expect(reference.activeIntersectionCount).toBe(components.activeIntersectionCount);
        expect(reference.sizes.length).toBe(components.componentCount);
        expect(reference.largestComponentSize).toBe(components.largestComponentSize);
        expect(componentPartition(components.componentIdByIntersection)).toEqual(
          componentPartition(reference.componentIdByIntersection),
        );

        // KPI view of the same numbers.
        const result = computeLiveKpis(graph, overlay);
        expect(result.status).toBe("available");
        if (result.status !== "available") return;
        const kpis = result.value;
        expect(kpis.totalIntersections).toBe(total);
        expect(kpis.floodedIntersections + kpis.activeIntersections).toBe(total);
        expect(kpis.activeComponentCount).toBe(components.componentCount);
        expect(kpis.largestActiveComponentSize).toBe(components.largestComponentSize);

        expect(kpis.fragmentationIndex).toBeGreaterThanOrEqual(0);
        expect(kpis.fragmentationIndex).toBeLessThanOrEqual(1);
        if (kpis.activeIntersections === 0) {
          expect(kpis.fragmentationIndex).toBe(0);
        } else {
          const formula = 1 - kpis.largestActiveComponentSize / kpis.activeIntersections;
          expect(approxEqual(kpis.fragmentationIndex, formula)).toBe(true);
        }
        expect(
          approxEqual(
            kpis.fragmentationIndex,
            referenceFragmentationIndex(reference.largestComponentSize, reference.activeIntersectionCount),
          ),
        ).toBe(true);
      }),
      propertyConfig(6),
    );
  });

  // Feature: flood-resilience-routing, Property 6: Active component and fragmentation conservation
  it("fragmentation is 0 when every intersection is flooded", () => {
    const graph = buildGraphSnapshot({
      intersections: [
        makeIntersection(1, { is_flooded: true, hwm_count: 1 }),
        makeIntersection(2, { is_flooded: true, hwm_count: 1 }),
      ],
      gauges: [],
      roads: [makeRoad(0, 1, 2, 5)],
      floods: [],
    });
    const { overlay } = prepareScenario(graph, { severity: 100, presetId: "custom", nodeIntensity: 1, roadIntensity: 1 });
    expect(overlay.floodedIntersectionIds).toEqual([1, 2]);
    const result = computeLiveKpis(graph, overlay);
    expect(result.status).toBe("available");
    if (result.status === "available") {
      expect(result.value.activeIntersections).toBe(0);
      expect(result.value.activeComponentCount).toBe(0);
      expect(result.value.largestActiveComponentSize).toBe(0);
      expect(result.value.fragmentationIndex).toBe(0);
    }
  });
});
