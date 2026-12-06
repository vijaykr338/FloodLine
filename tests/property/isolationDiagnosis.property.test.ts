/**
 * Property 13: Isolation diagnosis reference behavior.
 *
 * For bounded graph fixtures where no flood-safe path exists (the flood-safe
 * shortest-path search reports "not found"), `diagnoseNoRoute` agrees with an
 * independent reference computation on:
 * - origin reachability and destination reachability;
 * - the active component identifiers of both endpoints;
 * - the number of intersections reachable from the origin;
 * - the ordered origin-side blocking frontier;
 * and on the supporting counts it reports.
 *
 * Reference semantics (header of `src/analysis/isolationDiagnosis.ts`), all
 * over the active network (active intersections, non-submerged roads whose
 * two endpoints are both active):
 * - `originReachable`: the origin is an active intersection;
 * - `destinationReachable`: the destination is active and the origin reaches
 *   it over directed active roads;
 * - component ids: `String(minimum member id)` of the weak active component,
 *   `null` for a flooded endpoint;
 * - reachable count: the forward directed reach set from the origin, origin
 *   included, 0 for a flooded origin;
 * - blocking roads: every ROAD that leaves the reach set (its start is
 *   reachable, its end is not), cannot be used (it is not an active-network
 *   road), ordered by the shortest active distance from the origin to its
 *   start, then `length_m`, then road ordinal.
 *
 * Flood-safe routing filters only submerged roads (it can pass through a
 * flooded intersection over non-submerged roads), so "no flood-safe path"
 * implies "not reachable in the stricter active network" but not the other
 * way round; the fixtures use the flood-safe filter, as the requirement does.
 *
 * **Validates: Requirements 6.5, 7.1, 7.2**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { isNoRouteResult } from "../../src/analysis/analysisTypes";
import { diagnoseNoRoute, createRoutingEngine } from "../../src/analysis/routingEngine";
import { floodSafeRoadFilter, shortestPath } from "../../src/analysis/shortestPath";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { GraphSnapshot, IntersectionId, RoadStatus } from "../../src/data/graphTypes";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import type { ScenarioInput, ScenarioOverlay } from "../../src/scenario/scenarioTypes";
import { buildGraphSnapshot, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";
import { scenarioCaseArbitrary } from "../../src/testFixtures/scenarioGenerators";
import {
  activeNetworkRoads,
  approxEqual,
  isNodeActive,
  propertyConfig,
  referenceActiveReachable,
  referenceShortestDistances,
  referenceWeakComponents,
  scenarioRoadStatus,
} from "./propertyTestHelpers";

interface ReferenceBlockingRoad {
  readonly roadOrdinal: number;
  readonly fromId: IntersectionId;
  readonly toId: IntersectionId;
  readonly status: RoadStatus;
  readonly distanceFromOriginM: number;
}

interface ReferenceDiagnosis {
  readonly originReachable: boolean;
  readonly destinationReachable: boolean;
  readonly originActiveComponentId: string | null;
  readonly destinationActiveComponentId: string | null;
  readonly activeIntersectionCount: number;
  readonly reachableFromOriginCount: number;
  readonly blockingRoads: readonly ReferenceBlockingRoad[];
  readonly floodedIsolatedIntersectionCount: number;
}

/** Independent implementation of the documented diagnosis semantics. */
function referenceDiagnosis(
  graph: GraphSnapshot,
  overlay: ScenarioOverlay,
  originId: IntersectionId,
  destinationId: IntersectionId,
): ReferenceDiagnosis {
  const components = referenceWeakComponents(graph, overlay);
  const reachable = referenceActiveReachable(graph, overlay, originId, "forward");
  const usable = activeNetworkRoads(overlay);
  const distances = referenceShortestDistances(graph, usable, originId);

  const blocking = graph.roads
    .filter((road) => reachable.has(road.fromId) && !reachable.has(road.toId) && !usable(road))
    .map((road) => ({
      road,
      distance: distances.get(road.fromId) as number,
    }))
    .sort((a, b) => a.distance - b.distance || a.road.length_m - b.road.length_m || a.road.ordinal - b.road.ordinal)
    .map(({ road, distance }) => ({
      roadOrdinal: road.ordinal,
      fromId: road.fromId,
      toId: road.toId,
      status: scenarioRoadStatus(overlay, road),
      distanceFromOriginM: distance,
    }));

  return {
    originReachable: isNodeActive(overlay, originId),
    destinationReachable: reachable.has(destinationId),
    originActiveComponentId: components.componentIdByIntersection.get(originId) ?? null,
    destinationActiveComponentId: components.componentIdByIntersection.get(destinationId) ?? null,
    activeIntersectionCount: components.activeIntersectionCount,
    reachableFromOriginCount: reachable.size,
    blockingRoads: blocking,
    floodedIsolatedIntersectionCount: components.floodedIntersectionCount,
  };
}


