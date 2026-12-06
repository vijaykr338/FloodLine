/**
 * Property 3: Composite network excludes disabled intersections and incident
 * roads (floodline-stress-testing, task 2.5).
 *
 * Predicate level (complete for 2.5, runs now): for every bounded multigraph,
 * scenario, and disabled set that overlaps flooded intersections,
 * - a composite-active intersection is neither flooded nor disabled, and every
 *   intersection that is neither flooded nor disabled is composite-active;
 * - a composite-active ROAD is not submerged and has two composite-active
 *   endpoints, and every such ROAD is composite-active;
 * - every ROAD incident to a disabled intersection (including self-loops and
 *   parallel ROAD ordinals) is composite-inactive, and `incidentRoadOrdinals`
 *   lists exactly those ordinals, ascending and deduplicated;
 * - composite predicates never alter the flood `ScenarioOverlay`
 *   classification.
 *
 * Route-variant and weak-component absence (task 3.1 API, last block): both
 * route kinds and the weak-component partition are checked against
 * independent references with disabled intersections removed.
 *
 * **Validates: Requirements 4.3, 7.2, 7.3, 7.4**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { computeActiveComponents } from "../../src/analysis/connectedComponents";
import { isNoRouteResult } from "../../src/analysis/analysisTypes";
import { createRoutingEngine } from "../../src/analysis/routingEngine";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { IntersectionId, RoadRecord } from "../../src/data/graphTypes";
import {
  classifyScenario,
  incidentRoadOrdinals,
  isCompositeIntersectionActive,
  isCompositeRoadActive,
} from "../../src/scenario/classifyScenario";
import type { CompositeActivity } from "../../src/scenario/classifyScenario";
import { createStressController, createInitialStressOverlay } from "../../src/scenario/stressController";
import type { StressOverlay } from "../../src/scenario/scenarioTypes";
import { buildGraphSnapshot, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";

import { disabledOverlapCaseArbitrary } from "../../src/testFixtures/scenarioGenerators";
import type { StressFixtureCase } from "../../src/testFixtures/scenarioGenerators";
import {
  approxEqual,
  componentPartition,
  compositeActiveRoads,
  floodlinePropertyComment,
  floodlinePropertyConfig,
  isCompositeNodeActive,
  notSubmergedRoads,
  referenceShortestPath,
  referenceWeakComponents,
  verifyPathCost,
} from "./propertyTestHelpers";
import type { OverlayNodeState, RoadFilter, ScenarioOverlayLike } from "./propertyTestHelpers";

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

function incidentOrdinalsReference(roads: readonly RoadRecord[], disabled: ReadonlySet<IntersectionId>): number[] {
  return roads
    .filter((road) => disabled.has(road.fromId) || disabled.has(road.toId))
    .map((road) => road.ordinal)
    .sort((a, b) => a - b);
}

describe("Property 3: Composite network excludes disabled intersections and incident roads", () => {
  describe("composite predicates", () => {
    // Feature: floodline-stress-testing, Property 3: Composite network excludes disabled intersections and incident roads
    it("composite-active intersections are neither flooded nor disabled, and only they are active", () => {
      expect(floodlinePropertyComment(3)).toContain("Property 3");
      fc.assert(
        fc.property(disabledOverlapCaseArbitrary(), (fixture) => {
          const stress = stressOverlayFor(fixture);
          const activity: CompositeActivity = { scenario: fixture.overlay, stress };
          const disabled = new Set(fixture.disabledIds);
          expect([...stress.disabledIntersectionIds]).toEqual([...fixture.disabledIds]);

          for (const node of fixture.graph.intersections) {
            const flooded = fixture.overlay.nodeState.get(node.id) === "flooded";
            const isDisabled = disabled.has(node.id);
            const active = isCompositeIntersectionActive(activity, node.id);
            if (active) {
              expect(flooded).toBe(false);
              expect(isDisabled).toBe(false);
            }
            // Converse: the only ways to be inactive are flooded or disabled.
            expect(active).toBe(!flooded && !isDisabled);
            expect(active).toBe(isCompositeNodeActive(fixture.overlay, disabled, node.id));
          }
        }),
        floodlinePropertyConfig(3),
      );
    });

    // Feature: floodline-stress-testing, Property 3: Composite network excludes disabled intersections and incident roads
    it("composite-active ROADs have two composite-active endpoints and are not submerged", () => {
      fc.assert(
        fc.property(disabledOverlapCaseArbitrary(), (fixture) => {
          const stress = stressOverlayFor(fixture);
          const activity: CompositeActivity = { scenario: fixture.overlay, stress };
          const disabled = new Set(fixture.disabledIds);
          const reference = compositeActiveRoads(fixture.overlay, disabled);

          for (const road of fixture.graph.roads) {
            const active = isCompositeRoadActive(activity, road);
            const submerged = fixture.overlay.roadState.get(road.ordinal) === "submerged";
            if (active) {
              expect(submerged).toBe(false);
              expect(isCompositeIntersectionActive(activity, road.fromId)).toBe(true);
              expect(isCompositeIntersectionActive(activity, road.toId)).toBe(true);
              expect(disabled.has(road.fromId)).toBe(false);
              expect(disabled.has(road.toId)).toBe(false);
            }
            // Converse and agreement with the independent reference filter.
            expect(active).toBe(
              !submerged &&
                isCompositeIntersectionActive(activity, road.fromId) &&
                isCompositeIntersectionActive(activity, road.toId),
            );
            expect(active).toBe(reference(road));
          }
        }),
        floodlinePropertyConfig(3),
      );
    });

    // Feature: floodline-stress-testing, Property 3: Composite network excludes disabled intersections and incident roads
    it("every ROAD incident to a disabled intersection is inactive and listed once, ascending", () => {
      let casesWithIncidentRoads = 0;
      fc.assert(
        fc.property(disabledOverlapCaseArbitrary(), (fixture) => {
          const stress = stressOverlayFor(fixture);
          const activity: CompositeActivity = { scenario: fixture.overlay, stress };
          const disabled = new Set(fixture.disabledIds);
          const indexes = buildGraphIndexes(fixture.graph);

          const expected = incidentOrdinalsReference(fixture.graph.roads, disabled);
          const actual = incidentRoadOrdinals(activity, indexes);
          expect([...actual]).toEqual(expected);
          expect(new Set(actual).size).toBe(actual.length);
          if (expected.length > 0) casesWithIncidentRoads += 1;

          const roadByOrdinal = new Map(fixture.graph.roads.map((road) => [road.ordinal, road]));
          for (const ordinal of actual) {
            expect(isCompositeRoadActive(activity, roadByOrdinal.get(ordinal) as RoadRecord)).toBe(false);
          }
          for (const road of fixture.graph.roads) {
            if (disabled.has(road.fromId) || disabled.has(road.toId)) {
              expect(isCompositeRoadActive(activity, road)).toBe(false);
            }
          }
        }),
        floodlinePropertyConfig(3),
      );
      // The generator must actually exercise incident roads, not only empty closures.
      expect(casesWithIncidentRoads).toBeGreaterThan(0);
    });

    // Feature: floodline-stress-testing, Property 3: Composite network excludes disabled intersections and incident roads
    it("composite predicates leave the flood ScenarioOverlay classification unchanged", () => {
      fc.assert(
        fc.property(disabledOverlapCaseArbitrary(), (fixture) => {
          const nodeBefore = [...fixture.overlay.nodeState.entries()];
          const roadBefore = [...fixture.overlay.roadState.entries()];
          const floodedBefore = [...fixture.overlay.floodedIntersectionIds];
          const stress = stressOverlayFor(fixture);
          const activity: CompositeActivity = { scenario: fixture.overlay, stress };
          const indexes = buildGraphIndexes(fixture.graph);

          for (const node of fixture.graph.intersections) isCompositeIntersectionActive(activity, node.id);
          for (const road of fixture.graph.roads) isCompositeRoadActive(activity, road);
          incidentRoadOrdinals(activity, indexes);

          expect([...fixture.overlay.nodeState.entries()]).toEqual(nodeBefore);
          expect([...fixture.overlay.roadState.entries()]).toEqual(roadBefore);
          expect([...fixture.overlay.floodedIntersectionIds]).toEqual(floodedBefore);
          // A node that is both flooded and disabled stays classified `flooded`.
          for (const id of fixture.floodedAndDisabledIds) {
            expect(fixture.overlay.nodeState.get(id)).toBe("flooded");
            expect(isCompositeIntersectionActive(activity, id)).toBe(false);
          }
        }),
        floodlinePropertyConfig(3),
      );
    });

    it("excludes a disabled node's self-loop and parallel ROADs in a concrete example", () => {
      const graph = buildGraphSnapshot({
        intersections: [makeIntersection(1), makeIntersection(2), makeIntersection(3)],
        gauges: [],
        roads: [
          makeRoad(0, 1, 2, 5),
          makeRoad(1, 1, 2, 7), // parallel ROAD, distinct ordinal
          makeRoad(2, 2, 2, 1), // self-loop on the disabled node
          makeRoad(3, 2, 3, 4),
          makeRoad(4, 1, 3, 9), // not incident to the disabled node
        ],
        floods: [],
      });
      const overlay = classifyScenario(
        graph,
        { severity: 0, presetId: "custom", nodeIntensity: 1, roadIntensity: 1 },
        1,
      );
      const indexes = buildGraphIndexes(graph);
      const stress = createStressController(indexes).disable(createInitialStressOverlay(), 2).overlay;
      const activity: CompositeActivity = { scenario: overlay, stress };

      expect(isCompositeIntersectionActive(activity, 2)).toBe(false);
      expect(isCompositeIntersectionActive(activity, 1)).toBe(true);
      expect(graph.roads.filter((road) => isCompositeRoadActive(activity, road)).map((road) => road.ordinal)).toEqual([
        4,
      ]);
      expect([...incidentRoadOrdinals(activity, indexes)]).toEqual([0, 1, 2, 3]);
    });
  });

  // -------------------------------------------------------------------------
  // Route variants and weak-component edges (task 3.1 API):
  // `createRoutingEngine().computeRoute({ ..., stress })` and
  // `computeActiveComponents(snapshot, overlay, stress)`.
  // -------------------------------------------------------------------------
  describe("stress-aware routing and weak components", () => {
    const isIncident = (disabled: ReadonlySet<IntersectionId>) => (road: RoadRecord) =>
      disabled.has(road.fromId) || disabled.has(road.toId);

    const routeVariantProperty = (kind: "baseline" | "flood-safe"): void => {
      let routesChecked = 0;
      let disabledEndpointsChecked = 0;
      fc.assert(
        fc.property(disabledOverlapCaseArbitrary(), (fixture) => {
          const stress = stressOverlayFor(fixture);
          const disabled = new Set(fixture.disabledIds);
          const indexes = buildGraphIndexes(fixture.graph);
          const engine = createRoutingEngine(indexes);
          const incident = isIncident(disabled);
          const filter: RoadFilter =
            kind === "baseline"
              ? (road) => !incident(road)
              : (road) => notSubmergedRoads(fixture.overlay)(road) && !incident(road);

          const outcome = engine.computeRoute(
            { originId: fixture.originId, destinationId: fixture.destinationId, scenario: fixture.overlay, stress },
            kind,
          );
          expect(outcome.stressRevision).toBe(stress.revision);

          const known = new Set(fixture.graph.intersections.map((node) => node.id));
          if (!known.has(fixture.originId) || !known.has(fixture.destinationId)) {
            expect(isNoRouteResult(outcome) && outcome.code).toBe("INVALID_ENDPOINT");
            return;
          }
          if (disabled.has(fixture.originId) || disabled.has(fixture.destinationId)) {
            // A disabled endpoint is rejected, even when origin equals destination.
            disabledEndpointsChecked += 1;
            expect(isNoRouteResult(outcome) && outcome.code).toBe("NO_ROUTE");
            return;
          }

          const expected = referenceShortestPath(fixture.graph, filter, fixture.originId, fixture.destinationId);
          if (expected === null) {
            expect(isNoRouteResult(outcome)).toBe(true);
            return;
          }
          expect(isNoRouteResult(outcome)).toBe(false);
          if (isNoRouteResult(outcome)) return;
          routesChecked += 1;

          // Complete, optimal, and free of disabled intersections and incident ROADs.
          const check = verifyPathCost(fixture.graph, outcome, {
            roadFilter: filter,
            expectedCost: outcome.totalDistanceM,
          });
          expect(check.problems).toEqual([]);
          expect(approxEqual(outcome.totalDistanceM, expected)).toBe(true);
          for (const id of outcome.intersectionIds) expect(disabled.has(id)).toBe(false);
          const byOrdinal = new Map(fixture.graph.roads.map((road) => [road.ordinal, road]));
          for (const ordinal of outcome.roadOrdinals) {
            expect(incident(byOrdinal.get(ordinal) as RoadRecord)).toBe(false);
          }
          if (kind === "flood-safe") expect(outcome.statusCounts.submerged).toBe(0);
        }),
        floodlinePropertyConfig(3),
      );
      // The generator must exercise real routes and disabled endpoints.
      expect(routesChecked).toBeGreaterThan(0);
      expect(disabledEndpointsChecked).toBeGreaterThan(0);
    };

    // Feature: floodline-stress-testing, Property 3: Composite network excludes disabled intersections and incident roads
    it("baseline route variant excludes disabled intersections and incident ROADs", () => {
      routeVariantProperty("baseline");
    });

    // Feature: floodline-stress-testing, Property 3: Composite network excludes disabled intersections and incident roads
    it("flood-safe route variant excludes disabled intersections and incident ROADs", () => {
      routeVariantProperty("flood-safe");
    });

    // Feature: floodline-stress-testing, Property 3: Composite network excludes disabled intersections and incident roads
    it("weak-component members and edges exclude disabled intersections and incident ROADs", () => {
      fc.assert(
        fc.property(disabledOverlapCaseArbitrary(), (fixture) => {
          const stress = stressOverlayFor(fixture);
          const disabled = new Set(fixture.disabledIds);
          const activity: CompositeActivity = { scenario: fixture.overlay, stress };
          const components = computeActiveComponents(fixture.graph, fixture.overlay, stress);

          // Same result through the CompositeActivity form.
          expect(computeActiveComponents(fixture.graph, activity).componentIdByIntersection).toEqual(
            components.componentIdByIntersection,
          );

          // Members: never disabled, never flooded.
          for (const id of components.componentIdByIntersection.keys()) {
            expect(disabled.has(id)).toBe(false);
            expect(fixture.overlay.nodeState.get(id)).not.toBe("flooded");
          }

          // Edges: a road joins its endpoints' component only when composite-active; none incident to a disabled node.
          for (const road of fixture.graph.roads) {
            const from = components.componentIdByIntersection.get(road.fromId);
            const to = components.componentIdByIntersection.get(road.toId);
            if (disabled.has(road.fromId) || disabled.has(road.toId)) {
              expect(from === undefined || to === undefined).toBe(true);
            }
            if (isCompositeRoadActive(activity, road)) expect(from).toBe(to);
          }

          // The partition equals an independent reference that treats disabled nodes as removed.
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
          expect(componentPartition(components.componentIdByIntersection)).toEqual(
            componentPartition(reference.componentIdByIntersection),
          );
          expect(components.componentCount).toBe(reference.membersByComponentId.size);
          expect(components.largestComponentSize).toBe(reference.largestComponentSize);
          expect(components.activeIntersectionCount).toBe(reference.activeIntersectionCount);
        }),
        floodlinePropertyConfig(3),
      );
    });

    it("a disabled node splits a path and its incident ROADs join nothing (concrete example)", () => {
      const graph = buildGraphSnapshot({
        intersections: [makeIntersection(1), makeIntersection(2), makeIntersection(3)],
        gauges: [],
        roads: [makeRoad(0, 1, 2, 5), makeRoad(1, 2, 3, 4), makeRoad(2, 2, 2, 1)],
        floods: [],
      });
      const overlay = classifyScenario(
        graph,
        { severity: 0, presetId: "custom", nodeIntensity: 1, roadIntensity: 1 },
        1,
      );
      const stress = createStressController(buildGraphIndexes(graph)).disable(createInitialStressOverlay(), 2).overlay;
      const withStress = computeActiveComponents(graph, overlay, stress);
      expect(withStress.componentCount).toBe(2);
      expect(withStress.componentIdByIntersection.has(2)).toBe(false);
      expect(withStress.componentIdByIntersection.get(1)).not.toBe(withStress.componentIdByIntersection.get(3));
      // Without stress the same graph is one component.
      expect(computeActiveComponents(graph, overlay).componentCount).toBe(1);
    });
  });
});