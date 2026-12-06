/**
 * Pure view model for the Command Center: the essentials on the left and the map geometry in the
 * center. Built from the reducer's current results and the graph; nothing here renders or dispatches.
 *
 * "Stranded roads" are the active roads that were reachable from the origin before the current
 * closures and are not reachable now. Closures that do not change reachability strand nothing.
 */
import { isNoRouteResult, type RouteOutcome, type RouteResult } from "../../analysis/analysisTypes";
import { computeReachableFromOrigin } from "../../analysis/connectedComponents";
import type { RouteAwareImpact } from "../../analysis/routeImpact";
import { createRoutingEngine } from "../../analysis/routingEngine";
import type { GraphIndexes, IntersectionId, RoadRecord } from "../../data/graphTypes";
import { getIntersectionLandmark } from "../../data/ashevilleLandmarks";
import { isCompositeRoadActive, type CompositeActivity } from "../../scenario/classifyScenario";
import type { ScenarioOverlay, StressOverlay } from "../../scenario/scenarioTypes";
import { createInitialStressOverlay } from "../../scenario/stressController";
import {
  corridorIntersections,
  selectCriticalJunctions,
  type CriticalJunction,
} from "./chokepoints";

export type LatLng = [number, number];

/** Map segments drawn per overlay are capped so a large cut cannot stall the map. */
export const MAX_DRAWN_SEVERED_ROADS = 800;
export const MAX_DRAWN_HALOS = 80;

export interface CommandCenterInput {
  readonly indexes: GraphIndexes;
  readonly scenario: ScenarioOverlay | null;
  readonly stress: StressOverlay;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  readonly baselineRoute: RouteOutcome | null;
  readonly floodSafeRoute: RouteOutcome | null;
  readonly lccSize: number | null;
  readonly impacts: readonly RouteAwareImpact[];
  readonly activeComponentCount: number | null;
}

export interface Stranding {
  readonly severedNodeIds: ReadonlySet<IntersectionId>;
  readonly strandedRoads: readonly RoadRecord[];
}

export interface MapPoint {
  readonly id: IntersectionId;
  readonly name: string;
  readonly at: LatLng;
}

export interface MapBeacon extends MapPoint {
  readonly rank: number;
  readonly label: CriticalJunction["label"];
  readonly severedNodes: number;
  readonly detourDeltaM: number | null;
}

export interface CommandMapModel {
  readonly origin: MapPoint | null;
  readonly destination: MapPoint | null;
  /** Flood-safe route (emerald) as lat/lon points, or null when there is no route. */
  readonly safeRoute: readonly LatLng[] | null;
  /** Baseline route (crimson) as lat/lon points, or null when there is no route. */
  readonly unsafeRoute: readonly LatLng[] | null;
  readonly severedRoads: readonly (readonly [LatLng, LatLng])[];
  readonly severedRoadTotal: number;
  readonly severedNodeTotal: number;
  readonly floodHalos: readonly MapPoint[];
  readonly hazards: readonly MapPoint[];
  readonly beacons: readonly MapBeacon[];
  /** Stressed flood-safe distance minus the flood-safe distance with no closures; null when unknown. */
  readonly detourDeltaM: number | null;
  readonly safeRouteDistanceM: number | null;
  readonly isolated: boolean;
}

export interface EssentialsView {
  readonly safeRouteLabel: string;
  readonly safeRouteIsolated: boolean;
  readonly safeRouteDetail: string;
  readonly islandCount: number | null;
  readonly strandedRoadCount: number | null;
  readonly severedNodeCount: number | null;
  readonly junctions: readonly CriticalJunction[];
  readonly disabledCount: number;
  readonly floodedCount: number | null;
}

export interface CommandCenterView {
  readonly essentials: EssentialsView;
  readonly map: CommandMapModel;
  readonly stranding: Stranding | null;
}

const EMPTY_STRESS: StressOverlay = createInitialStressOverlay();

export function formatKm(meters: number): string {
  return `${(meters / 1000).toFixed(2)} km`;
}

function signedKm(meters: number): string {
  const km = (meters / 1000).toFixed(2);
  return `${meters >= 0 ? "+" : ""}${km} km`;
}

/** Newly stranded roads and intersections caused by the current closures, against the flood-only network. */
export function analyzeStranding(
  indexes: GraphIndexes,
  scenario: ScenarioOverlay,
  stress: StressOverlay,
  originId: IntersectionId,
): Stranding {
  const before: CompositeActivity = { scenario, stress: EMPTY_STRESS };
  const after: CompositeActivity = { scenario, stress };
  const reachableBefore = computeReachableFromOrigin(indexes, before, originId);
  const reachableAfter = computeReachableFromOrigin(indexes, after, originId);
  const severedNodeIds = new Set<IntersectionId>();
  for (const id of reachableBefore) if (!reachableAfter.has(id)) severedNodeIds.add(id);
  const strandedRoads: RoadRecord[] = [];
  if (severedNodeIds.size > 0) {
    for (const roads of indexes.roadsByFrom.values()) {
      for (const road of roads) {
        if (!isCompositeRoadActive(before, road)) continue;
        if (!reachableBefore.has(road.fromId)) continue;
        if (!reachableAfter.has(road.fromId) || !reachableAfter.has(road.toId)) strandedRoads.push(road);
      }
    }
  }
  return { severedNodeIds, strandedRoads };
}

function pointFor(indexes: GraphIndexes, id: IntersectionId, name: string): MapPoint | null {
  const node = indexes.intersectionById.get(id);
  if (node === undefined) return null;
  return { id, name, at: [node.lat, node.lon] };
}

function nameFor(id: IntersectionId): string {
  const landmark = getIntersectionLandmark(id);
  return landmark === null ? `Intersection #${id}` : landmark.name;
}

