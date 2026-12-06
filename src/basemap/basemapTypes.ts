/**
 * Offline OpenStreetMap basemap asset (`public/osm-basemap.json`), generated
 * from `north-carolina-261201.osm.pbf` by `scripts/buildOsmBasemap.ts`.
 *
 * The basemap is decorative context only. It is not part of the audited graph
 * contract, never feeds routing or analysis, and a failure to load it does not
 * affect graph readiness.
 *
 * Geometry encoding: each polyline is a flat integer array
 * `[lat0, lon0, dLat1, dLon1, ...]` where coordinates are degrees times
 * `BASEMAP_COORD_SCALE`, rounded, and every point after the first is a delta from
 * the previous point.
 */

export const BASEMAP_COORD_SCALE = 100_000;
export const BASEMAP_SCHEMA_VERSION = 1;
export const BASEMAP_FILE_NAME = "osm-basemap.json";

/** Road classes, drawn from widest to narrowest. */
export const BASEMAP_ROAD_CLASSES = ["motorway", "primary", "secondary", "tertiary", "minor"] as const;
export type BasemapRoadClass = (typeof BASEMAP_ROAD_CLASSES)[number];

export interface BasemapBounds {
  readonly south: number;
  readonly west: number;
  readonly north: number;
  readonly east: number;
}

export interface BasemapAsset {
  readonly schemaVersion: typeof BASEMAP_SCHEMA_VERSION;
  readonly source: {
    readonly file: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly license: "ODbL 1.0";
    readonly attribution: string;
  };
  readonly bounds: BasemapBounds;
  readonly coordScale: typeof BASEMAP_COORD_SCALE;
  readonly counts: Readonly<Record<string, number>>;
  /** Closed rings of lakes and ponds (`natural=water`, `waterway=riverbank`, `landuse=reservoir`). */
  readonly water: readonly (readonly number[])[];
  /** Rivers and canals. */
  readonly waterways: readonly (readonly number[])[];
  readonly railways: readonly (readonly number[])[];
  readonly roads: Readonly<Record<BasemapRoadClass, readonly (readonly number[])[]>>;
}

/** Decodes one delta-encoded polyline into `[lat, lon]` degree pairs. */
export function decodePolyline(encoded: readonly number[], scale: number = BASEMAP_COORD_SCALE): [number, number][] {
  const out: [number, number][] = [];
  let lat = 0;
  let lon = 0;
  for (let i = 0; i + 1 < encoded.length; i += 2) {
    lat += encoded[i] as number;
    lon += encoded[i + 1] as number;
    out.push([lat / scale, lon / scale]);
  }
  return out;
}

/** Same as `decodePolyline` but returns the raw integer coordinates (cheaper for bounding-box tests). */
export function decodePolylineInts(encoded: readonly number[]): Int32Array {
  const out = new Int32Array(encoded.length);
  let lat = 0;
  let lon = 0;
  for (let i = 0; i + 1 < encoded.length; i += 2) {
    lat += encoded[i] as number;
    lon += encoded[i + 1] as number;
    out[i] = lat;
    out[i + 1] = lon;
  }
  return out;
}

// ---------------------------------------------------------------------------
// v1 deprecation note
// ---------------------------------------------------------------------------
//
// Everything above this line is the v1 basemap (`osm-basemap.json`). It is
// DEPRECATED and kept only so `basemapSource.ts`, `BasemapLayer.ts`,
// `leafletController.ts`, `MapView.tsx` and `scripts/buildOsmBasemap.ts` keep
// compiling until tasks 2.7, 5.x and 6.x migrate them to the v2 types below.
// The v1 parser then survives only as the documented overview fallback.

// ---------------------------------------------------------------------------
// v2 basemap asset family (overview + per-cell detail chunks)
// ---------------------------------------------------------------------------

/** Schema version shared by every v2 basemap and road-geometry file. */
export const OSM_SCHEMA_VERSION = 2;

/** Geometry codec identifier recorded in manifests and road-geometry chunks. */
export const GEOMETRY_CODEC = "delta-zigzag-varint-v1";

/** Integer coordinate scale of the v2 geometry codec (degrees times this value). */
export const GEOMETRY_COORD_SCALE = 100_000;

/** Fixed feature classes of the v2 basemap, in schema order. */
export const BASEMAP_FEATURE_CLASSES = [
  "motorway",
  "trunk",
  "primary",
  "secondary",
  "tertiary",
  "unclassified",
  "residential",
  "living_street",
  "service",
  "track",
  "path",
  "footway",
  "cycleway",
  "steps",
  "pedestrian",
  "rail",
  "river",
  "stream",
  "canal",
  "water",
  "forest",
  "wood",
  "grass",
  "meadow",
  "farmland",
  "landuse-residential",
  "commercial",
  "industrial",
  "golf",
  "pitch",
  "nature-reserve",
  "building",
  "place",
] as const;

