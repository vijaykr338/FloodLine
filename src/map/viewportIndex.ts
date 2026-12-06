/**
 * Viewport candidate lookup for the map (design.md, "Leaflet map components
 * and layer strategy"; Requirements 3.1, 3.5).
 *
 * The index answers "which roads, intersections, and gauges could be drawn
 * inside this bounding box?" without scanning the whole graph:
 *
 * - Roads are 2-point straight polylines from their endpoint coordinates. A
 *   road is indexed only when both endpoint intersections exist and have
 *   renderable coordinates; the others are skipped and counted (see
 *   `MapDataWarnings`). Roads are bucketed by bounding box into a dense grid
 *   whose cell count is bounded, stored as flat typed arrays.
 * - Intersections reuse `GraphIndexes.spatialGrid`.
 * - A gauge is located at its linked intersection's coordinates.
 *
 * Results are deterministic: ids and ordinals come back ascending, and
 * thinning keeps a stable subset (it depends on the entity id, not on query
 * order, so panning does not reshuffle which roads survive).
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import { isRenderableCoordinate } from "../data/spatialGrid";
import type {
  CoordinateBounds,
  GraphIndexes,
  HwmId,
  IntersectionId,
  MapDataWarnings,
  RoadRecord,
  RoadStatus,
} from "../data/graphTypes";

export interface LatLon {
  readonly lat: number;
  readonly lon: number;
}

/** A drawable road: two valid endpoint coordinates and its audited status. */
export interface RoadSegment {
  readonly ordinal: number;
  readonly from: LatLon;
  readonly to: LatLon;
  /** Audited `ROAD.status`; scenario status comes from the overlay. */
  readonly status: RoadStatus;
}

/** Drawing budget and thinning policy for `queryViewport`. All fields are optional. */
export interface ViewportQueryOptions {
  /** Leaflet zoom level. Undefined disables zoom gating (caps still apply). */
  readonly zoom?: number;
  /** Intersections below this zoom are hidden unless pinned. Default 14. */
  readonly intersectionMinZoom?: number;
  /** Cap on returned roads. Default 2500. */
  readonly maxRoads?: number;
  /** Cap on returned intersections. Default 1000. */
  readonly maxIntersections?: number;
  /** Cap on returned gauges. Default 500 (covers all 477 audited gauges). */
  readonly maxGauges?: number;
  /** Roads kept first when thinning (for example route and non-dry roads). Must still be inside the viewport. */
  readonly priorityRoadOrdinals?: ReadonlySet<number>;
  /** When given, only roads for which it returns true are candidates (for example non-dry roads only). */
  readonly roadOrdinalFilter?: (ordinal: number) => boolean;
  /** Intersections shown even below `intersectionMinZoom` and kept first when thinning (selected, route, flooded). */
  readonly priorityIntersectionIds?: ReadonlySet<IntersectionId>;
  readonly priorityGaugeHwmIds?: ReadonlySet<HwmId>;
}

export const DEFAULT_VIEWPORT_LIMITS = Object.freeze({
  maxRoads: 2500,
  maxIntersections: 1000,
  maxGauges: 500,
  intersectionMinZoom: 14,
});

export interface ViewportEntityCounts {
  readonly roads: number;
  readonly intersections: number;
  readonly gauges: number;
}

/** Entities that could never be drawn because a coordinate is missing or invalid (not viewport specific). */
export interface MapOmissionCounts extends ViewportEntityCounts {
  readonly total: number;
}

export interface ViewportQueryResult {
  /** Ascending road ordinals to draw. */
  readonly roadOrdinals: readonly number[];
  /** Ascending intersection ids to draw. */
  readonly intersectionIds: readonly IntersectionId[];
  /** Ascending `hwm_id`s to draw. */
  readonly gaugeHwmIds: readonly HwmId[];
  /** Valid entities inside the viewport before the zoom and cap policy. */
  readonly candidateCounts: ViewportEntityCounts;
  /** Valid in-viewport entities not returned because of the zoom gate or a cap. */
  readonly thinnedCounts: ViewportEntityCounts;
  /** True when intersections were suppressed by `intersectionMinZoom`. */
  readonly intersectionsHiddenByZoom: boolean;
  /** Entities omitted for invalid coordinates. Also available as `ViewportIndex.omissions`. */
  readonly invalidOmissions: MapOmissionCounts;
}

