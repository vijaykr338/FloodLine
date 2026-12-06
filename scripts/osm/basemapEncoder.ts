/**
 * Pure basemap encoder (requirements 4.2, 4.3, 4.4, 4.7).
 *
 * `buildBasemapFiles(collected, options)` turns the collector output into the
 * v2 basemap file set, as a map of file name (relative to `public/`, `/`
 * separators) to bytes. It does no file system access; `atomicWrite.ts` writes
 * the result. Iteration order of the returned map is overview, detail chunks by
 * ascending chunk key, then the manifest, so the manifest is written last.
 *
 * Files
 *   - `osm-overview.json`            always loaded, zooms 8-12.
 *   - `osm-detail/<chunkKey>.json`   one per non-empty 0.05 degree cell, zooms 13-18.
 *   - `osm-presentation.manifest.json`  basemap files only.
 *
 * What goes where
 *   - Overview: motorway, trunk, primary, secondary, tertiary, rail and river
 *     lines; water, forest, wood and grass areas of at least
 *     `overviewMinAreaKm2` (default 0.05, the requirement 2.2 water threshold,
 *     also applied to forest and park areas to keep the 3 MB budget); city and
 *     town places. Every overview feature has `minZoom` 8.
 *   - Detail: every collected feature, including the overview classes, so zoom
 *     13+ never needs the coarser overview geometry. The runtime deduplicates by
 *     `id` and prefers the detail copy. A feature is copied into every cell its
 *     bounding box (grown by `marginDegrees`) touches. `minZoom` follows the
 *     class thresholds of requirement 2: 13 by default, 14 for residential,
 *     unclassified, living_street, service and track, 15 for buildings, 16 for
 *     path, footway, cycleway, pedestrian and steps.
 *
 * Feature tuples
 *   A chunk file stores each feature as a positional tuple
 *   `[id, classIndex, minZoom, offset, length, extras?]` (see
 *   `BasemapFeatureTuple`) with a per-file `classes` table, not as an object.
 *   The object form cost about 90 bytes per feature and, repeated for the
 *   18,000 to 21,000 features of the densest cells, alone exceeded the 1.5 MB
 *   chunk budget; the tuple form costs about 30. The logical fields are the
 *   same (design open decision 2); `expandBasemapFeature` restores the object.
 *
 * Margin
 *   The default margin is 0: a feature is copied into exactly the cells its
 *   bounding box touches. A margin adds nothing visible, because the runtime
 *   loads every cell that intersects the padded viewport (requirement 2.3), so
 *   any feature inside the viewport is in a loaded cell. It would also add
 *   copies: a margin of 0.005 degrees (a tenth of a cell) inflated the repository
 *   detail chunks by 44 percent and a whole-cell margin would copy every small
 *   feature into 9 cells, far past the 1.5 MB per chunk budget. Pass
 *   `marginDegrees` to opt in.
 *
 * Compact area rings
 *   An area feature with a single ring omits `ringOffsets` (the
 *   redundant `[0]`); readers treat an area without `ringOffsets` as one ring
 *   that spans its whole geometry. Areas with holes keep `ringOffsets`. The
 *   envelope repeats per feature, so this saves about 19 bytes for each of the
 *   roughly 260,000 building copies.
 *
 * Simplification
 *   Integer Douglas-Peucker over the scaled integer coordinates (units of
 *   1/100000 degree, latitude and longitude weighted equally). The tolerance is
 *   chosen from the band that contains the feature's `minZoom`:
 *   overview 8-10 -> 8, overview 11-12 -> 4, detail 13-14 -> 3, detail 15-16 ->
 *   2, detail 17-18 -> 1. Line endpoints are never removed. Rings stay closed
 *   and keep at least four points; when simplification would leave fewer, or a
 *   zero or reversed area, the unsimplified ring is used.
 *
 * Feature ids
 *   OSM ids overlap across element types, and one way can yield several line
 *   runs or polygon parts, so the stored `id` is
 *   `part * 2^41 + osmId * 4 + typeCode` with typeCode line 0, polygon way 1,
 *   polygon relation 2, place 3. It is a safe integer for any OSM id below 2^39
 *   and part below 4096. Part 0 keeps the id short; the id is repeated in
 *   every chunk copy of a feature.
 *
 * Determinism
 *   Features are sorted by numeric id, strings by UTF-16 code units, cells by
 *   chunk key, object keys are written in a fixed order, and no timestamp or
 *   environment value is recorded.
 */