interface DiagnosisCase {
  readonly graph: GraphSnapshot;
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
  readonly scenario: ScenarioInput;
}

/** True when the flood-safe shortest-path search reports "not found" for the case. */
function hasNoFloodSafePath({ graph, originId, destinationId, scenario }: DiagnosisCase): boolean {
  const indexes = buildGraphIndexes(graph);
  const overlay = classifyScenario(graph, scenario, 1);
  return !shortestPath(indexes, originId, destinationId, { roadFilter: floodSafeRoadFilter(overlay) }).found;
}

/** Number of blocking roads the reference finds (used to select non-trivial fixtures). */
function referenceBlockingCount({ graph, originId, destinationId, scenario }: DiagnosisCase): number {
  return referenceDiagnosis(graph, classifyScenario(graph, scenario, 1), originId, destinationId).blockingRoads.length;
}

/**`n * Runs production diagnosis for a no-flood-safe-path case and compares it with the reference.`n * Returns the diagnosed blocking road ordinals, in order.`n */
function expectDiagnosisMatchesReference({ graph, originId, destinationId, scenario }: DiagnosisCase): number[] {
  const indexes = buildGraphIndexes(graph);
  const overlay = classifyScenario(graph, scenario, 7);
  const outcome = createRoutingEngine(indexes).computeRoute({ originId, destinationId, scenario: overlay }, "flood-safe");
  expect(isNoRouteResult(outcome)).toBe(true);

  const diagnosis = diagnoseNoRoute(graph, indexes, overlay, outcome);
  expect(diagnosis).not.toBeNull();
  if (diagnosis === null) return [];
  const expected = referenceDiagnosis(graph, overlay, originId, destinationId);

  expect(diagnosis.scenarioRevision).toBe(7);
  expect(diagnosis.originId).toBe(originId);
  expect(diagnosis.destinationId).toBe(destinationId);

  // Reachability. No flood-safe path implies the destination is unreachable in the active network too.
  expect(diagnosis.originReachable).toBe(expected.originReachable);
  expect(diagnosis.destinationReachable).toBe(expected.destinationReachable);
  expect(diagnosis.destinationReachable).toBe(false);

  // Active component identifiers (`String(min member id)`, null for a flooded endpoint).
  expect(diagnosis.originActiveComponentId).toBe(expected.originActiveComponentId);
  expect(diagnosis.destinationActiveComponentId).toBe(expected.destinationActiveComponentId);

  // Counts.
  expect(diagnosis.reachableFromOriginCount).toBe(expected.reachableFromOriginCount);
  expect(diagnosis.activeIntersectionCount).toBe(expected.activeIntersectionCount);
  expect(diagnosis.floodedIsolatedIntersectionCount).toBe(expected.floodedIsolatedIntersectionCount);
  expect(diagnosis.floodedIsolatedIntersectionCount).toBe(overlay.floodedIntersectionIds.length);
  expect(diagnosis.verifiedComponentCount).toBe(graph.inventory.componentCount);

  // Ordered blocking frontier: same roads, same order, same status and distance.
  expect(diagnosis.blockingRoads.map((road) => road.roadOrdinal)).toEqual(
    expected.blockingRoads.map((road) => road.roadOrdinal),
  );
  diagnosis.blockingRoads.forEach((road, i) => {
    const want = expected.blockingRoads[i]!;
    expect(road.fromId).toBe(want.fromId);
    expect(road.toId).toBe(want.toId);
    expect(road.status).toBe(want.status);
    expect(road.distanceFromOriginM).not.toBeNull();
    expect(approxEqual(road.distanceFromOriginM as number, want.distanceFromOriginM)).toBe(true);
  });
  return diagnosis.blockingRoads.map((road) => road.roadOrdinal);
}

/** Few exposed intersections, so active networks are large enough to have a frontier. */
const diagnosisCaseArbitrary = scenarioCaseArbitrary({
  minIntersections: 5,
  maxIntersections: 14,
  maxRoads: 60,
  sparseExposure: true,
});

