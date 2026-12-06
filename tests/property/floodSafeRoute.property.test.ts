/**
 * Property 4: Flood-safe route and metric conservation.
 *
 * For every returned flood-safe route:
 * - the route is a real directed path in the graph and contains no road whose
 *   scenario status is `submerged`. Only roads are filtered: the path may pass
 *   through a flooded intersection over non-submerged roads;
 * - `frontierRoadOrdinals` equals the `frontier` roads on the path, in order;
 * - `roadCount` equals the number of path roads;
 * - the three status counts sum to `roadCount` and each equals a recount;
 * - `totalDistanceM` equals the sum of the path roads' `length_m` within a
 *   numeric tolerance.
 *
 * The same metric invariants are checked for baseline routes, and route
 * existence and minimal distance are cross-checked against the reference
 * Bellman-Ford search over non-submerged roads.
 *
 * **Validates: Requirements 6.2, 6.4**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { isNoRouteResult } from "../../src/analysis/analysisTypes";
import type { RouteResult } from "../../src/analysis/analysisTypes";
import { createRoutingEngine } from "../../src/analysis/routingEngine";
import type { GraphSnapshot, RoadRecord, RoadStatus } from "../../src/data/graphTypes";
import { buildGraphSnapshot, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";
import { mixedScenarioCaseArbitrary, prepareScenario } from "./analysisPropertySupport";
import {
  allRoads,
  approxEqual,
  notSubmergedRoads,
  propertyConfig,
  referenceShortestPath,
  scenarioRoadStatus,
  verifyPathCost,
} from "./propertyTestHelpers";
import type { RoadFilter, ScenarioOverlayLike } from "./propertyTestHelpers";

/** Asserts every metric invariant of one returned route against independent recounts. */
function expectConservedMetrics(
  graph: GraphSnapshot,
  overlay: ScenarioOverlayLike & { readonly revision: number },
  route: RouteResult,
  roadFilter: RoadFilter,
): void {
  const byOrdinal = new Map<number, RoadRecord>(graph.roads.map((road) => [road.ordinal, road]));
  const pathRoads = route.roadOrdinals.map((ordinal) => byOrdinal.get(ordinal) as RoadRecord);

  const check = verifyPathCost(graph, route, { roadFilter, expectedCost: route.totalDistanceM });
  expect(check.problems).toEqual([]);

  expect(route.roadCount).toBe(route.roadOrdinals.length);
  expect(route.intersectionIds.length).toBe(route.roadCount + 1);
  expect(route.intersectionIds[0]).toBe(route.originId);
  expect(route.intersectionIds[route.roadCount]).toBe(route.destinationId);

  const recount: Record<RoadStatus, number> = { dry: 0, frontier: 0, submerged: 0 };
  for (const road of pathRoads) recount[scenarioRoadStatus(overlay, road)] += 1;
  expect(route.statusCounts).toEqual(recount);
  expect(route.statusCounts.dry + route.statusCounts.frontier + route.statusCounts.submerged).toBe(route.roadCount);

  const frontierOnPath = pathRoads
    .filter((road) => scenarioRoadStatus(overlay, road) === "frontier")
    .map((road) => road.ordinal);
  expect(route.frontierRoadOrdinals).toEqual(frontierOnPath);

  const summed = pathRoads.reduce((total, road) => total + road.length_m, 0);
  expect(approxEqual(route.totalDistanceM, summed)).toBe(true);
  expect(route.scenarioRevision).toBe(overlay.revision);
}

describe("Property 4: Flood-safe route and metric conservation", () => {
  // Feature: flood-resilience-routing, Property 4: Flood-safe route and metric conservation
  it("flood-safe routes avoid submerged roads, list frontier roads, and conserve counts and distance", () => {
    let routesChecked = 0;
    fc.assert(
      fc.property(mixedScenarioCaseArbitrary, ({ graph, originId, destinationId, scenario }) => {
        const { indexes, overlay } = prepareScenario(graph, scenario);
        const engine = createRoutingEngine(indexes);
        const query = { originId, destinationId, scenario: overlay };
        const floodSafe = engine.computeRoute(query, "flood-safe");
        const reference = referenceShortestPath(graph, notSubmergedRoads(overlay), originId, destinationId);

        if (isNoRouteResult(floodSafe)) {
          // No route is reported exactly when the reference search finds none.
          expect(reference).toBeNull();
          return;
        }
        routesChecked += 1;

        expect(floodSafe.kind).toBe("flood-safe");
        for (const ordinal of floodSafe.roadOrdinals) {
          expect(overlay.roadState.get(ordinal)).not.toBe("submerged");
        }
        expectConservedMetrics(graph, overlay, floodSafe, notSubmergedRoads(overlay));

        // The flood-safe route is also a shortest route among non-submerged roads.
        expect(reference).not.toBeNull();
        expect(approxEqual(floodSafe.totalDistanceM, reference as number)).toBe(true);
      }),
      propertyConfig(4),
    );
    // Guard against a vacuous run in which no generated case had a route.
    expect(routesChecked).toBeGreaterThan(0);
  });

  // Feature: flood-resilience-routing, Property 4: Flood-safe route and metric conservation
  it("baseline routes conserve the same metrics (every status is allowed on the path)", () => {
    fc.assert(
      fc.property(mixedScenarioCaseArbitrary, ({ graph, originId, destinationId, scenario }) => {
        const { indexes, overlay } = prepareScenario(graph, scenario);
        const baseline = createRoutingEngine(indexes).computeRoute({ originId, destinationId, scenario: overlay }, "baseline");
        if (isNoRouteResult(baseline)) return;
        expectConservedMetrics(graph, overlay, baseline, allRoads);
      }),
      propertyConfig(4),
    );
  });

  // Feature: flood-resilience-routing, Property 4: Flood-safe route and metric conservation
  it("a route crossing several frontier roads lists every one, in travel order", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({ frontier: fc.boolean(), length: fc.constantFrom(0, 1, 2.5, 40) }),
          { minLength: 1, maxLength: 10 },
        ),
        fc.integer({ min: 50, max: 74 }),
        (links, severity) => {
          // A chain 1 -> 2 -> ... where every audited-frontier road is a frontier road at this
          // severity (exposure 0.5 => frontier from 50, submerged from 75) and every other road stays dry.
          const graph = buildGraphSnapshot({
            intersections: Array.from({ length: links.length + 1 }, (_, i) => makeIntersection(i + 1)),
            gauges: [],
            roads: links.map((link, i) => makeRoad(i, i + 1, i + 2, link.length, link.frontier ? "frontier" : "dry")),
            floods: [],
          });
          const { indexes, overlay } = prepareScenario(graph, { severity, presetId: "custom", nodeIntensity: 1, roadIntensity: 1 });
          expect(overlay.submergedRoadOrdinals).toEqual([]);

          const route = createRoutingEngine(indexes).computeRoute(
            { originId: 1, destinationId: links.length + 1, scenario: overlay },
            "flood-safe",
          );
          expect(isNoRouteResult(route)).toBe(false);
          if (isNoRouteResult(route)) return;

          const frontierOrdinals = links.flatMap((link, i) => (link.frontier ? [i] : []));
          expect(route.roadOrdinals).toEqual(links.map((_, i) => i));
          expect(route.frontierRoadOrdinals).toEqual(frontierOrdinals);
          expect(route.statusCounts).toEqual({
            dry: links.length - frontierOrdinals.length,
            frontier: frontierOrdinals.length,
            submerged: 0,
          });
          expectConservedMetrics(graph, overlay, route, notSubmergedRoads(overlay));
        },
      ),
      propertyConfig(4),
    );
  });
});