import { createHash } from "node:crypto";
import {
  BASEMAP_FEATURE_CLASSES,
  GEOMETRY_CODEC,
  GEOMETRY_COORD_SCALE,
  OSM_SCHEMA_VERSION,
  type BasemapFeatureClass,
  type BasemapPlaceType,
} from "../../src/basemap/basemapTypes.ts";
import {
  CHUNK_CELL_SIZE_DEGREES,
  CHUNK_GRID_MARGIN_DEGREES,
  chunkKeyFor,
  chunksIntersectingBox,
  createChunkGrid,
  parseChunkKey,
  type ChunkGrid,
} from "../../src/geometry/chunkGrid.ts";
import { OSM_ATTRIBUTION, type OSMAssetManifest } from "../../src/geometry/presentationTypes.ts";
import { concatBytes, encodeBase64Url, encodeIntegerPolyline } from "../../src/geometry/polylineCodec.ts";
import type { CollectedFeatures, IntPoint } from "./featureCollector.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const OVERVIEW_FILE_NAME = "osm-overview.json";
export const DETAIL_DIRECTORY = "osm-detail";
export const MANIFEST_FILE_NAME = "osm-presentation.manifest.json";
export const SOURCE_PBF_FILE_NAME = "north-carolina-261201.osm.pbf";

export const OVERVIEW_MIN_ZOOM = 8;
export const DETAIL_MIN_ZOOM = 13;
export const MAX_ZOOM = 18;

/** Size budgets of requirement 5 (uncompressed bytes). The encoder reports against them; the verifier enforces them. */
export const OVERVIEW_BUDGET_BYTES = 3_000_000;
export const DETAIL_CHUNK_BUDGET_BYTES = 1_500_000;
export const DETAIL_TOTAL_BUDGET_BYTES = 60_000_000;

/** Default margin when copying a feature into cells, in degrees. See the module header. */
export const DEFAULT_CELL_MARGIN_DEGREES = 0;
/** Default minimum area of an overview polygon, in square kilometers. */
export const DEFAULT_OVERVIEW_MIN_AREA_KM2 = 0.05;

export interface ToleranceBand {
  readonly name: string;
  readonly fromZoom: number;
  readonly toZoom: number;
  readonly tolerance: number;
}

/** Documented tolerance per zoom band, in scaled integer units (1/100000 degree). */
export const TOLERANCE_BANDS: readonly ToleranceBand[] = [
  { name: "overview-8-10", fromZoom: 8, toZoom: 10, tolerance: 8 },
  { name: "overview-11-12", fromZoom: 11, toZoom: 12, tolerance: 4 },
  { name: "detail-13-14", fromZoom: 13, toZoom: 14, tolerance: 3 },
  { name: "detail-15-16", fromZoom: 15, toZoom: 16, tolerance: 2 },
  { name: "detail-17-18", fromZoom: 17, toZoom: 18, tolerance: 1 },
];

/** Band containing `zoom`; zooms outside 8-18 clamp to the nearest band. */
export function bandForZoom(zoom: number): ToleranceBand {
  const first = TOLERANCE_BANDS[0]!;
  const last = TOLERANCE_BANDS[TOLERANCE_BANDS.length - 1]!;
  if (zoom <= first.fromZoom) return first;
  if (zoom >= last.toZoom) return last;
  return TOLERANCE_BANDS.find((band) => zoom >= band.fromZoom && zoom <= band.toZoom)!;
}

