/**
 * Loads and validates the offline OSM basemap asset. Failures never throw out
 * of `loadBasemap`: the basemap is decorative, so callers get `null` plus a
 * short reason and the graph keeps working.
 */
import {
  BASEMAP_COORD_SCALE,
  BASEMAP_FILE_NAME,
  BASEMAP_ROAD_CLASSES,
  BASEMAP_SCHEMA_VERSION,
  decodePolylineInts,
  type BasemapAsset,
  type BasemapRoadClass,
} from "./basemapTypes";

export interface BasemapPolyline {
  /** Decoded integer coordinates `[lat0, lon0, lat1, lon1, ...]` (degrees times scale). */
  readonly points: Int32Array;
  readonly minLat: number;
  readonly maxLat: number;
  readonly minLon: number;
  readonly maxLon: number;
}

export interface BasemapData {
  readonly attribution: string;
  readonly scale: number;
  readonly water: readonly BasemapPolyline[];
  readonly waterways: readonly BasemapPolyline[];
  readonly railways: readonly BasemapPolyline[];
  readonly roads: Readonly<Record<BasemapRoadClass, readonly BasemapPolyline[]>>;
  readonly polylineCount: number;
}

export type BasemapLoadResult =
  | { readonly status: "ready"; readonly data: BasemapData }
  | { readonly status: "unavailable"; readonly reason: string };

function prepare(encoded: readonly (readonly number[])[]): BasemapPolyline[] {
  const out: BasemapPolyline[] = [];
  for (const line of encoded) {
    if (!Array.isArray(line) || line.length < 4 || line.length % 2 !== 0) continue;
    const points = decodePolylineInts(line);
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLon = Infinity;
    let maxLon = -Infinity;
    for (let i = 0; i < points.length; i += 2) {
      const lat = points[i] as number;
      const lon = points[i + 1] as number;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
    }
    out.push({ points, minLat, maxLat, minLon, maxLon });
  }
  return out;
}

/** Validates the parsed JSON and decodes it. Returns a reason string when the asset is unusable. */
export function parseBasemap(value: unknown): BasemapLoadResult {
  if (typeof value !== "object" || value === null) return { status: "unavailable", reason: "Basemap asset is not an object." };
  const asset = value as Partial<BasemapAsset>;
  if (asset.schemaVersion !== BASEMAP_SCHEMA_VERSION) return { status: "unavailable", reason: "Basemap schema version is not supported." };
  if (asset.coordScale !== BASEMAP_COORD_SCALE) return { status: "unavailable", reason: "Basemap coordinate scale is not supported." };
  if (!Array.isArray(asset.water) || !Array.isArray(asset.waterways) || !Array.isArray(asset.railways) || typeof asset.roads !== "object" || asset.roads === null) {
    return { status: "unavailable", reason: "Basemap layers are missing." };
  }
  const roads = {} as Record<BasemapRoadClass, readonly BasemapPolyline[]>;
  for (const cls of BASEMAP_ROAD_CLASSES) {
    const lines = asset.roads[cls];
    if (!Array.isArray(lines)) return { status: "unavailable", reason: `Basemap road class ${cls} is missing.` };
    roads[cls] = prepare(lines);
  }
  const water = prepare(asset.water);
  const waterways = prepare(asset.waterways);
  const railways = prepare(asset.railways);
  const polylineCount =
    water.length + waterways.length + railways.length + BASEMAP_ROAD_CLASSES.reduce((sum, cls) => sum + roads[cls].length, 0);
  return {
    status: "ready",
    data: {
      attribution: typeof asset.source?.attribution === "string" ? asset.source.attribution : "\u00a9 OpenStreetMap contributors",
      scale: BASEMAP_COORD_SCALE,
      water,
      waterways,
      railways,
      roads,
      polylineCount,
    },
  };
}

export async function loadBasemap(options: { baseUrl?: string; fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<BasemapLoadResult> {
  const base = options.baseUrl ?? import.meta.env.BASE_URL;
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  try {
    const response = await doFetch(`${base}${BASEMAP_FILE_NAME}`, { signal: options.signal });
    if (!response.ok) return { status: "unavailable", reason: `Basemap request failed with HTTP ${response.status}.` };
    return parseBasemap(await response.json());
  } catch (error) {
    if (options.signal?.aborted === true) return { status: "unavailable", reason: "Basemap load was cancelled." };
    return { status: "unavailable", reason: error instanceof Error ? error.message : "Basemap could not be loaded." };
  }
}