function routeLatLngs(indexes: GraphIndexes, route: RouteOutcome | null): LatLng[] | null {
  if (route === null || isNoRouteResult(route)) return null;
  const points: LatLng[] = [];
  for (const id of (route as RouteResult).intersectionIds) {
    const node = indexes.intersectionById.get(id);
    if (node !== undefined) points.push([node.lat, node.lon]);
  }
  return points.length >= 2 ? points : null;
}

function safeDistance(route: RouteOutcome | null): number | null {
  return route === null || isNoRouteResult(route) ? null : (route as RouteResult).totalDistanceM;
}

export function buildCommandCenterView(input: CommandCenterInput): CommandCenterView {
  const { indexes, scenario, stress, originId, destinationId } = input;
  const disabledIds = [...stress.disabledIntersectionSet].sort((a, b) => a - b);
  const corridor = corridorIntersections([input.baselineRoute, input.floodSafeRoute], indexes);
  const safeIds = new Set<IntersectionId>(
    input.floodSafeRoute !== null && !isNoRouteResult(input.floodSafeRoute)
      ? (input.floodSafeRoute as RouteResult).intersectionIds
      : [],
  );
  const endpoints = [originId, destinationId].filter((id): id is IntersectionId => id !== null);

  const junctions =
    input.lccSize === null
      ? []
      : selectCriticalJunctions({
          impacts: input.impacts,
          lccSize: input.lccSize,
          corridor,
          safeRouteIds: safeIds,
          endpointIds: endpoints,
        });

  const stranding =
    scenario !== null && originId !== null && indexes.intersectionById.has(originId)
      ? analyzeStranding(indexes, scenario, stress, originId)
      : null;

  // Flood-safe distance with no closures, so a closure's detour can be shown as a delta.
  let detourDeltaM: number | null = null;
  const stressedSafe = safeDistance(input.floodSafeRoute);
  if (stressedSafe !== null && scenario !== null && originId !== null && destinationId !== null) {
    if (disabledIds.length === 0) {
      detourDeltaM = 0;
    } else {
      const unstressed = createRoutingEngine(indexes).computeRoute(
        { originId, destinationId, scenario },
        "flood-safe",
      );
      const unstressedDistance = safeDistance(unstressed);
      if (unstressedDistance !== null) detourDeltaM = stressedSafe - unstressedDistance;
    }
  }

  const isolated = input.floodSafeRoute !== null && isNoRouteResult(input.floodSafeRoute);
  const safeRouteDistanceM = stressedSafe;
  const floodedIds = scenario?.floodedIntersectionIds ?? [];
  const halos: MapPoint[] = [];
  for (const id of floodedIds) {
    if (halos.length >= MAX_DRAWN_HALOS) break;
    if (!corridor.has(id)) continue;
    const point = pointFor(indexes, id, nameFor(id));
    if (point !== null) halos.push(point);
  }

  const hazards: MapPoint[] = [];
  for (const id of disabledIds.slice(0, 20)) {
    const point = pointFor(indexes, id, nameFor(id));
    if (point !== null) hazards.push(point);
  }

  const beacons: MapBeacon[] = [];
  for (const junction of junctions) {
    const point = pointFor(indexes, junction.intersectionId, junction.name);
    if (point === null) continue;
    beacons.push({
      ...point,
      rank: junction.rank,
      label: junction.label,
      severedNodes: junction.severedNodes,
      detourDeltaM: junction.detourDeltaM,
    });
  }

  const severedRoads: (readonly [LatLng, LatLng])[] = [];
  for (const road of stranding?.strandedRoads ?? []) {
    if (severedRoads.length >= MAX_DRAWN_SEVERED_ROADS) break;
    const from = indexes.intersectionById.get(road.fromId);
    const to = indexes.intersectionById.get(road.toId);
    if (from !== undefined && to !== undefined) severedRoads.push([[from.lat, from.lon], [to.lat, to.lon]]);
  }

  const origin = originId === null ? null : pointFor(indexes, originId, nameFor(originId));
  const destination = destinationId === null ? null : pointFor(indexes, destinationId, nameFor(destinationId));
  const safeRoute = routeLatLngs(indexes, input.floodSafeRoute);
  const unsafeRoute = routeLatLngs(indexes, input.baselineRoute);

  const baselineDistance = safeDistance(input.baselineRoute);
  const safeDetail = isolated
    ? "No open flood-safe route between the endpoints"
    : stressedSafe === null
      ? "Waiting for the current analysis"
      : baselineDistance === null
        ? "Baseline route unavailable"
        : `Baseline ${formatKm(baselineDistance)}, ${detourDeltaM === null ? "delta pending" : `${signedKm(detourDeltaM)} from closures`}`;

  const essentials: EssentialsView = {
    safeRouteLabel: isolated ? "ISOLATED" : stressedSafe === null ? "--" : formatKm(stressedSafe),
    safeRouteIsolated: isolated,
    safeRouteDetail: safeDetail,
    islandCount: input.activeComponentCount,
    strandedRoadCount: stranding === null ? null : stranding.strandedRoads.length,
    severedNodeCount: stranding === null ? null : stranding.severedNodeIds.size,
    junctions,
    disabledCount: disabledIds.length,
    floodedCount: scenario === null ? null : floodedIds.length,
  };

  const map: CommandMapModel = {
    origin,
    destination,
    safeRoute,
    unsafeRoute,
    severedRoads,
    severedRoadTotal: stranding?.strandedRoads.length ?? 0,
    severedNodeTotal: stranding?.severedNodeIds.size ?? 0,
    floodHalos: halos,
    hazards,
    beacons,
    detourDeltaM,
    safeRouteDistanceM,
    isolated,
  };
  return { essentials, map, stranding };
}
