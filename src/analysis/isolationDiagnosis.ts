/**
 * Isolation diagnosis (Requirement 7; design.md, "Isolation diagnosis and
 * connectivity").
 *
 * Semantics, all over the active network (active intersections, non-submerged
 * roads with both endpoints active; see `connectedComponents.ts`):
 * - `originReachable`: the origin is a known, active intersection.
 * - `destinationReachable`: the destination is active and the origin can
 *   reach it over directed active roads (found by reverse BFS from the
 *   destination).
 * - Component ids are the weak active components (`String(min member id)`);
 *   a flooded or unknown endpoint has `null`.
 * - `reachableFromOriginCount` counts the forward directed reach set from the
 *   origin, origin included; 0 for a flooded origin.
 * - Blocking roads: directed ROAD relationships that leave the origin-side
 *   reachable set and cannot be used (submerged, or leading into a flooded
 *   intersection) and whose far end is not itself origin-reachable. Each
 *   carries its scenario status and the shortest active distance from the
 *   origin to its origin-side endpoint, ordered by that distance, then
 *   `length_m`, then road ordinal. A flooded or unknown origin has an empty
 *   reachable set and therefore no blocking roads.
 * - `floodedIsolatedIntersectionCount`: intersections removed by flooding
 *   (overlay state `flooded`); 0 whenever no intersection is flooded
 *   (Requirement 7.4).
 * - FloodLine stress: with a stress overlay (or `CompositeActivity`) the
 *   "active network" also excludes disabled intersections and every road
 *   incident to one, and the diagnosis carries `stressRevision`.
 * - `verifiedComponentCount`: the audited distinct `Intersection.component_id`
 *   count carried by the snapshot inventory (150 for the verified graph). It
 *   is source metadata and never changes with the scenario.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphIndexes, GraphSnapshot, IntersectionId } from "../data/graphTypes";
import type { CompositeActivity } from "../scenario/classifyScenario";
import type { ScenarioOverlay, StressOverlay } from "../scenario/scenarioTypes";
import type { BlockingRoad, IsolationDiagnosis } from "./analysisTypes";
import {
  computeActiveComponents,
  computeReachableFromOrigin,
  computeReachingDestination,
  isCompositeActivity,
  isIntersectionActive,
  isRoadActive,
  type ActiveComponents,
  type ConnectivityActivity,
  type ReachabilityIndexes,
} from "./connectedComponents";
import { accountIntersections } from "./fragmentationKpis";
import { PriorityQueue } from "./priorityQueue";

export type { BlockingRoad, IsolationDiagnosis } from "./analysisTypes";

interface QueueEntry {
  readonly distance: number;
  readonly id: IntersectionId;
}

/** Shortest active-road distance in meters from `originId` to each node in `reachable`. */
function shortestActiveDistances(
  indexes: ReachabilityIndexes,
  overlay: ConnectivityActivity,
  originId: IntersectionId,
): Map<IntersectionId, number> {
  const best = new Map<IntersectionId, number>([[originId, 0]]);
  const settled = new Set<IntersectionId>();
  const queue = new PriorityQueue<QueueEntry>((a, b) => a.distance - b.distance || a.id - b.id);
  queue.push({ distance: 0, id: originId });
  for (let entry = queue.pop(); entry !== undefined; entry = queue.pop()) {
    if (settled.has(entry.id)) continue;
    settled.add(entry.id);
    const roads = indexes.roadsByFrom.get(entry.id);
    if (roads === undefined) continue;
    for (let i = 0; i < roads.length; i += 1) {
      const road = roads[i]!;
      if (settled.has(road.toId) || !isRoadActive(overlay, road)) continue;
      const candidate = entry.distance + road.length_m;
      const known = best.get(road.toId);
      if (known === undefined || candidate < known) {
        best.set(road.toId, candidate);
        queue.push({ distance: candidate, id: road.toId });
      }
    }
  }
  return best;
}

