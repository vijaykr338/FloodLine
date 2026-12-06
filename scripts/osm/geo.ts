/**
 * Geodesic helpers for the build scripts. Pure functions, no side effects.
 *
 * The earth radius matches `src/map/mapSelection.ts` (mean radius, 6,371,008.8 m)
 * so build-time diagnostics and runtime distances use the same sphere.
 */

export const EARTH_RADIUS_M = 6_371_008.8;

const TO_RADIANS = Math.PI / 180;

/** Great-circle distance in meters between two WGS84 coordinates (haversine). */
export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * TO_RADIANS;
  const dLon = (lon2 - lon1) * TO_RADIANS;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * TO_RADIANS) * Math.cos(lat2 * TO_RADIANS) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Sum of haversine distances along `[lat, lon]` points; 0 for fewer than two points. */
export function polylineLengthMeters(points: readonly (readonly [lat: number, lon: number])[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as readonly [number, number];
    const b = points[i] as readonly [number, number];
    total += haversineMeters(a[0], a[1], b[0], b[1]);
  }
  return total;
}