const OVERVIEW_LINE_CLASSES: ReadonlySet<BasemapFeatureClass> = new Set<BasemapFeatureClass>([
  "motorway",
  "trunk",
  "primary",
  "secondary",
  "tertiary",
  "rail",
  "river",
]);
const OVERVIEW_AREA_CLASSES: ReadonlySet<BasemapFeatureClass> = new Set<BasemapFeatureClass>([
  "water",
  "forest",
  "wood",
  "grass",
]);
const OVERVIEW_PLACE_TYPES: ReadonlySet<BasemapPlaceType> = new Set<BasemapPlaceType>(["city", "town"]);

const MINOR_ROAD_CLASSES: ReadonlySet<BasemapFeatureClass> = new Set<BasemapFeatureClass>([
  "unclassified",
  "residential",
  "living_street",
  "service",
  "track",
]);
const PATH_CLASSES: ReadonlySet<BasemapFeatureClass> = new Set<BasemapFeatureClass>([
  "path",
  "footway",
  "cycleway",
  "pedestrian",
  "steps",
]);

/** `minZoom` of a class in a detail chunk (requirements 2.3-2.7). */
export function detailMinZoomForClass(cls: BasemapFeatureClass): number {
  if (MINOR_ROAD_CLASSES.has(cls)) return 14;
  if (cls === "building") return 15;
  if (PATH_CLASSES.has(cls)) return 16;
  return DETAIL_MIN_ZOOM;
}

// ---------------------------------------------------------------------------
// Options and results
// ---------------------------------------------------------------------------

export interface BuildBasemapOptions {
  /** Source PBF facts recorded in the manifest. */
  readonly source: { readonly bytes: number; readonly sha256: string };
  /** Verified graph hashes recorded in the manifest. */
  readonly graph: { readonly sourceSha256: string; readonly recordsSha256: string };
  /** Chunk grid. Default: `createChunkGrid(collected.graphBounds)`. Its cell size must be 0.05 degrees. */
  readonly grid?: ChunkGrid;
  /** Margin used when copying a feature into cells. Default `DEFAULT_CELL_MARGIN_DEGREES`. */
  readonly marginDegrees?: number;
  /** Minimum overview polygon area in km2. Default `DEFAULT_OVERVIEW_MIN_AREA_KM2`. */
  readonly overviewMinAreaKm2?: number;
  /** Free-text notes recorded in the manifest. */
  readonly notes?: readonly string[];
}

export interface BasemapBuildStats {
  readonly overviewFeatures: number;
  readonly detailChunks: number;
  /** Feature copies over all detail chunks. */
  readonly detailFeatureCopies: number;
  /** Distinct features placed in at least one detail chunk. */
  readonly uniqueDetailFeatures: number;
  /** Features whose bounding box touched no grid cell; they are absent from the detail chunks. */
  readonly unplacedFeatures: number;
}

export interface BasemapBuild {
  /** File name to bytes; overview, detail chunks by key, manifest last. */
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly manifest: OSMAssetManifest;
  readonly stats: BasemapBuildStats;
}

// ---------------------------------------------------------------------------
// Integer Douglas-Peucker
// ---------------------------------------------------------------------------

function distanceToSegmentLine(p: IntPoint, a: IntPoint, b: IntPoint): number {
  const dy = b[0] - a[0];
  const dx = b[1] - a[1];
  const py = p[0] - a[0];
  const px = p[1] - a[1];
  const length2 = dx * dx + dy * dy;
  if (length2 === 0) return Math.sqrt(px * px + py * py);
  return Math.abs(dx * py - dy * px) / Math.sqrt(length2);
}

/**
 * Douglas-Peucker over an open chain of integer points. The first and last
 * points are always kept. A point is kept when it lies farther than
 * `tolerance` from the chord of the surviving neighbours.
 */
