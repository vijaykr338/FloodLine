/**
 * Route metrics (Requirement 6.2, 6.4; design.md, "Route models and
 * algorithms" and "Derived result invariants").
 *
 * Given a complete path (road ordinals plus intersection ids), computes:
 * - `totalDistanceM`: `ROAD.length_m` summed left to right in path order, so
 *   the value equals what `shortestPath` accumulates;
 * - `roadCount`: number of path roads;
 * - `statusCounts`: scenario status of each path road (`dry`, `frontier`,
 *   `submerged`); the three counts always sum to `roadCount`. A road with no
 *   overlay entry counts as `dry` (the convention used by routing and
 *   connectivity);
 * - `frontierRoadOrdinals`: the `frontier` roads on the path, in travel order.
 *
 * Statuses always come from the scenario overlay, never from the audited
 * `RoadRecord.status`, so a baseline route reports the simulated status of
 * every road it uses without excluding any.
 *
 * Nothing here returns a partial path: `assertCompletePath` throws when the
 * path does not join the requested endpoints through existing roads, and an
 * unknown road ordinal throws instead of being skipped.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphIndexes, IntersectionId, RoadRecord, RoadStatus } from "../data/graphTypes";
import type { ScenarioOverlay } from "../scenario/scenarioTypes";
import type { RouteKind, RouteResult } from "./analysisTypes";

/** The part of `ScenarioOverlay` route metrics read. */
export type RouteStatusSource = Pick<ScenarioOverlay, "roadState">;

export interface RouteMetrics {
  readonly totalDistanceM: number;
  readonly roadCount: number;
  readonly statusCounts: Readonly<Record<RoadStatus, number>>;
  readonly frontierRoadOrdinals: readonly number[];
}

/** A path as produced by `shortestPath`. */
export interface RoutePath {
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
  readonly roadOrdinals: readonly number[];
  readonly intersectionIds: readonly IntersectionId[];
}

// ---------------------------------------------------------------------------
// Road lookup by ordinal
// ---------------------------------------------------------------------------

const ordinalIndexCache = new WeakMap<GraphIndexes, ReadonlyMap<number, RoadRecord>>();

/** Every indexed road by ordinal. Built once per `GraphIndexes`. */
export function roadsByOrdinalFor(indexes: GraphIndexes): ReadonlyMap<number, RoadRecord> {
  const cached = ordinalIndexCache.get(indexes);
  if (cached !== undefined) return cached;
  const byOrdinal = new Map<number, RoadRecord>();
  for (const roads of indexes.roadsByFrom.values()) {
    for (const road of roads) byOrdinal.set(road.ordinal, road);
  }
  ordinalIndexCache.set(indexes, byOrdinal);
  return byOrdinal;
}

function roadForOrdinal(roadsByOrdinal: ReadonlyMap<number, RoadRecord>, ordinal: number): RoadRecord {
  const road = roadsByOrdinal.get(ordinal);
  if (road === undefined) throw new RangeError(`Route references unknown ROAD ordinal ${String(ordinal)}`);
  return road;
}

// ---------------------------------------------------------------------------
// Path validation
// ---------------------------------------------------------------------------

/**
 * Throws `RangeError` unless `path` is a complete route: it starts at
 * `originId`, ends at `destinationId`, has one more intersection than roads,
 * and every road exists and joins its two neighboring intersections in the
 * travel direction. A zero-road path is complete only when origin equals
 * destination.
 */
