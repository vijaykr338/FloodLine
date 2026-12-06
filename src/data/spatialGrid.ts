/**
 * Deterministic latitude/longitude bucket index over intersections.
 *
 * It answers two questions without scanning every intersection: which
 * intersections fall inside a bounding box (viewport candidates) and which
 * intersection is nearest a point (map click selection). It is a lookup aid,
 * not geometry: roads stay straight endpoint approximations.
 *
 * Only intersections with renderable coordinates are indexed; the rest are
 * reported separately through `MapDataWarnings`. Results never depend on
 * input order: ids are returned ascending and nearest-point ties resolve to
 * the smaller id.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { CoordinateBounds, IntersectionId, SpatialGrid } from "./graphTypes";

/** About 1.1 km of latitude; roughly 10 intersections per occupied cell on the audited graph. */
export const DEFAULT_SPATIAL_CELL_DEGREES = 0.01;

export interface SpatialGridOptions {
  /** Bucket edge length in degrees. Must be finite and positive. */
  readonly cellSizeDegrees?: number;
}

/** Anything with an id and a position, e.g. `IntersectionRecord`. */
export interface SpatialGridPoint {
  readonly id: IntersectionId;
  readonly lat: number;
  readonly lon: number;
}

/** True when both values are finite numbers inside WGS84 latitude/longitude limits. */
export function isRenderableCoordinate(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === "number" &&
    typeof lon === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180
  );
}

/** Smallest scale applied to longitude distance, so polar queries stay well defined. */
const MIN_LON_SCALE = 1e-6;