export function simplifyPolyline(points: readonly IntPoint[], tolerance: number): IntPoint[] {
  const n = points.length;
  if (n <= 2 || tolerance <= 0) return [...points];
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: [number, number][] = [[0, n - 1]];
  while (stack.length > 0) {
    const [lo, hi] = stack.pop()!;
    if (hi - lo < 2) continue;
    const a = points[lo]!;
    const b = points[hi]!;
    let farthest = -1;
    let farthestDistance = tolerance;
    for (let i = lo + 1; i < hi; i++) {
      const d = distanceToSegmentLine(points[i]!, a, b);
      if (d > farthestDistance) {
        farthestDistance = d;
        farthest = i;
      }
    }
    if (farthest >= 0) {
      keep[farthest] = 1;
      stack.push([lo, farthest], [farthest, hi]);
    }
  }
  const out: IntPoint[] = [];
  for (let i = 0; i < n; i++) if (keep[i] === 1) out.push(points[i]!);
  return out;
}

/** Doubled signed area in the (lon, lat) plane, relative to the first point. Positive is counter-clockwise. */
function signedArea2(points: readonly IntPoint[]): number {
  const origin = points[0]!;
  let sum = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const ax = points[i]![1] - origin[1];
    const ay = points[i]![0] - origin[0];
    const bx = points[i + 1]![1] - origin[1];
    const by = points[i + 1]![0] - origin[0];
    sum += ax * by - bx * ay;
  }
  return sum;
}

/**
 * Simplifies a closed ring (`ring[0]` equals the last point). The ring is split
 * at the vertex farthest from its start so both chains have distinct ends. The
 * result is closed, has at least four points and keeps the ring's winding; when
 * that cannot be had, a copy of the input is returned.
 */
export function simplifyRing(ring: readonly IntPoint[], tolerance: number): IntPoint[] {
  const n = ring.length;
  if (n < 5 || tolerance <= 0) return [...ring];
  const start = ring[0]!;
  let split = 0;
  let splitDistance = 0;
  for (let i = 1; i < n - 1; i++) {
    const dy = ring[i]![0] - start[0];
    const dx = ring[i]![1] - start[1];
    const d = dy * dy + dx * dx;
    if (d > splitDistance) {
      splitDistance = d;
      split = i;
    }
  }
  if (split === 0) return [...ring];
  const first = simplifyPolyline(ring.slice(0, split + 1), tolerance);
  const second = simplifyPolyline(ring.slice(split), tolerance);
  const result = [...first, ...second.slice(1)];
  if (result.length < 4) return [...ring];
  const before = signedArea2(ring);
  const after = signedArea2(result);
  if (after === 0 || Math.sign(after) !== Math.sign(before)) return [...ring];
  return result;
}

// ---------------------------------------------------------------------------
// Feature ids
// ---------------------------------------------------------------------------

export type FeatureIdKind = "line" | "polygon-way" | "polygon-relation" | "place";

const ID_TYPE_CODE: Readonly<Record<FeatureIdKind, number>> = {
  line: 0,
  "polygon-way": 1,
  "polygon-relation": 2,
  place: 3,
};
const ID_PART_LIMIT = 4096;
/** `osmId * 4 + typeCode` must stay below this; `part` is the multiplier above it. */
const ID_BASE_LIMIT = 2 ** 41;

/**
 * Stable numeric feature id, unique across element types and parts:
 * `part * 2^41 + osmId * 4 + typeCode`. Part 0, which is nearly every feature,
 * keeps the id short (about 10 digits for an OSM way id), which matters because
 * the id is repeated in every chunk copy of the feature.
 */
export function basemapFeatureId(kind: FeatureIdKind, osmId: number, part: number): number {
  if (!Number.isInteger(osmId) || osmId < 0) throw new RangeError(`Invalid OSM id ${osmId}`);
  if (!Number.isInteger(part) || part < 0 || part >= ID_PART_LIMIT) {
    throw new RangeError(`OSM element ${osmId} has part ${part}, outside 0..${ID_PART_LIMIT - 1}`);
  }
  const base = osmId * 4 + ID_TYPE_CODE[kind];
  if (!Number.isSafeInteger(base) || base >= ID_BASE_LIMIT) {
    throw new RangeError(`OSM id ${osmId} does not fit a safe integer feature id`);
  }
  return part * ID_BASE_LIMIT + base;
}