export interface ViewportIndex {
  /** Roads with two valid endpoints (those that can be drawn). */
  readonly drawableRoadCount: number;
  /** Gauges whose linked intersection has valid coordinates. */
  readonly drawableGaugeCount: number;
  /** Intersections with valid coordinates. */
  readonly drawableIntersectionCount: number;
  /** Counts of entities omitted for invalid coordinates (Requirement 3.5). */
  readonly omissions: MapOmissionCounts;
  readonly warnings: MapDataWarnings;
  /** Ascending `hwm_id`s of gauges with a valid location. */
  readonly gaugeHwmIds: readonly HwmId[];
  /** Valid coordinate of an intersection, or null when unknown or invalid. */
  intersectionCoordinate(id: IntersectionId): LatLon | null;
  /** Gauge location (its linked intersection's coordinate), or null when unavailable. */
  gaugeCoordinate(hwmId: HwmId): LatLon | null;
  /** Intersection linked to the gauge by `FLOODS`, whether or not it has valid coordinates. */
  gaugeIntersectionId(hwmId: HwmId): IntersectionId | null;
  /** Straight endpoint polyline of a drawable road, or null for unknown or omitted roads. */
  roadSegment(ordinal: number): RoadSegment | null;
  queryViewport(bounds: CoordinateBounds, options?: ViewportQueryOptions): ViewportQueryResult;
}

export interface ViewportIndexOptions {
  /** Preferred road grid cell edge in degrees. Default 0.01. Grown automatically to bound the cell count. */
  readonly cellSizeDegrees?: number;
  /** Upper bound on the number of road grid cells. Default 262,144. */
  readonly maxCells?: number;
}

const DEFAULT_ROAD_CELL_DEGREES = 0.01;
const DEFAULT_MAX_CELLS = 262_144;
const STATUS_CODES: readonly RoadStatus[] = ["dry", "frontier", "submerged"];

function statusCode(status: RoadStatus): number {
  return status === "submerged" ? 2 : status === "frontier" ? 1 : 0;
}

function isUsableBounds(bounds: CoordinateBounds): boolean {
  const { minLat, maxLat, minLon, maxLon } = bounds;
  return (
    !Number.isNaN(minLat) && !Number.isNaN(maxLat) && !Number.isNaN(minLon) && !Number.isNaN(maxLon) &&
    minLat <= maxLat && minLon <= maxLon
  );
}

/** Grows (or, with a negative fraction, shrinks) bounds by `fraction` of each side's span, so panning does not pop edge content. */
export function padBounds(bounds: CoordinateBounds, fraction: number): CoordinateBounds {
  const dLat = (bounds.maxLat - bounds.minLat) * fraction;
  const dLon = (bounds.maxLon - bounds.minLon) * fraction;
  return {
    minLat: bounds.minLat - dLat,
    maxLat: bounds.maxLat + dLat,
    minLon: bounds.minLon - dLon,
    maxLon: bounds.maxLon + dLon,
  };
}

/**
 * Keeps at most `budget` of the ascending `candidates`: priority items first,
 * then a stable subset of the rest (items whose id is a multiple of the thinning
 * stride), trimmed evenly if the subset still exceeds the budget. Ascending output.
 */
function thin(
  candidates: readonly number[],
  budget: number,
  priority: ReadonlySet<number> | undefined,
): number[] {
  if (candidates.length <= budget) return candidates.slice();
  const cap = Math.max(0, Math.floor(budget));
  const chosen: number[] = [];
  const rest: number[] = [];
  if (priority !== undefined && priority.size > 0) {
    for (const item of candidates) (priority.has(item) ? chosen : rest).push(item);
  } else {
    for (const item of candidates) rest.push(item);
  }
  if (chosen.length >= cap) return chosen.slice(0, cap);

  const room = cap - chosen.length;
  if (room > 0 && rest.length > 0) {
    const stride = Math.ceil(rest.length / room);
    let kept = rest.filter((item) => (((item % stride) + stride) % stride) === 0);
    if (kept.length > room) {
      const source = kept;
      kept = [];
      for (let j = 0; j < room; j += 1) kept.push(source[Math.floor((j * source.length) / room)] as number);
    }
    for (const item of kept) chosen.push(item);
    chosen.sort((a, b) => a - b);
  }
  return chosen;
}

