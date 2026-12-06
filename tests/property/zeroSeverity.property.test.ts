/**
 * Property 3: Zero-severity reset boundary.
 *
 * At severity 0 every overlay intersection is `active` and every overlay road
 * is `dry`, whatever the audited `is_flooded`, `hwm_count`, and road `status`
 * values and whatever the preset intensities. The fixtures document no
 * non-zero baseline exception. Negative zero counts as zero.
 *
 * **Validates: Requirements 4.3**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { classifyScenario } from "../../src/scenario/classifyScenario";
import { graphSnapshotArbitrary } from "../../src/testFixtures/graphGenerators";
import { zeroSeverityScenarioInputArbitrary } from "../../src/testFixtures/scenarioGenerators";
import { propertyConfig, validateOverlayCoverage } from "./propertyTestHelpers";

describe("Property 3: Zero-severity reset boundary", () => {
  // Feature: flood-resilience-routing, Property 3: Zero-severity reset boundary
  it("every intersection is active and every road is dry at severity 0 (including -0)", () => {
    fc.assert(
      fc.property(
        graphSnapshotArbitrary(),
        zeroSeverityScenarioInputArbitrary,
        fc.boolean(),
        (graph, input, negativeZero) => {
          const overlay = classifyScenario(graph, { ...input, severity: negativeZero ? -0 : 0 }, 1);

          expect(validateOverlayCoverage(graph, overlay)).toEqual([]);
          for (const node of graph.intersections) expect(overlay.nodeState.get(node.id)).toBe("active");
          for (const road of graph.roads) expect(overlay.roadState.get(road.ordinal)).toBe("dry");
          expect(overlay.floodedIntersectionIds).toEqual([]);
          expect(overlay.submergedRoadOrdinals).toEqual([]);
          expect(Object.is(overlay.input.severity, 0)).toBe(true);
        },
      ),
      propertyConfig(3),
    );
  });
});