// ---------------------------------------------------------------------------
// Prepared features
// ---------------------------------------------------------------------------

interface Bounds {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

interface EncodedGeometry {
  readonly bytes: Uint8Array;
  readonly ringOffsets?: readonly number[];
}

interface PreparedFeature {
  readonly id: number;
  readonly cls: BasemapFeatureClass;
  readonly shape: "line" | "area" | "place";
  readonly name: string | null;
  readonly placeType: BasemapPlaceType | null;
  /** One entry for a line or place, one per ring for an area. */
  readonly rings: readonly (readonly IntPoint[])[];
  readonly bounds: Bounds;
  readonly inOverview: boolean;
  detail?: EncodedGeometry;
}

function boundsOf(rings: readonly (readonly IntPoint[])[]): Bounds {
  const first = rings[0]![0]!;
  const b: Bounds = { minLat: first[0], maxLat: first[0], minLon: first[1], maxLon: first[1] };
  for (const ring of rings) {
    for (const p of ring) {
      if (p[0] < b.minLat) b.minLat = p[0];
      if (p[0] > b.maxLat) b.maxLat = p[0];
      if (p[1] < b.minLon) b.minLon = p[1];
      if (p[1] > b.maxLon) b.maxLon = p[1];
    }
  }
  return b;
}

const KM_PER_DEGREE_LATITUDE = 111.195;

/** Outer ring area minus holes, in square kilometers (planar approximation). */
function areaKm2(rings: readonly (readonly IntPoint[])[]): number {
  let units = Math.abs(signedArea2(rings[0]!)) / 2;
  for (let i = 1; i < rings.length; i++) units -= Math.abs(signedArea2(rings[i]!)) / 2;
  const degrees2 = Math.max(0, units) / (GEOMETRY_COORD_SCALE * GEOMETRY_COORD_SCALE);
  const latitude = rings[0]![0]![0] / GEOMETRY_COORD_SCALE;
  return degrees2 * KM_PER_DEGREE_LATITUDE * KM_PER_DEGREE_LATITUDE * Math.cos((latitude * Math.PI) / 180);
}

function prepareFeatures(collected: CollectedFeatures, overviewMinAreaKm2: number): PreparedFeature[] {
  const out: PreparedFeature[] = [];
  for (const line of collected.lines) {
    out.push({
      id: basemapFeatureId("line", line.osmId, line.part),
      cls: line.class,
      shape: "line",
      name: line.name,
      placeType: null,
      rings: [line.points],
      bounds: boundsOf([line.points]),
      inOverview: OVERVIEW_LINE_CLASSES.has(line.class),
    });
  }
  for (const polygon of collected.polygons) {
    const rings = polygon.rings;
    out.push({
      id: basemapFeatureId(polygon.osmType === "way" ? "polygon-way" : "polygon-relation", polygon.osmId, polygon.part),
      cls: polygon.class,
      shape: "area",
      name: null,
      placeType: null,
      rings,
      bounds: boundsOf(rings),
      inOverview: OVERVIEW_AREA_CLASSES.has(polygon.class) && areaKm2(rings) >= overviewMinAreaKm2,
    });
  }
  for (const place of collected.places) {
    out.push({
      id: basemapFeatureId("place", place.osmId, 0),
      cls: "place",
      shape: "place",
      name: place.name,
      placeType: place.placeType,
      rings: [[place.point]],
      bounds: boundsOf([[place.point]]),
      inOverview: OVERVIEW_PLACE_TYPES.has(place.placeType),
    });
  }
  out.sort((a, b) => a.id - b.id);
  for (let i = 1; i < out.length; i++) {
    if (out[i]!.id === out[i - 1]!.id) throw new Error(`Duplicate basemap feature id ${out[i]!.id}`);
  }
  return out;
}

/** Simplifies and encodes one feature's geometry with the tolerance of the band holding `minZoom`. */
function encodeGeometry(feature: PreparedFeature, minZoom: number): EncodedGeometry {
  const tolerance = bandForZoom(minZoom).tolerance;
  const flat: number[] = [];
  const pushAll = (points: readonly IntPoint[]): void => {
    for (const p of points) flat.push(p[0], p[1]);
  };
  if (feature.shape === "area") {
    const ringOffsets: number[] = [];
    for (const ring of feature.rings) {
      ringOffsets.push(flat.length / 2);
      pushAll(simplifyRing(ring, tolerance));
    }
    return { bytes: encodeIntegerPolyline(flat), ringOffsets };
  }
  pushAll(feature.shape === "line" ? simplifyPolyline(feature.rings[0]!, tolerance) : feature.rings[0]!);
  return { bytes: encodeIntegerPolyline(flat) };
}

// ---------------------------------------------------------------------------
// File serialization
// ---------------------------------------------------------------------------

interface FileEntry {
  readonly feature: PreparedFeature;
  readonly geometry: EncodedGeometry;
  readonly minZoom: number;
}

interface SerializedFile {
  readonly bytes: Uint8Array;
  readonly featureCounts: Record<string, number>;
}

const textEncoder = new TextEncoder();

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function countsInSchemaOrder(counts: ReadonlyMap<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const cls of BASEMAP_FEATURE_CLASSES) {
    const count = counts.get(cls);
    if (count !== undefined && count > 0) out[cls] = count;
  }
  return out;
}