/**
 * Builds the viewport index. `roads` is the snapshot's road list; the
 * intersection, gauge, and warning data come from `indexes`. Typical cost on
 * the audited graph is a few tens of milliseconds; a viewport query is
 * proportional to the content inside the viewport.
 */
export function buildViewportIndex(
  roads: readonly RoadRecord[],
  indexes: GraphIndexes,
  options: ViewportIndexOptions = {},
): ViewportIndex {
  const { intersectionById, floodIntersectionByHwmId, gaugeByHwmId, spatialGrid, mapWarnings } = indexes;

  // --- Intersection coordinates ------------------------------------------------
  const coordinateOf = (id: IntersectionId): LatLon | null => {
    const node = intersectionById.get(id);
    if (node === undefined || !isRenderableCoordinate(node.lat, node.lon)) return null;
    return { lat: node.lat, lon: node.lon };
  };

  // --- Gauges --------------------------------------------------------------------
  const gaugeIds: HwmId[] = [];
  const gaugeLat: number[] = [];
  const gaugeLon: number[] = [];
  const sortedHwm = Array.from(gaugeByHwmId.keys()).sort((a, b) => a - b);
  for (const hwm of sortedHwm) {
    const target = floodIntersectionByHwmId.get(hwm);
    const at = target === undefined ? null : coordinateOf(target);
    if (at === null) continue;
    gaugeIds.push(hwm);
    gaugeLat.push(at.lat);
    gaugeLon.push(at.lon);
  }
  const gaugeSlot = new Map<HwmId, number>();
  gaugeIds.forEach((hwm, slot) => gaugeSlot.set(hwm, slot));

  // --- Roads ---------------------------------------------------------------------
  const ordered = roads.every((road, i) => i === 0 || (roads[i - 1] as RoadRecord).ordinal <= road.ordinal)
    ? roads
    : roads.slice().sort((a, b) => a.ordinal - b.ordinal);

  const ordinals: number[] = [];
  const fromLat: number[] = [];
  const fromLon: number[] = [];
  const toLat: number[] = [];
  const toLon: number[] = [];
  const statuses: number[] = [];
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const road of ordered) {
    const a = coordinateOf(road.fromId);
    const b = coordinateOf(road.toId);
    if (a === null || b === null) continue;
    ordinals.push(road.ordinal);
    fromLat.push(a.lat);
    fromLon.push(a.lon);
    toLat.push(b.lat);
    toLon.push(b.lon);
    statuses.push(statusCode(road.status));
    minLat = Math.min(minLat, a.lat, b.lat);
    maxLat = Math.max(maxLat, a.lat, b.lat);
    minLon = Math.min(minLon, a.lon, b.lon);
    maxLon = Math.max(maxLon, a.lon, b.lon);
  }
  const roadCount = ordinals.length;

  // Dense grid sized so the cell count stays bounded whatever the extent.
  const maxCells = Math.max(1, options.maxCells ?? DEFAULT_MAX_CELLS);
  let cell = options.cellSizeDegrees ?? DEFAULT_ROAD_CELL_DEGREES;
  if (!Number.isFinite(cell) || cell <= 0) {
    throw new RangeError(`cellSizeDegrees must be a finite number greater than 0 (received ${String(cell)})`);
  }
  let width = 1;
  let height = 1;
  if (roadCount > 0) {
    for (;;) {
      width = Math.floor((maxLon - minLon) / cell) + 1;
      height = Math.floor((maxLat - minLat) / cell) + 1;
      if (width * height <= maxCells) break;
      cell *= 2;
    }
  }
  const cellX = (lon: number): number => Math.min(width - 1, Math.max(0, Math.floor((lon - minLon) / cell)));
  const cellY = (lat: number): number => Math.min(height - 1, Math.max(0, Math.floor((lat - minLat) / cell)));

  // Two-pass CSR layout: cellStart[c]..cellStart[c + 1] indexes into cellRoads.
  const cellStart = new Uint32Array(roadCount === 0 ? 2 : width * height + 1);
  const forEachCell = (i: number, visit: (cellIndex: number) => void): void => {
    const x0 = cellX(Math.min(fromLon[i] as number, toLon[i] as number));
    const x1 = cellX(Math.max(fromLon[i] as number, toLon[i] as number));
    const y0 = cellY(Math.min(fromLat[i] as number, toLat[i] as number));
    const y1 = cellY(Math.max(fromLat[i] as number, toLat[i] as number));
    for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) visit(y * width + x);
  };
  for (let i = 0; i < roadCount; i += 1) forEachCell(i, (c) => { cellStart[c + 1] = (cellStart[c + 1] as number) + 1; });
  for (let c = 1; c < cellStart.length; c += 1) cellStart[c] = (cellStart[c] as number) + (cellStart[c - 1] as number);
  const cellRoads = new Uint32Array(cellStart[cellStart.length - 1] as number);
  const fill = new Uint32Array(cellStart.length - 1);
  for (let i = 0; i < roadCount; i += 1) {
    forEachCell(i, (c) => {
      cellRoads[(cellStart[c] as number) + (fill[c] as number)] = i;
      fill[c] = (fill[c] as number) + 1;
    });
  }

  const stamp = new Uint32Array(roadCount);
  let stampCounter = 0;

  const roadSlot = (ordinal: number): number => {
    let lo = 0;
    let hi = roadCount - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const value = ordinals[mid] as number;
      if (value === ordinal) return mid;
      if (value < ordinal) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  };

  const roadCandidates = (bounds: CoordinateBounds): number[] => {
    if (roadCount === 0) return [];
    if (bounds.maxLat < minLat || bounds.minLat > maxLat || bounds.maxLon < minLon || bounds.minLon > maxLon) return [];
    stampCounter += 1;
    if (stampCounter >= 0xffffffff) {
      stamp.fill(0);
      stampCounter = 1;
    }
    const x0 = cellX(bounds.minLon);
    const x1 = cellX(bounds.maxLon);
    const y0 = cellY(bounds.minLat);
    const y1 = cellY(bounds.maxLat);
    const hits: number[] = [];
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const c = y * width + x;
        const end = cellStart[c + 1] as number;
        for (let k = cellStart[c] as number; k < end; k += 1) {
          const i = cellRoads[k] as number;
          if (stamp[i] === stampCounter) continue;
          stamp[i] = stampCounter;
          const aLat = fromLat[i] as number;
          const bLat = toLat[i] as number;
          const aLon = fromLon[i] as number;
          const bLon = toLon[i] as number;
          if (
            Math.max(aLat, bLat) >= bounds.minLat && Math.min(aLat, bLat) <= bounds.maxLat &&
            Math.max(aLon, bLon) >= bounds.minLon && Math.min(aLon, bLon) <= bounds.maxLon
          ) {
            hits.push(i);
          }
        }
      }
    }
    // Slots are in ascending ordinal order, so sorting slots sorts ordinals.
    hits.sort((p, q) => p - q);
    return hits;
  };

  const omissions: MapOmissionCounts = Object.freeze({
    roads: mapWarnings.omittedRoads,
    intersections: mapWarnings.omittedIntersections,
    gauges: mapWarnings.omittedGauges,
    total: mapWarnings.totalOmitted,
  });

  const queryViewport = (bounds: CoordinateBounds, query: ViewportQueryOptions = {}): ViewportQueryResult => {
    const maxRoads = query.maxRoads ?? DEFAULT_VIEWPORT_LIMITS.maxRoads;
    const maxIntersections = query.maxIntersections ?? DEFAULT_VIEWPORT_LIMITS.maxIntersections;
    const maxGauges = query.maxGauges ?? DEFAULT_VIEWPORT_LIMITS.maxGauges;
    const minZoom = query.intersectionMinZoom ?? DEFAULT_VIEWPORT_LIMITS.intersectionMinZoom;

    if (!isUsableBounds(bounds)) {
      const none = { roads: 0, intersections: 0, gauges: 0 };
      return {
        roadOrdinals: [],
        intersectionIds: [],
        gaugeHwmIds: [],
        candidateCounts: none,
        thinnedCounts: none,
        intersectionsHiddenByZoom: false,
        invalidOmissions: omissions,
      };
    }

    // Roads
    const roadSlots = roadCandidates(bounds);
    const allRoadOrdinals = roadSlots.map((slot) => ordinals[slot] as number);
    const roadOrdinalCandidates = query.roadOrdinalFilter === undefined ? allRoadOrdinals : allRoadOrdinals.filter(query.roadOrdinalFilter);
    const roadOrdinals = thin(roadOrdinalCandidates, maxRoads, query.priorityRoadOrdinals);

    // Intersections
    const intersectionCandidates = spatialGrid.intersectionIdsInBounds(bounds);
    const hiddenByZoom = query.zoom !== undefined && query.zoom < minZoom;
    let intersectionIds: number[];
    if (hiddenByZoom) {
      const pinned = query.priorityIntersectionIds;
      intersectionIds = pinned === undefined || pinned.size === 0
        ? []
        : thin(intersectionCandidates.filter((id) => pinned.has(id)), maxIntersections, undefined);
    } else {
      intersectionIds = thin(intersectionCandidates, maxIntersections, query.priorityIntersectionIds);
    }

    // Gauges
    const gaugeCandidates: number[] = [];
    for (let slot = 0; slot < gaugeIds.length; slot += 1) {
      const lat = gaugeLat[slot] as number;
      const lon = gaugeLon[slot] as number;
      if (lat >= bounds.minLat && lat <= bounds.maxLat && lon >= bounds.minLon && lon <= bounds.maxLon) {
        gaugeCandidates.push(gaugeIds[slot] as number);
      }
    }
    const gaugeHwmIds = thin(gaugeCandidates, maxGauges, query.priorityGaugeHwmIds);

    return {
      roadOrdinals,
      intersectionIds,
      gaugeHwmIds,
      candidateCounts: {
        roads: roadOrdinalCandidates.length,
        intersections: intersectionCandidates.length,
        gauges: gaugeCandidates.length,
      },
      thinnedCounts: {
        roads: roadOrdinalCandidates.length - roadOrdinals.length,
        intersections: intersectionCandidates.length - intersectionIds.length,
        gauges: gaugeCandidates.length - gaugeHwmIds.length,
      },
      intersectionsHiddenByZoom: hiddenByZoom && intersectionCandidates.length > intersectionIds.length,
      invalidOmissions: omissions,
    };
  };

  return Object.freeze({
    drawableRoadCount: roadCount,
    drawableGaugeCount: gaugeIds.length,
    drawableIntersectionCount: spatialGrid.indexedCount,
    omissions,
    warnings: mapWarnings,
    gaugeHwmIds: Object.freeze(gaugeIds.slice()),
    intersectionCoordinate: coordinateOf,
    gaugeCoordinate(hwmId: HwmId): LatLon | null {
      const slot = gaugeSlot.get(hwmId);
      return slot === undefined ? null : { lat: gaugeLat[slot] as number, lon: gaugeLon[slot] as number };
    },
    gaugeIntersectionId(hwmId: HwmId): IntersectionId | null {
      return floodIntersectionByHwmId.get(hwmId) ?? null;
    },
    roadSegment(ordinal: number): RoadSegment | null {
      const slot = roadSlot(ordinal);
      if (slot < 0) return null;
      return {
        ordinal,
        from: { lat: fromLat[slot] as number, lon: fromLon[slot] as number },
        to: { lat: toLat[slot] as number, lon: toLon[slot] as number },
        status: STATUS_CODES[statuses[slot] as number] as RoadStatus,
      };
    },
    queryViewport,
  });
}

/**
 * Text for the status region and graph panel, or null when nothing was
 * omitted. Mentions only counts, never names.
 */
export function describeMapOmissions(omissions: MapOmissionCounts): string | null {
  if (omissions.total === 0) return null;
  const parts: string[] = [];
  if (omissions.roads > 0) parts.push(`${omissions.roads} ${omissions.roads === 1 ? "road" : "roads"}`);
  if (omissions.intersections > 0) {
    parts.push(`${omissions.intersections} ${omissions.intersections === 1 ? "intersection" : "intersections"}`);
  }
  if (omissions.gauges > 0) parts.push(`${omissions.gauges} ${omissions.gauges === 1 ? "gauge" : "gauges"}`);
  return `Omitted from the map because of missing or invalid coordinates: ${parts.join(", ")}.`;
}