/** Roads leaving `reachable` that cannot be used, ordered by distance, length, ordinal. */
function findBlockingRoads(
  indexes: ReachabilityIndexes,
  overlay: ConnectivityActivity,
  scenario: ScenarioOverlay,
  originId: IntersectionId,
  reachable: ReadonlySet<IntersectionId>,
): BlockingRoad[] {
  const candidates: Array<{ road: BlockingRoad; lengthM: number }> = [];
  for (const nodeId of reachable) {
    const roads = indexes.roadsByFrom.get(nodeId);
    if (roads === undefined) continue;
    for (let i = 0; i < roads.length; i += 1) {
      const road = roads[i]!;
      if (reachable.has(road.toId) || isRoadActive(overlay, road)) continue;
      candidates.push({
        road: {
          roadOrdinal: road.ordinal,
          fromId: road.fromId,
          toId: road.toId,
          status: scenario.roadState.get(road.ordinal) ?? "dry",
          distanceFromOriginM: null,
        },
        lengthM: road.length_m,
      });
    }
  }
  if (candidates.length === 0) return [];

  const distances = shortestActiveDistances(indexes, overlay, originId);
  const withDistance = candidates.map(({ road, lengthM }) => ({
    road: { ...road, distanceFromOriginM: distances.get(road.fromId) ?? null },
    lengthM,
  }));
  withDistance.sort(
    (a, b) =>
      (a.road.distanceFromOriginM ?? Number.POSITIVE_INFINITY) - (b.road.distanceFromOriginM ?? Number.POSITIVE_INFINITY) ||
      a.lengthM - b.lengthM ||
      a.road.roadOrdinal - b.road.roadOrdinal,
  );
  return withDistance.map((entry) => entry.road);
}

/**
 * Diagnoses why `destinationId` may be unreachable from `originId` in the
 * current scenario. Pass `components` when already computed for the same
 * snapshot, overlay, and stress to skip recomputation.
 *
 * Stress (FloodLine): pass a `CompositeActivity` as `overlay`, or a
 * `ScenarioOverlay` plus `stress`, to diagnose over the composite network.
 * Disabled intersections are inactive, roads incident to them are blocking
 * roads when they leave the origin-side reachable set (their scenario status
 * is reported unchanged), and the diagnosis carries `stressRevision`.
 * `floodedIsolatedIntersectionCount` stays scenario-flooded only. Without
 * stress the result is identical to the flood-only diagnosis and has no
 * `stressRevision`.
 */
export function diagnoseIsolation(
  snapshot: Pick<GraphSnapshot, "intersections" | "roads" | "inventory">,
  indexes: GraphIndexes,
  overlay: ScenarioOverlay | CompositeActivity,
  originId: IntersectionId,
  destinationId: IntersectionId,
  components?: ActiveComponents,
  stress?: StressOverlay,
): IsolationDiagnosis {
  let scenario: ScenarioOverlay;
  let stressOverlay: StressOverlay | undefined;
  if (isCompositeActivity(overlay)) {
    scenario = overlay.scenario;
    stressOverlay = overlay.stress;
  } else {
    scenario = overlay;
    stressOverlay = stress;
  }
  const activity: ConnectivityActivity = stressOverlay === undefined ? scenario : { scenario, stress: stressOverlay };

  const active = components ?? computeActiveComponents(snapshot, scenario, stressOverlay);

  const originKnown = indexes.intersectionById.has(originId);
  const destinationKnown = indexes.intersectionById.has(destinationId);
  const originActive = originKnown && isIntersectionActive(activity, originId);
  const destinationActive = destinationKnown && isIntersectionActive(activity, destinationId);

  const reachableFromOrigin = originActive
    ? computeReachableFromOrigin(indexes, activity, originId)
    : new Set<IntersectionId>();
  const reachingDestination = destinationActive
    ? computeReachingDestination(indexes, activity, destinationId)
    : new Set<IntersectionId>();

  const floodedIsolatedIntersectionCount =
    stressOverlay === undefined
      ? active.floodedIntersectionCount
      : accountIntersections(snapshot.intersections, activity).scenarioFlooded;

  return {
    scenarioRevision: scenario.revision,
    ...(stressOverlay === undefined ? {} : { stressRevision: stressOverlay.revision }),
    originId,
    destinationId,
    originReachable: originActive,
    destinationReachable: originActive && destinationActive && reachingDestination.has(originId),
    originActiveComponentId: active.componentIdByIntersection.get(originId) ?? null,
    destinationActiveComponentId: active.componentIdByIntersection.get(destinationId) ?? null,
    activeIntersectionCount: active.activeIntersectionCount,
    reachableFromOriginCount: reachableFromOrigin.size,
    blockingRoads: findBlockingRoads(indexes, activity, scenario, originId, reachableFromOrigin),
    floodedIsolatedIntersectionCount,
    verifiedComponentCount: snapshot.inventory.componentCount,
  };
}
