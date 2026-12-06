/**
 * Property 1: Scenario determinism.
 *
 * Applying the same scenario twice to the same bounded graph fixture produces
 * structurally equal node classifications, road classifications, KPI values,
 * gauge ranking order, and route results. A second check repeats the
 * comparison on a copy of the fixture whose record arrays are reversed, since
 * classification and analysis must not depend on record order.
 *
 * **Validates: Requirements 4.5**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { GraphSnapshot } from "../../src/data/graphTypes";
import { deriveResults, mixedScenarioCaseArbitrary, prepareScenario } from "./analysisPropertySupport";
import { deepEqualStructural, propertyConfig } from "./propertyTestHelpers";

/** Same records in reverse array order (ids, ordinals, and values unchanged). */
function reversedRecords(graph: GraphSnapshot): GraphSnapshot {
  return {
    ...graph,
    intersections: [...graph.intersections].reverse(),
    gauges: [...graph.gauges].reverse(),
    roads: [...graph.roads].reverse(),
    floods: [...graph.floods].reverse(),
  };
}

describe("Property 1: Scenario determinism", () => {
  // Feature: flood-resilience-routing, Property 1: Scenario determinism
  it("applying the same scenario twice yields equal classifications, KPIs, ranking, and routes", () => {
    fc.assert(
      fc.property(mixedScenarioCaseArbitrary, ({ graph, originId, destinationId, scenario }) => {
        const first = prepareScenario(graph, scenario);
        const second = prepareScenario(graph, scenario);

        expect(first.overlay).not.toBe(second.overlay);
        expect(deepEqualStructural(first.overlay.nodeState, second.overlay.nodeState)).toBe(true);
        expect(deepEqualStructural(first.overlay.roadState, second.overlay.roadState)).toBe(true);
        expect(first.overlay.floodedIntersectionIds).toEqual(second.overlay.floodedIntersectionIds);
        expect(first.overlay.submergedRoadOrdinals).toEqual(second.overlay.submergedRoadOrdinals);
        expect(first.overlay.input).toEqual(second.overlay.input);

        const a = deriveResults(graph, first, originId, destinationId);
        const b = deriveResults(graph, second, originId, destinationId);
        expect(deepEqualStructural(a.kpis, b.kpis)).toBe(true);
        expect(deepEqualStructural(a.ranking, b.ranking)).toBe(true);
        expect(a.ranking.map((row) => row.hwm_id)).toEqual(b.ranking.map((row) => row.hwm_id));
        expect(deepEqualStructural(a.routes, b.routes)).toBe(true);
      }),
      propertyConfig(1),
    );
  });

  // Feature: flood-resilience-routing, Property 1: Scenario determinism
  it("results do not depend on the order of the input records", () => {
    fc.assert(
      fc.property(mixedScenarioCaseArbitrary, ({ graph, originId, destinationId, scenario }) => {
        const original = prepareScenario(graph, scenario);
        const reordered = prepareScenario(reversedRecords(graph), scenario);

        expect(deepEqualStructural(original.overlay.nodeState, reordered.overlay.nodeState)).toBe(true);
        expect(deepEqualStructural(original.overlay.roadState, reordered.overlay.roadState)).toBe(true);

        const a = deriveResults(graph, original, originId, destinationId);
        const b = deriveResults(reversedRecords(graph), reordered, originId, destinationId);
        expect(deepEqualStructural(a.kpis, b.kpis)).toBe(true);
        expect(deepEqualStructural(a.ranking, b.ranking)).toBe(true);
        expect(deepEqualStructural(a.routes, b.routes)).toBe(true);
      }),
      propertyConfig(1),
    );
  });
});