describe("Property 13: Isolation diagnosis reference behavior", () => {
  // Feature: flood-resilience-routing, Property 13: Isolation diagnosis reference behavior
  it("diagnosis agrees with the reference traversal for every fixture with no flood-safe path", () => {
    let diagnosed = 0;
    fc.assert(
      fc.property(diagnosisCaseArbitrary.filter(hasNoFloodSafePath), (fixture) => {
        expectDiagnosisMatchesReference(fixture);
        diagnosed += 1;
      }),
      propertyConfig(13),
    );
    expect(diagnosed).toBeGreaterThan(0);
  });

  // Feature: flood-resilience-routing, Property 13: Isolation diagnosis reference behavior
  it("matches the reference ordered blocking frontier when the frontier has several roads", () => {
    let frontierChecked = 0;
    fc.assert(
      fc.property(
        diagnosisCaseArbitrary.filter((fixture) => hasNoFloodSafePath(fixture) && referenceBlockingCount(fixture) >= 2),
        (fixture) => {
          const blocking = expectDiagnosisMatchesReference(fixture);
          expect(blocking.length).toBeGreaterThanOrEqual(2);
          frontierChecked += 1;
        },
      ),
      propertyConfig(13),
    );
    expect(frontierChecked).toBeGreaterThan(0);
  });

  // Feature: flood-resilience-routing, Property 13: Isolation diagnosis reference behavior
  it("orders blocking roads from one origin side by road length, then ordinal", () => {
    // Origin 1 reaches 2 over a dry road; every submerged road leaves 1 or 2 toward its own sink,
    // so many blocking roads share one origin distance and are ordered by length, then ordinal.
    const lengths = fc.constantFrom(0, 1, 2, 5);
    fc.assert(
      fc.property(
        fc.array(fc.record({ fromTwo: fc.boolean(), length: lengths }), { minLength: 2, maxLength: 8 }),
        (blockers) => {
          const sinkBase = 10;
          const roads = [makeRoad(0, 1, 2, 4)];
          blockers.forEach((blocker, i) => {
            roads.push(makeRoad(i + 1, blocker.fromTwo ? 2 : 1, sinkBase + i, blocker.length, "submerged"));
          });
          const graph = buildGraphSnapshot({
            intersections: [1, 2, ...blockers.map((_, i) => sinkBase + i), 99].map((id) => makeIntersection(id)),
            gauges: [],
            roads,
            floods: [],
          });
          const fixture: DiagnosisCase = {
            graph,
            originId: 1,
            destinationId: 99,
            scenario: { severity: 100, presetId: "custom", nodeIntensity: 1, roadIntensity: 1 },
          };
          expect(hasNoFloodSafePath(fixture)).toBe(true);
          const diagnosed = expectDiagnosisMatchesReference(fixture);
          expect(diagnosed.length).toBe(blockers.length);

          // The expected order, written out from the documented rule.
          const distanceOf = (fromTwo: boolean) => (fromTwo ? 4 : 0);
          const expectedOrder = blockers
            .map((blocker, i) => ({ ordinal: i + 1, ...blocker }))
            .sort(
              (a, b) =>
                distanceOf(a.fromTwo) - distanceOf(b.fromTwo) || a.length - b.length || a.ordinal - b.ordinal,
            )
            .map((blocker) => blocker.ordinal);
          expect(diagnosed).toEqual(expectedOrder);
        },
      ),
      propertyConfig(13),
    );
  });

  // Feature: flood-resilience-routing, Property 13: Isolation diagnosis reference behavior
  it("lists only roads whose far end is outside the origin's reach (example)", () => {
    // 1 -> 2 (dry). Submerged roads 1 -> 2 and 2 -> 1 join two reachable intersections: not blocking.
    // Submerged 2 -> 3 leaves the reach set: blocking. Destination 4 is cut off.
    const graph = buildGraphSnapshot({
      intersections: [1, 2, 3, 4].map((id) => makeIntersection(id)),
      gauges: [],
      roads: [
        makeRoad(0, 1, 2, 10),
        makeRoad(1, 1, 2, 3, "submerged"),
        makeRoad(2, 2, 1, 3, "submerged"),
        makeRoad(3, 2, 3, 6, "submerged"),
        makeRoad(4, 3, 4, 1),
      ],
      floods: [],
    });
    const fixture: DiagnosisCase = {
      graph,
      originId: 1,
      destinationId: 4,
      scenario: { severity: 100, presetId: "custom", nodeIntensity: 1, roadIntensity: 1 },
    };
    expect(hasNoFloodSafePath(fixture)).toBe(true);
    expect(expectDiagnosisMatchesReference(fixture)).toEqual([3]);
    const overlay = classifyScenario(graph, fixture.scenario, 1);
    expect(overlay.submergedRoadOrdinals).toEqual([1, 2, 3]);
    const indexes = buildGraphIndexes(graph);
    const outcome = createRoutingEngine(indexes).computeRoute({ originId: 1, destinationId: 4, scenario: overlay }, "flood-safe");
    const diagnosis = diagnoseNoRoute(graph, indexes, overlay, outcome);
    expect(diagnosis?.blockingRoads.map((road) => [road.roadOrdinal, road.distanceFromOriginM])).toEqual([[3, 10]]);
    expect(diagnosis?.reachableFromOriginCount).toBe(2);
  });
});