function serializeChunk(kind: "basemap-overview" | "basemap-detail", chunkKey: string, entries: readonly FileEntry[]): SerializedFile {
  const names = new Set<string>();
  for (const entry of entries) if (entry.feature.name !== null) names.add(entry.feature.name);
  const strings = [...names].sort(compareStrings);
  const stringIndex = new Map<string, number>(strings.map((s, i) => [s, i]));

  const present = new Set<string>();
  for (const entry of entries) present.add(entry.feature.cls);
  const classes = BASEMAP_FEATURE_CLASSES.filter((cls) => present.has(cls));
  const classIndex = new Map<string, number>(classes.map((cls, i) => [cls, i]));

  const streams: Uint8Array[] = [];
  const counts = new Map<string, number>();
  let offset = 0;
  const features = entries.map((entry) => {
    const { feature, geometry, minZoom } = entry;
    streams.push(geometry.bytes);
    counts.set(feature.cls, (counts.get(feature.cls) ?? 0) + 1);
    const extras: { ringOffsets?: readonly number[]; nameIndex?: number; placeType?: BasemapPlaceType } = {};
    // A single-ring area (almost every building) omits the redundant `[0]`; see "Compact area rings".
    if (geometry.ringOffsets !== undefined && geometry.ringOffsets.length > 1) extras.ringOffsets = geometry.ringOffsets;
    if (feature.name !== null) extras.nameIndex = stringIndex.get(feature.name)!;
    if (feature.placeType !== null) extras.placeType = feature.placeType;
    const tuple: unknown[] = [feature.id, classIndex.get(feature.cls)!, minZoom, offset, geometry.bytes.length];
    if (Object.keys(extras).length > 0) tuple.push(extras);
    offset += geometry.bytes.length;
    return tuple;
  });

  const document = {
    schemaVersion: OSM_SCHEMA_VERSION,
    kind,
    chunkKey,
    strings,
    classes,
    geometry: encodeBase64Url(concatBytes(streams)),
    features,
  };
  return { bytes: textEncoder.encode(`${JSON.stringify(document)}\n`), featureCounts: countsInSchemaOrder(counts) };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

function sumCounts(into: Map<string, number>, counts: Readonly<Record<string, number>>): void {
  for (const [cls, count] of Object.entries(counts)) into.set(cls, (into.get(cls) ?? 0) + count);
}

/** Builds the v2 basemap files, the manifest and build statistics. Pure; no file system access. */
export function buildBasemap(collected: CollectedFeatures, options: BuildBasemapOptions): BasemapBuild {
  const grid = options.grid ?? createChunkGrid(collected.graphBounds, CHUNK_GRID_MARGIN_DEGREES);
  if (grid.cellSizeDegrees !== CHUNK_CELL_SIZE_DEGREES) {
    throw new RangeError(`buildBasemap: chunk grid cell size must be ${CHUNK_CELL_SIZE_DEGREES} degrees`);
  }
  const margin = options.marginDegrees ?? DEFAULT_CELL_MARGIN_DEGREES;
  const minArea = options.overviewMinAreaKm2 ?? DEFAULT_OVERVIEW_MIN_AREA_KM2;
  if (!Number.isFinite(margin) || margin < 0 || !Number.isFinite(minArea) || minArea < 0) {
    throw new RangeError("buildBasemap: marginDegrees and overviewMinAreaKm2 must be finite and non-negative");
  }

  const features = prepareFeatures(collected, minArea);

  // Overview: one file, geometry simplified for minZoom 8.
  const overviewEntries: FileEntry[] = [];
  for (const feature of features) {
    if (!feature.inOverview) continue;
    overviewEntries.push({ feature, geometry: encodeGeometry(feature, OVERVIEW_MIN_ZOOM), minZoom: OVERVIEW_MIN_ZOOM });
  }
  const overview = serializeChunk("basemap-overview", "overview", overviewEntries);

  // Detail: every feature goes into each cell its grown bounding box touches.
  const cells = new Map<string, FileEntry[]>();
  const placedIds = new Set<number>();
  const uniqueByClass = new Map<string, number>();
  let unplaced = 0;
  let copies = 0;
  for (const feature of features) {
    const b = feature.bounds;
    const keys = chunksIntersectingBox(
      {
        minLat: b.minLat / GEOMETRY_COORD_SCALE - margin,
        maxLat: b.maxLat / GEOMETRY_COORD_SCALE + margin,
        minLon: b.minLon / GEOMETRY_COORD_SCALE - margin,
        maxLon: b.maxLon / GEOMETRY_COORD_SCALE + margin,
      },
      0,
      grid,
    );
    if (keys.length === 0) {
      unplaced++;
      continue;
    }
    const minZoom = detailMinZoomForClass(feature.cls);
    feature.detail ??= encodeGeometry(feature, minZoom);
    const entry: FileEntry = { feature, geometry: feature.detail, minZoom };
    for (const key of keys) {
      let list = cells.get(key);
      if (list === undefined) {
        list = [];
        cells.set(key, list);
      }
      list.push(entry);
      copies++;
    }
    placedIds.add(feature.id);
    uniqueByClass.set(feature.cls, (uniqueByClass.get(feature.cls) ?? 0) + 1);
  }

  const files = new Map<string, Uint8Array>();
  const manifestFiles: OSMAssetManifest["files"][number][] = [];
  const byClass = new Map<string, number>();

  files.set(OVERVIEW_FILE_NAME, overview.bytes);
  manifestFiles.push({
    path: OVERVIEW_FILE_NAME,
    kind: "overview",
    chunkKey: "overview",
    bytes: overview.bytes.length,
    sha256: sha256Hex(overview.bytes),
    featureCounts: overview.featureCounts,
  });
  sumCounts(byClass, overview.featureCounts);

  const keys = [...cells.keys()].sort(compareStrings);
  for (const key of keys) {
    // Cells come from chunkKeyFor, so the key always parses; keep the check for a grid/key mismatch.
    const cell = parseChunkKey(key);
    if (cell === null || chunkKeyFor(cell.row, cell.col) !== key) throw new Error(`Invalid chunk key ${key}`);
    const serialized = serializeChunk("basemap-detail", key, cells.get(key)!);
    const name = `${DETAIL_DIRECTORY}/${key}.json`;
    files.set(name, serialized.bytes);
    manifestFiles.push({
      path: name,
      kind: "detail",
      chunkKey: key,
      bytes: serialized.bytes.length,
      sha256: sha256Hex(serialized.bytes),
      featureCounts: serialized.featureCounts,
    });
    sumCounts(byClass, serialized.featureCounts);
  }

  // Deterministic record of the size budgets (requirements 5.1, 5.2) as measured for this build.
  let detailTotal = 0;
  let largestDetail = 0;
  let largestDetailKey = "none";
  for (const file of manifestFiles) {
    if (file.kind !== "detail") continue;
    detailTotal += file.bytes;
    if (file.bytes > largestDetail) {
      largestDetail = file.bytes;
      largestDetailKey = file.chunkKey;
    }
  }
  const measuredNotes = [
    `Measured sizes (bytes): overview ${overview.bytes.length} of ${OVERVIEW_BUDGET_BYTES}; ` +
      `largest detail chunk ${largestDetail} (${largestDetailKey}) of ${DETAIL_CHUNK_BUDGET_BYTES}; ` +
      `detail total ${detailTotal} of ${DETAIL_TOTAL_BUDGET_BYTES}.`,
    `Encoding: feature tuples [id, classIndex, minZoom, offset, length, extras?] with a per-file classes table, ` +
      `cell margin ${margin} degrees, single-ring areas omit ringOffsets.`,
  ];
  const notes = [...(options.notes ?? []), ...measuredNotes];

  const g = collected.graphBounds;
  const bounds = collected.bounds;
  const tolerances: Record<string, number> = {};
  for (const band of TOLERANCE_BANDS) tolerances[band.name] = band.tolerance;

  const manifest: OSMAssetManifest = {
    schemaVersion: OSM_SCHEMA_VERSION,
    source: {
      pbfFile: SOURCE_PBF_FILE_NAME,
      bytes: options.source.bytes,
      sha256: options.source.sha256,
      attribution: OSM_ATTRIBUTION,
    },
    graph: {
      sourceSha256: options.graph.sourceSha256,
      recordsSha256: options.graph.recordsSha256,
      coordinateBounds: { minLat: g.minLat, maxLat: g.maxLat, minLon: g.minLon, maxLon: g.maxLon },
    },
    bounds: { south: bounds.minLat, west: bounds.minLon, north: bounds.maxLat, east: bounds.maxLon },
    chunkGrid: {
      cellSizeDegrees: 0.05,
      originLat: grid.originLat,
      originLon: grid.originLon,
      rows: grid.rows,
      columns: grid.columns,
    },
    encoding: {
      codec: GEOMETRY_CODEC,
      coordinateScale: GEOMETRY_COORD_SCALE,
      simplificationToleranceByBand: tolerances,
    },
    files: manifestFiles,
    totals: {
      byClass: countsInSchemaOrder(byClass),
      uniqueByClass: countsInSchemaOrder(uniqueByClass),
      omittedMultipolygonRelations: collected.multipolygons.relationsOmitted,
    },
    notes,
  };
  files.set(MANIFEST_FILE_NAME, textEncoder.encode(`${JSON.stringify(manifest, null, 2)}\n`));

  return {
    files,
    manifest,
    stats: {
      overviewFeatures: overviewEntries.length,
      detailChunks: keys.length,
      detailFeatureCopies: copies,
      uniqueDetailFeatures: placedIds.size,
      unplacedFeatures: unplaced,
    },
  };
}

/** Basemap file set as a map of file name to bytes (overview, detail chunks, manifest last). */
export function buildBasemapFiles(
  collected: CollectedFeatures,
  options: BuildBasemapOptions,
): ReadonlyMap<string, Uint8Array> {
  return buildBasemap(collected, options).files;
}
