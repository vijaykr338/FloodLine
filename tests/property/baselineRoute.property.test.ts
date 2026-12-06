/**
 * Property 5: Baseline shortest-path semantics.
 *
 * For every origin/destination pair, the baseline route exists exactly when
 * the reference search (Bellman-Ford over every directed road, whatever its
 * dry, frontier, or submerged scenario status) reaches the destination, and
 * its distance equals the reference minimum total `length_m`. The returned
 * path is a real directed path whose recomputed length matches, and it may
 * use submerged roads. Reported status counts use the scenario status.
 *
 * **Validates: Requirements 6.3**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { isNoRouteResult } from "../../src/analysis/analysisTypes";
import { createRoutingEngine } from "../../src/analysis/routingEngine";
import { buildGraphSnapshot, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";
import { mixedScenarioCaseArbitrary, prepareScenario } from "./analysisPropertySupport";
import {
  allRoads,
  approxEqual,
  propertyConfig,
  referenceShortestPath,
  verifyPathCost,
} from "./propertyTestHelpers";

describe("Property 5: Baseline shortest-path semantics", () => {
  // Feature: flood-resilience-routing, Property 5: Baseline shortest-path semantics
  it("baseline route distance equals the reference minimum over all road statuses", () => {
    let routesChecked = 0;
    fc.assert(
      fc.property(mixedScenarioCaseArbitrary, ({ graph, originId, destinationId, scenario }) => {
        const { indexes, overlay } = prepareScenario(graph, scenario);
        const baseline = createRoutingEngine(indexes).computeRoute(
          { originId, destinationId, scenario: overlay },
          "baseline",
        );
        const reference = referenceShortestPath(graph, allRoads, originId, destinationId);

        if (reference === null) {
          expect(isNoRouteResult(baseline)).toBe(true);
          return;
        }
        expect(isNoRouteResult(baseline)).toBe(false);
        if (isNoRouteResult(baseline)) return;
        routesChecked += 1;

        expect(baseline.kind).toBe("baseline");
        expect(baseline.originId).toBe(originId);
        expect(baseline.destinationId).toBe(destinationId);
        expect(approxEqual(baseline.totalDistanceM, reference)).toBe(true);

        const check = verifyPathCost(graph, baseline, { roadFilter: allRoads, expectedCost: reference });
        expect(check.problems).toEqual([]);
        if (originId === destinationId) {
          expect(baseline.roadCount).toBe(0);
          expect(baseline.totalDistanceM).toBe(0);
        }
      }),
      propertyConfig(5),
    );
    expect(routesChecked).toBeGreaterThan(0);
  });

  // Feature: flood-resilience-routing, Property 5: Baseline shortest-path semantics
  it("baseline routing ignores simulated status: it may cross submerged roads that flood-safe routing avoids", () => {
    // Example: the only road between the endpoints is submerged at severity 100.
    const graph = buildGraphSnapshot({
      intersections: [makeIntersection(1, { is_flooded: true, hwm_count: 1 }), makeIntersection(2, { hwm_count: 1 })],
      gauges: [],
      roads: [makeRoad(0, 1, 2, 10, "submerged")],
      floods: [],
    });
    const { indexes, overlay } = prepareScenario(graph, {
      severity: 100,
      presetId: "custom",
      nodeIntensity: 1,
      roadIntensity: 1,
    });
    expect(overlay.roadState.get(0)).toBe("submerged");
    const engine = createRoutingEngine(indexes);
    const query = { originId: 1, destinationId: 2, scenario: overlay };
    const baseline = engine.computeRoute(query, "baseline");
    const floodSafe = engine.computeRoute(query, "flood-safe");
    expect(isNoRouteResult(baseline)).toBe(false);
    if (!isNoRouteResult(baseline)) {
      expect(baseline.totalDistanceM).toBe(10);
      expect(baseline.statusCounts.submerged).toBe(1);
    }
    expect(isNoRouteResult(floodSafe)).toBe(true);
  });
});