export type BasemapFeatureClass = (typeof BASEMAP_FEATURE_CLASSES)[number];

/** `place=*` values that produce a label. */
export const BASEMAP_PLACE_TYPES = ["city", "town", "village", "suburb", "neighbourhood"] as const;
export type BasemapPlaceType = (typeof BASEMAP_PLACE_TYPES)[number];

/** Location of one feature's coordinates inside a chunk's decoded geometry byte stream. */
export interface BasemapGeometryRef {
  readonly offset: number;
  readonly length: number;
  /**
   * Area features only: the first ring is the outer ring, later rings are holes.
   * Absent for an area with a single ring, which then spans the whole geometry
   * (equivalent to `[0]`).
   */
  readonly ringOffsets?: readonly number[];
}

export interface BasemapChunkFeature {
  /** Stable numeric OSM id; used to deduplicate features copied into several cells. */
  readonly id: number;
  readonly class: string;
  readonly minZoom: number;
  readonly geometry: BasemapGeometryRef;
  /** Index into the chunk `strings` table. */
  readonly nameIndex?: number;
  readonly placeType?: BasemapPlaceType;
}

/** Optional per-feature fields; only present when the feature needs them. */
export interface BasemapFeatureExtras {
  /** Areas with holes only; see `BasemapGeometryRef.ringOffsets`. */
  readonly ringOffsets?: readonly number[];
  /** Index into the chunk `strings` table. */
  readonly nameIndex?: number;
  readonly placeType?: BasemapPlaceType;
}

/**
 * One feature as stored in a chunk file, a positional tuple to keep the
 * per-feature JSON envelope small (it is repeated for every feature copy and
 * dominated the file size as an object):
 * `[id, classIndex, minZoom, geometryOffset, geometryLength, extras?]`.
 * `classIndex` indexes the chunk `classes` table. `extras` is omitted when empty.
 * `expandBasemapFeature` turns a tuple into a `BasemapChunkFeature`.
 */
export type BasemapFeatureTuple =
  | readonly [id: number, classIndex: number, minZoom: number, offset: number, length: number]
  | readonly [id: number, classIndex: number, minZoom: number, offset: number, length: number, extras: BasemapFeatureExtras];

/** Deterministic envelope of `osm-overview.json` and each `osm-detail/<chunkKey>.json`. */
export interface BasemapChunkAsset {
  readonly schemaVersion: typeof OSM_SCHEMA_VERSION;
  readonly kind: "basemap-overview" | "basemap-detail";
  readonly chunkKey: "overview" | string;
  readonly strings: readonly string[];
  /** Feature classes used by this chunk, in `BASEMAP_FEATURE_CLASSES` order; tuples index into it. */
  readonly classes: readonly string[];
  /** base64url (no padding) canonical varint byte stream. */
  readonly geometry: string;
  /** Sorted by ascending `id`. */
  readonly features: readonly BasemapFeatureTuple[];
}

/**
 * Expands a stored tuple into the logical feature, or `null` when the class
 * index is outside `classes` or a numeric field is not a finite integer.
 */
export function expandBasemapFeature(classes: readonly string[], tuple: BasemapFeatureTuple): BasemapChunkFeature | null {
  const [id, classIndex, minZoom, offset, length] = tuple;
  const extras = tuple.length === 6 ? tuple[5] : undefined;
  const cls = classes[classIndex];
  if (cls === undefined) return null;
  if (![id, minZoom, offset, length].every((value) => Number.isInteger(value))) return null;
  const geometry: BasemapGeometryRef =
    extras?.ringOffsets !== undefined ? { offset, length, ringOffsets: extras.ringOffsets } : { offset, length };
  return {
    id,
    class: cls,
    minZoom,
    geometry,
    ...(extras?.nameIndex !== undefined ? { nameIndex: extras.nameIndex } : {}),
    ...(extras?.placeType !== undefined ? { placeType: extras.placeType } : {}),
  };
}

/** Why one asset file or chunk could not be used; surfaced as a diagnostic, never thrown into React. */
export interface BasemapAssetFailure {
  readonly file: string;
  readonly check: string;
  readonly reason: string;
}

export type BasemapLoadResult =
  | { readonly ok: true; readonly asset: BasemapChunkAsset; readonly invalidFeatureCount: number }
  | { readonly ok: false; readonly failure: BasemapAssetFailure };

export type BasemapChunkLoadResult = BasemapLoadResult;

export type BasemapStatus = "loading" | "ready" | "v1-fallback" | "unavailable";

/** Bounded LRU cache of decoded detail chunks (capacity 24). */
export interface BasemapCache {
  get(chunkKey: string): BasemapChunkAsset | null;
  put(chunkKey: string, asset: BasemapChunkAsset): void;
  markFailure(chunkKey: string, reason: string): void;
  retryable(chunkKey: string): boolean;
  readonly size: number;
}

/** Capacity of the decoded detail-chunk cache. */
export const BASEMAP_CACHE_CAPACITY = 24;
