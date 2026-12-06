/**
 * Property 11: Invalid-coordinate isolation.
 *
 * For generated graphs in which a random subset of intersections has a
 * missing, non-finite, or out-of-range coordinate:
 * - the map data warnings omit every invalid intersection and count exactly
 *   the invalid intersections, the roads that touch one, and the gauges linked
 *   to one;
 * - the viewport index reports the same counts, returns every valid
 *   intersection, drawable road, and drawable gauge for a whole-world viewport,
 *   and returns none of the invalid ones;
 * - map layer descriptors skip the omitted entities (and count the skipped
 *   roads) while every valid entity stays renderable at its own coordinates;
 * - a route projection never draws across an invalid intersection and counts
 *   the segments it cannot draw;
 * - analysis keeps every record: the indexes still hold the invalid
 *   intersections and routing still works on them.
 *
 * **Validates: Requirements 3.5**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { isNoRouteResult } from "../../src/analysis/analysisTypes";
import { createRoutingEngine } from "../../src/analysis/routingEngine";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import { computeMapDataWarnings } from "../../src/data/graphSnapshot";
import type { GraphSnapshot, IntersectionId } from "../../src/data/graphTypes";
import { buildMapProjection, buildRouteDescriptor } from "../../src/map/mapLayers";
import { buildViewportIndex, describeMapOmissions } from "../../src/map/viewportIndex";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import { scenarioInputForPreset } from "../../src/scenario/presetCatalog";
import { coordinateMutationArbitrary } from "../../src/testFixtures/graphGenerators";
import type { CoordinateMutationResult } from "../../src/testFixtures/graphGenerators";
import { validScenarioInputArbitrary } from "../../src/testFixtures/scenarioGenerators";
import { propertyConfig } from "./propertyTestHelpers";

const WORLD = { minLat: -90, maxLat: 90, minLon: -180, maxLon: 180 } as const;
const ascending = (values: readonly number[]): number[] => [...values].sort((a, b) => a - b);

/** Expected omission sets, computed straight from the generator's own ground truth. */
function expectedOmissions(snapshot: GraphSnapshot, invalid: ReadonlySet<IntersectionId>) {
  const roads = snapshot.roads.filter((road) => invalid.has(road.fromId) || invalid.has(road.toId));
  const linked = new Map(snapshot.floods.map((link) => [link.hwm_id, link.intersectionId] as const));
  const gauges = snapshot.gauges.filter((gauge) => invalid.has(linked.get(gauge.hwm_id) as IntersectionId));
  return {
    roadOrdinals: ascending(roads.map((road) => road.ordinal)),
    gaugeHwmIds: ascending(gauges.map((gauge) => gauge.hwm_id)),
  };
}