export function assertCompletePath(path: RoutePath, roadsByOrdinal: ReadonlyMap<number, RoadRecord>): void {
  const { roadOrdinals, intersectionIds } = path;
  if (intersectionIds.length !== roadOrdinals.length + 1) {
    throw new RangeError("Route must list exactly one more intersection than roads");
  }
  if (intersectionIds[0] !== path.originId) throw new RangeError("Route does not start at the origin");
  if (intersectionIds[intersectionIds.length - 1] !== path.destinationId) {
    throw new RangeError("Route does not end at the destination");
  }
  for (let i = 0; i < roadOrdinals.length; i += 1) {
    const road = roadForOrdinal(roadsByOrdinal, roadOrdinals[i] as number);
    if (road.fromId !== intersectionIds[i] || road.toId !== intersectionIds[i + 1]) {
      throw new RangeError(`ROAD ordinal ${String(road.ordinal)} does not join route intersections ${String(i)} and ${String(i + 1)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

/**
 * Distance, counts, and frontier roads for `roadOrdinals`. Throws
 * `RangeError` for an unknown ordinal or a non-finite or negative
 * `length_m`; the result is never computed from a subset of the path.
 */
export function computeRouteMetrics(
  roadOrdinals: readonly number[],
  roadsByOrdinal: ReadonlyMap<number, RoadRecord>,
  overlay: RouteStatusSource,
): RouteMetrics {
  let totalDistanceM = 0;
  let dry = 0;
  let frontier = 0;
  let submerged = 0;
  const frontierRoadOrdinals: number[] = [];

  for (const ordinal of roadOrdinals) {
    const road = roadForOrdinal(roadsByOrdinal, ordinal);
    if (!Number.isFinite(road.length_m) || road.length_m < 0) {
      throw new RangeError(`ROAD ordinal ${String(ordinal)} has a length that is not a finite non-negative number`);
    }
    totalDistanceM += road.length_m;
    const status = overlay.roadState.get(ordinal) ?? "dry";
    if (status === "frontier") {
      frontier += 1;
      frontierRoadOrdinals.push(ordinal);
    } else if (status === "submerged") {
      submerged += 1;
    } else {
      dry += 1;
    }
  }

  return Object.freeze({
    totalDistanceM,
    roadCount: roadOrdinals.length,
    statusCounts: Object.freeze({ dry, frontier, submerged }),
    frontierRoadOrdinals: Object.freeze(frontierRoadOrdinals),
  });
}

export interface AssembleRouteInput {
  readonly kind: RouteKind;
  readonly path: RoutePath;
  readonly roadsByOrdinal: ReadonlyMap<number, RoadRecord>;
  readonly overlay: ScenarioOverlay;
  /** Stamped on the result as `stressRevision` when defined; omitted otherwise. */
  readonly stressRevision?: number;
}

/**
 * Validates the path and returns a frozen `RouteResult` stamped with the
 * overlay's scenario revision (and the stress revision when supplied). Throws
 * `RangeError` for an incomplete path.
 */
export function assembleRouteResult({
  kind,
  path,
  roadsByOrdinal,
  overlay,
  stressRevision,
}: AssembleRouteInput): RouteResult {
  assertCompletePath(path, roadsByOrdinal);
  const metrics = computeRouteMetrics(path.roadOrdinals, roadsByOrdinal, overlay);
  return Object.freeze({
    kind,
    originId: path.originId,
    destinationId: path.destinationId,
    roadOrdinals: Object.freeze(path.roadOrdinals.slice()),
    intersectionIds: Object.freeze(path.intersectionIds.slice()),
    totalDistanceM: metrics.totalDistanceM,
    roadCount: metrics.roadCount,
    statusCounts: metrics.statusCounts,
    frontierRoadOrdinals: metrics.frontierRoadOrdinals,
    scenarioRevision: overlay.revision,
    ...(stressRevision === undefined ? {} : { stressRevision }),
  });
}

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

const METERS_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

/**
 * Meters for display, e.g. `1,234.5 m`. Fixed `en-US` grouping keeps the text
 * identical across machines. Always meters, never travel time. A value that
 * is not a finite non-negative number gives `Unavailable` rather than a
 * fabricated figure.
 */
export function formatMeters(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return "Unavailable";
  return `${METERS_FORMAT.format(meters + 0)} m`; // `+ 0` turns -0 into 0
}