export function createSpatialGrid(
  points: readonly SpatialGridPoint[],
  options: SpatialGridOptions = {},
): SpatialGrid {
  const cell = options.cellSizeDegrees ?? DEFAULT_SPATIAL_CELL_DEGREES;
  if (!Number.isFinite(cell) || cell <= 0) {
    throw new RangeError(`cellSizeDegrees must be a finite number greater than 0 (received ${String(cell)})`);
  }

  const valid = points.filter((point) => isRenderableCoordinate(point.lat, point.lon));
  valid.sort((a, b) => a.id - b.id);

  const count = valid.length;
  const ids = new Float64Array(count);
  const lats = new Float64Array(count);
  const lons = new Float64Array(count);
  const cellX = new Float64Array(count);
  const cellY = new Float64Array(count);

  let minCx = Infinity;
  let maxCx = -Infinity;
  let minCy = Infinity;
  let maxCy = -Infinity;
  for (let i = 0; i < count; i += 1) {
    const point = valid[i] as SpatialGridPoint;
    ids[i] = point.id;
    lats[i] = point.lat;
    lons[i] = point.lon;
    const cx = Math.floor(point.lon / cell);
    const cy = Math.floor(point.lat / cell);
    cellX[i] = cx;
    cellY[i] = cy;
    if (cx < minCx) minCx = cx;
    if (cx > maxCx) maxCx = cx;
    if (cy < minCy) minCy = cy;
    if (cy > maxCy) maxCy = cy;
  }

  const width = count === 0 ? 0 : maxCx - minCx + 1;
  const height = count === 0 ? 0 : maxCy - minCy + 1;
  if (width * height > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`cellSizeDegrees ${String(cell)} is too small for the coordinate extent`);
  }

  // Bucket entries are indexes into the id-sorted arrays, so ascending index is ascending id.
  const buckets = new Map<number, number[]>();
  for (let i = 0; i < count; i += 1) {
    const key = ((cellY[i] as number) - minCy) * width + ((cellX[i] as number) - minCx);
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [i]);
    else bucket.push(i);
  }

  const intersectionIdsInBounds = (bounds: CoordinateBounds): readonly IntersectionId[] => {
    const { minLat, maxLat, minLon, maxLon } = bounds;
    if (count === 0) return [];
    if (Number.isNaN(minLat) || Number.isNaN(maxLat) || Number.isNaN(minLon) || Number.isNaN(maxLon)) return [];
    if (minLat > maxLat || minLon > maxLon) return [];

    const xLo = Math.max(Math.floor(minLon / cell), minCx);
    const xHi = Math.min(Math.floor(maxLon / cell), maxCx);
    const yLo = Math.max(Math.floor(minLat / cell), minCy);
    const yHi = Math.min(Math.floor(maxLat / cell), maxCy);
    if (xLo > xHi || yLo > yHi) return [];

    const inside = (i: number): boolean => {
      const lat = lats[i] as number;
      const lon = lons[i] as number;
      return lat >= minLat && lat <= maxLat && lon >= minLon && lon <= maxLon;
    };

    const hits: number[] = [];
    if ((xHi - xLo + 1) * (yHi - yLo + 1) > buckets.size) {
      // The box covers more cells than are occupied: a linear scan is cheaper and already ordered.
      for (let i = 0; i < count; i += 1) if (inside(i)) hits.push(i);
    } else {
      for (let cy = yLo; cy <= yHi; cy += 1) {
        const rowBase = (cy - minCy) * width - minCx;
        for (let cx = xLo; cx <= xHi; cx += 1) {
          const bucket = buckets.get(rowBase + cx);
          if (bucket === undefined) continue;
          for (const i of bucket) if (inside(i)) hits.push(i);
        }
      }
      hits.sort((a, b) => a - b);
    }
    return hits.map((i) => ids[i] as number);
  };

  const nearestIntersectionId = (lat: number, lon: number): IntersectionId | null => {
    if (count === 0 || !isRenderableCoordinate(lat, lon)) return null;

    // Longitude degrees shrink with latitude; scale them so distance is roughly isotropic.
    const lonScale = Math.max(Math.cos((lat * Math.PI) / 180), MIN_LON_SCALE);
    const cx0 = Math.floor(lon / cell);
    const cy0 = Math.floor(lat / cell);

    let bestIndex = -1;
    let bestD2 = Infinity;
    const visit = (cx: number, cy: number): void => {
      const bucket = buckets.get((cy - minCy) * width + (cx - minCx));
      if (bucket === undefined) return;
      for (const i of bucket) {
        const dy = (lats[i] as number) - lat;
        const dx = ((lons[i] as number) - lon) * lonScale;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestD2 || (d2 === bestD2 && (ids[i] as number) < (ids[bestIndex] as number))) {
          bestD2 = d2;
          bestIndex = i;
        }
      }
    };

    // Rings below `startRing` lie entirely outside the occupied extent.
    const gapX = Math.max(minCx - cx0, 0, cx0 - maxCx);
    const gapY = Math.max(minCy - cy0, 0, cy0 - maxCy);
    const startRing = Math.max(gapX, gapY);
    const lastRing = Math.max(cx0 - minCx, maxCx - cx0, cy0 - minCy, maxCy - cy0);

    for (let ring = startRing; ring <= lastRing; ring += 1) {
      if (ring === 0) {
        visit(cx0, cy0);
      } else {
        const xFrom = Math.max(cx0 - ring, minCx);
        const xTo = Math.min(cx0 + ring, maxCx);
        const yFrom = Math.max(cy0 - ring + 1, minCy);
        const yTo = Math.min(cy0 + ring - 1, maxCy);
        if (cy0 - ring >= minCy) for (let cx = xFrom; cx <= xTo; cx += 1) visit(cx, cy0 - ring);
        if (cy0 + ring <= maxCy) for (let cx = xFrom; cx <= xTo; cx += 1) visit(cx, cy0 + ring);
        if (cx0 - ring >= minCx) for (let cy = yFrom; cy <= yTo; cy += 1) visit(cx0 - ring, cy);
        if (cx0 + ring <= maxCx) for (let cy = yFrom; cy <= yTo; cy += 1) visit(cx0 + ring, cy);
      }
      // Every unvisited cell is at least `ring` whole cells away from the query's cell.
      const reach = ring * cell * lonScale;
      if (bestIndex >= 0 && bestD2 <= reach * reach) break;
    }

    return bestIndex < 0 ? null : (ids[bestIndex] as number);
  };

  return Object.freeze({
    indexedCount: count,
    cellSizeDegrees: cell,
    intersectionIdsInBounds,
    nearestIntersectionId,
  });
}