describe("Property 11: Invalid-coordinate isolation", () => {
  // Feature: flood-resilience-routing, Property 11: Invalid-coordinate isolation
  it("invalid entities are omitted and counted exactly, and every valid entity stays renderable", () => {
    fc.assert(
      fc.property(
        coordinateMutationArbitrary(),
        validScenarioInputArbitrary,
        (fixture: CoordinateMutationResult, scenario) => {
          const { snapshot, invalidIntersectionIds, validIntersectionIds } = fixture;
          const invalid = new Set(invalidIntersectionIds);
          const expected = expectedOmissions(snapshot, invalid);

          // --- Map data warnings --------------------------------------------------
          const warnings = computeMapDataWarnings(snapshot);
          expect([...warnings.omittedIntersectionIds]).toEqual(ascending(invalidIntersectionIds));
          expect(warnings.omittedIntersections).toBe(invalidIntersectionIds.length);
          expect([...warnings.omittedRoadOrdinals]).toEqual(expected.roadOrdinals);
          expect(warnings.omittedRoads).toBe(expected.roadOrdinals.length);
          expect([...warnings.omittedGaugeHwmIds]).toEqual(expected.gaugeHwmIds);
          expect(warnings.omittedGauges).toBe(expected.gaugeHwmIds.length);
          expect(warnings.totalOmitted).toBe(
            invalidIntersectionIds.length + expected.roadOrdinals.length + expected.gaugeHwmIds.length,
          );

          // --- Viewport index -----------------------------------------------------
          const indexes = buildGraphIndexes(snapshot);
          expect(indexes.mapWarnings).toEqual(warnings);
          const index = buildViewportIndex(snapshot.roads, indexes);
          expect(index.omissions).toEqual({
            roads: expected.roadOrdinals.length,
            intersections: invalidIntersectionIds.length,
            gauges: expected.gaugeHwmIds.length,
            total: warnings.totalOmitted,
          });
          expect(describeMapOmissions(index.omissions) === null).toBe(warnings.totalOmitted === 0);

          const byId = new Map(snapshot.intersections.map((node) => [node.id, node] as const));
          for (const id of validIntersectionIds) {
            const node = byId.get(id)!;
            expect(index.intersectionCoordinate(id)).toEqual({ lat: node.lat, lon: node.lon });
          }
          for (const id of invalidIntersectionIds) expect(index.intersectionCoordinate(id)).toBeNull();

          const omittedRoads = new Set(expected.roadOrdinals);
          const drawableRoads = snapshot.roads.filter((road) => !omittedRoads.has(road.ordinal)).map((road) => road.ordinal);
          const omittedGauges = new Set(expected.gaugeHwmIds);
          const drawableGauges = ascending(snapshot.gauges.filter((gauge) => !omittedGauges.has(gauge.hwm_id)).map((gauge) => gauge.hwm_id));
          expect(index.drawableIntersectionCount).toBe(validIntersectionIds.length);
          expect(index.drawableRoadCount).toBe(drawableRoads.length);
          expect([...index.gaugeHwmIds]).toEqual(drawableGauges);

          // Whole-world viewport: every valid entity is a candidate, no invalid one is.
          const view = index.queryViewport(WORLD);
          expect([...view.intersectionIds]).toEqual(ascending(validIntersectionIds));
          expect([...view.roadOrdinals]).toEqual(ascending(drawableRoads));
          expect([...view.gaugeHwmIds]).toEqual(drawableGauges);
          expect(view.invalidOmissions).toEqual(index.omissions);
          expect(view.thinnedCounts).toEqual({ roads: 0, intersections: 0, gauges: 0 });

          // --- Layer descriptors ---------------------------------------------------
          // Hand the projection every entity, valid or not: it must drop only the invalid ones.
          const overlay = classifyScenario(snapshot, scenario, 1);
          const projection = buildMapProjection({
            index,
            overlay,
            roadOrdinals: snapshot.roads.map((road) => road.ordinal),
            intersectionIds: snapshot.intersections.map((node) => node.id),
            gaugeHwmIds: snapshot.gauges.map((gauge) => gauge.hwm_id),
            originId: null,
            destinationId: null,
          });
          expect(projection.skipped.roads).toBe(expected.roadOrdinals.length);
          expect(projection.roadCount).toBe(drawableRoads.length);
          const drawnRoads = Object.values(projection.roads).flat();
          expect(ascending(drawnRoads.map((road) => road.ordinal))).toEqual(ascending(drawableRoads));
          for (const road of drawnRoads) {
            const source = snapshot.roads.find((candidate) => candidate.ordinal === road.ordinal)!;
            const from = byId.get(source.fromId)!;
            const to = byId.get(source.toId)!;
            expect(road.latLngs).toEqual([
              [from.lat, from.lon],
              [to.lat, to.lon],
            ]);
          }

          const drawnIntersections = [...projection.intersections, ...projection.floodedIntersections];
          expect(ascending(drawnIntersections.map((marker) => marker.intersectionId))).toEqual(ascending(validIntersectionIds));
          for (const marker of drawnIntersections) expect(invalid.has(marker.intersectionId)).toBe(false);
          expect(ascending(projection.gauges.map((gauge) => gauge.hwmId))).toEqual(drawableGauges);

          // --- Analysis keeps every record -----------------------------------------
          expect(indexes.intersectionById.size).toBe(snapshot.intersections.length);
          for (const id of invalidIntersectionIds) expect(indexes.intersectionById.has(id)).toBe(true);
        },
      ),
      propertyConfig(11),
    );
  });

  // Feature: flood-resilience-routing, Property 11: Invalid-coordinate isolation
  it("route projection never joins across an invalid intersection and counts the undrawable segments", () => {
    let routesProjected = 0;
    fc.assert(
      fc.property(
        coordinateMutationArbitrary(),
        fc.nat(1000),
        fc.nat(1000),
        ({ snapshot, invalidIntersectionIds }, originRaw, destinationRaw) => {
          const invalid = new Set(invalidIntersectionIds);
          const ids = snapshot.intersections.map((node) => node.id);
          const originId = ids[originRaw % ids.length]!;
          const destinationId = ids[destinationRaw % ids.length]!;

          const indexes = buildGraphIndexes(snapshot);
          const index = buildViewportIndex(snapshot.roads, indexes);
          // Routing ignores coordinates, so an invalid coordinate never blocks a route.
          const overlay = classifyScenario(snapshot, scenarioInputForPreset("clear-conditions"), 1);
          const route = createRoutingEngine(indexes).computeRoute({ originId, destinationId, scenario: overlay }, "baseline");
          if (isNoRouteResult(route)) return;
          routesProjected += 1;

          const descriptor = buildRouteDescriptor(route, index);
          const drawableSegments = route.roadOrdinals.filter(
            (_, i) => !invalid.has(route.intersectionIds[i]!) && !invalid.has(route.intersectionIds[i + 1]!),
          ).length;
          expect(descriptor.roadCount).toBe(route.roadCount);
          expect(descriptor.omittedSegments).toBe(route.roadCount - drawableSegments);

          // Every polyline joins only consecutive valid intersections.
          let drawnSegments = 0;
          for (const polyline of descriptor.polylines) {
            expect(polyline.length).toBeGreaterThanOrEqual(2);
            drawnSegments += polyline.length - 1;
            for (const [lat, lon] of polyline) {
              const holder = snapshot.intersections.find((node) => node.lat === lat && node.lon === lon);
              expect(holder).toBeDefined();
              expect(invalid.has(holder!.id)).toBe(false);
            }
          }
          expect(drawnSegments).toBe(drawableSegments);
        },
      ),
      propertyConfig(11),
    );
    expect(routesProjected).toBeGreaterThan(0);
  });
});
