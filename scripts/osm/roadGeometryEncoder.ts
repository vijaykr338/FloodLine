/**
 * Pure road geometry encoder (requirements 5.3, 6.5, 6.8, 6.9).
 *
 * `buildRoadGeometryFiles(entries, options)` turns joined ROAD entries (the
 * `entries` of `joinRoads`) into the road geometry file set, as a map of file
 * name (relative to `public/`, `/` separators) to bytes. It does no file system
 * access; `atomicWrite.ts` writes the result. Iteration order of the returned
 * map is the chunks by ascending chunk key, then the manifest, so the manifest
 * is written last.
 *
 * Files
 *   - `osm-road-geometry/<chunkKey>.json`   one per non-empty 0.05 degree cell.
 *   - `osm-road-geometry.manifest.json`     road geometry files only.
 *
 * Placement
 *   An entry is copied into every cell of the Chunk_Grid its bounding box
 *   (over the points, at scale 100000) intersects, so a viewport can find a
 *   road that crosses a cell border from any cell it touches. Inside a chunk,
 *   entries are sorted by ordinal. Runtime lookup keeps one entry per ordinal.
 *   An entry that touches no cell is an error (it would be missing from every
 *   chunk and break 100 percent coverage).
 *
 * Unique and duplicate counts
 *   A chunk's `uniqueEntryCount` counts the entries whose home cell is this
 *   chunk, where the home cell is the entry's lowest chunk key. Its
 *   `duplicateEntryCount` counts the other entries of the chunk, which are also
 *   stored in a lower-keyed chunk. The two add up to the chunk's entry count,
 *   and the unique counts over all chunks add up to the number of entries.
 *
 * Encoding
 *   Points use the shared `delta-zigzag-varint-v1` codec at scale 100000 with
 *   no simplification, so decoded points equal the source coordinates (the
 *   source has 5 decimals). Names and highway classes share one strings table
 *   per chunk, sorted by UTF-16 code units; `nameIndex` and `highwayIndex` are
 *   -1 when the name or class is absent. Each entry owns an `{offset, length}`
 *   slice of the chunk's one geometry stream.
 *
 * Size budget
 *   A chunk file larger than `MAX_ROAD_CHUNK_BYTES` (1,000,000) fails the build
 *   with a `RoadChunkTooLargeError` that names the cell key.
 *
 * Manifest totals
 *   `options.totals` supplies the manifest totals when the caller computed them
 *   (for example `roadCoverageReport.ts`). When absent they are computed here
 *   from the entries: `totalRoads` comes from `options.totalRoads` (default the
 *   entry count), the shape-length figures from `options.shapeDiagnostics`
 *   (default 0), and `byHighwayClass` counts entries with a known highway only,
 *   so the unknown ones are in no class. Every other figure is derived from the
 *   entries.
 *
 * Determinism
 *   Entries sorted by ordinal, strings by UTF-16 code units, chunks by key,
 *   object keys in a fixed order, and no timestamp or environment value.
 */
import { createHash } from "node:crypto";
import { GEOMETRY_CODEC, GEOMETRY_COORD_SCALE, OSM_SCHEMA_VERSION } from "../../src/basemap/basemapTypes.ts";
import { CHUNK_GRID, chunksIntersectingBox, type ChunkGrid } from "../../src/geometry/chunkGrid.ts";
import { concatBytes, encodeBase64Url, encodePolyline } from "../../src/geometry/polylineCodec.ts";
import type { RoadGeometryManifest, RoadGeometryManifestTotals } from "../../src/geometry/presentationTypes.ts";
import type { RoadJoinEntry, ShapeLengthDiagnostics } from "./roadJoin.ts";

export const ROAD_GEOMETRY_DIRECTORY = "osm-road-geometry";
export const ROAD_GEOMETRY_MANIFEST_FILE_NAME = "osm-road-geometry.manifest.json";
export const ROAD_GRAPH_FILE_NAME = "road_graph.json";
/** Largest allowed size of one road geometry chunk file, in bytes (requirement 5.3). */
export const MAX_ROAD_CHUNK_BYTES = 1_000_000;

/** The entry fields the encoder reads. `RoadJoinEntry` satisfies it. */
export type RoadGeometryEntryInput = Pick<RoadJoinEntry, "ordinal" | "points" | "name" | "highway">;

export interface BuildRoadGeometryOptions {
  /** SHA-256 of the verified graph source (`graph-compact.rl`), recorded in the manifest and every chunk. */
  readonly graphSourceSha256: string;
  /** SHA-256 of `public/graph-compact.records.json`, recorded in the manifest. */
  readonly graphRecordsSha256: string;
  /** Size and SHA-256 of `road_graph.json`, recorded in the manifest and every chunk (hash). */
  readonly roadGraph: { readonly bytes: number; readonly sha256: string };
  /** Chunk grid. Default: the production `CHUNK_GRID`. Its cell size must be 0.05 degrees. */
  readonly grid?: ChunkGrid;
  /** Manifest totals computed by the caller. When given they are written unchanged. */
  readonly totals?: RoadGeometryManifestTotals;
  /** Number of audited ROADs, used for `totalRoads` when `totals` is absent. Default: the entry count. */
  readonly totalRoads?: number;
  /** Shape-length figures used when `totals` is absent. Default: zeros. */
  readonly shapeDiagnostics?: ShapeLengthDiagnostics;
  /** Largest allowed chunk file size. Default `MAX_ROAD_CHUNK_BYTES`; lowered by tests only. */
  readonly maxChunkBytes?: number;
}

export interface RoadGeometryBuildStats {
  readonly entries: number;
  readonly chunks: number;
  /** Entry copies over all chunks. */
  readonly entryCopies: number;
  readonly totalChunkBytes: number;
  readonly largestChunkBytes: number;
  readonly largestChunkKey: string | null;
}

export interface RoadGeometryBuild {
  /** File name to bytes; chunks by key, manifest last. */
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly manifest: RoadGeometryManifest;
  readonly stats: RoadGeometryBuildStats;
}

/** A chunk file would exceed the size limit. */
export class RoadChunkTooLargeError extends Error {
  readonly chunkKey: string;
  readonly bytes: number;
  readonly limit: number;
  constructor(chunkKey: string, bytes: number, limit: number) {
    super(`Road geometry chunk ${chunkKey} is ${bytes} bytes, over the ${limit} byte limit`);
    this.name = "RoadChunkTooLargeError";
    this.chunkKey = chunkKey;
    this.bytes = bytes;
    this.limit = limit;
  }
}

const textEncoder = new TextEncoder();

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface PlacedEntry {
  readonly entry: RoadGeometryEntryInput;
  /** Encoded points, computed once however many cells hold a copy. */
  readonly bytes: Uint8Array;
}

interface ChunkMembers {
  readonly placed: PlacedEntry[];
  unique: number;
  duplicate: number;
}

function validateEntry(entry: RoadGeometryEntryInput): void {
  if (!Number.isSafeInteger(entry.ordinal) || entry.ordinal < 0) {
    throw new RangeError(`Road geometry entry has invalid ordinal ${String(entry.ordinal)}`);
  }
  if (entry.points.length < 2) {
    throw new RangeError(`Road geometry entry ordinal=${entry.ordinal} has fewer than two points`);
  }
}

/** Bounding box of the points at scale 100000, in degrees (what a decoded chunk would give). */
function boxOf(entry: RoadGeometryEntryInput) {
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const [lat, lon] of entry.points) {
    const la = Math.round(lat * GEOMETRY_COORD_SCALE) / GEOMETRY_COORD_SCALE;
    const lo = Math.round(lon * GEOMETRY_COORD_SCALE) / GEOMETRY_COORD_SCALE;
    if (la < minLat) minLat = la;
    if (la > maxLat) maxLat = la;
    if (lo < minLon) minLon = lo;
    if (lo > maxLon) maxLon = lo;
  }
  return { minLat, maxLat, minLon, maxLon };
}

function serializeChunk(
  chunkKey: string,
  placed: readonly PlacedEntry[],
  options: BuildRoadGeometryOptions,
): Uint8Array {
  const names = new Set<string>();
  for (const { entry } of placed) {
    if (entry.name !== null) names.add(entry.name);
    if (entry.highway !== null) names.add(entry.highway);
  }
  const strings = [...names].sort(compareStrings);
  const stringIndex = new Map<string, number>(strings.map((s, i) => [s, i]));

  const streams: Uint8Array[] = [];
  let offset = 0;
  const entries = placed.map(({ entry, bytes }) => {
    streams.push(bytes);
    const out = {
      ordinal: entry.ordinal,
      geometry: { offset, length: bytes.length },
      nameIndex: entry.name === null ? -1 : stringIndex.get(entry.name)!,
      highwayIndex: entry.highway === null ? -1 : stringIndex.get(entry.highway)!,
    };
    offset += bytes.length;
    return out;
  });

  const document = {
    schemaVersion: OSM_SCHEMA_VERSION,
    kind: "road-geometry",
    chunkKey,
    graphSourceSha256: options.graphSourceSha256,
    roadGraphSha256: options.roadGraph.sha256,
    encoding: { codec: GEOMETRY_CODEC, coordinateScale: GEOMETRY_COORD_SCALE },
    strings,
    geometry: encodeBase64Url(concatBytes(streams)),
    entries,
  };
  return textEncoder.encode(`${JSON.stringify(document)}\n`);
}

function computeTotals(
  entries: readonly RoadGeometryEntryInput[],
  options: BuildRoadGeometryOptions,
): RoadGeometryManifestTotals {
  let named = 0;
  let twoPoint = 0;
  const classCounts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.name !== null) named++;
    if (entry.points.length === 2) twoPoint++;
    if (entry.highway !== null) classCounts.set(entry.highway, (classCounts.get(entry.highway) ?? 0) + 1);
  }
  const totalRoads = options.totalRoads ?? entries.length;
  const byHighwayClass: Record<string, number> = {};
  for (const key of [...classCounts.keys()].sort(compareStrings)) byHighwayClass[key] = classCounts.get(key)!;
  return {
    totalRoads,
    entryCount: entries.length,
    coveragePercent: totalRoads === 0 ? 100 : (entries.length / totalRoads) * 100,
    namedRoads: named,
    unnamedRoads: entries.length - named,
    twoPointRoads: twoPoint,
    byHighwayClass,
    shapeLengthDiffersCount: options.shapeDiagnostics?.shapeLengthDiffersCount ?? 0,
    maxShapeToLengthRatio: options.shapeDiagnostics?.maxShapeToLengthRatio ?? 0,
  };
}

/** Builds the road geometry files, the manifest and build statistics. Pure; no file system access. */
export function buildRoadGeometry(
  entries: readonly RoadGeometryEntryInput[],
  options: BuildRoadGeometryOptions,
): RoadGeometryBuild {
  const grid = options.grid ?? CHUNK_GRID;
  if (grid.cellSizeDegrees !== 0.05) throw new RangeError("buildRoadGeometry: chunk grid cell size must be 0.05 degrees");
  const maxChunkBytes = options.maxChunkBytes ?? MAX_ROAD_CHUNK_BYTES;

  const sorted = [...entries].sort((a, b) => a.ordinal - b.ordinal);
  for (let i = 0; i < sorted.length; i++) {
    validateEntry(sorted[i]!);
    if (i > 0 && sorted[i]!.ordinal === sorted[i - 1]!.ordinal) {
      throw new Error(`Duplicate road geometry entry for ordinal ${sorted[i]!.ordinal}`);
    }
  }

  // Place every entry in each cell its bounding box intersects. Entries are visited by ordinal,
  // so each chunk's list is already ordered by ordinal.
  const cells = new Map<string, ChunkMembers>();
  let copies = 0;
  for (const entry of sorted) {
    const keys = [...chunksIntersectingBox(boxOf(entry), 0, grid)].sort(compareStrings);
    if (keys.length === 0) {
      throw new RangeError(`Road geometry entry ordinal=${entry.ordinal} lies outside the chunk grid`);
    }
    const placed: PlacedEntry = { entry, bytes: encodePolyline(entry.points) };
    keys.forEach((key, index) => {
      let members = cells.get(key);
      if (members === undefined) {
        members = { placed: [], unique: 0, duplicate: 0 };
        cells.set(key, members);
      }
      members.placed.push(placed);
      if (index === 0) members.unique++;
      else members.duplicate++;
      copies++;
    });
  }

  const files = new Map<string, Uint8Array>();
  const manifestChunks: RoadGeometryManifest["chunks"][number][] = [];
  let totalBytes = 0;
  let largestBytes = 0;
  let largestKey: string | null = null;

  for (const key of [...cells.keys()].sort(compareStrings)) {
    const members = cells.get(key)!;
    const bytes = serializeChunk(key, members.placed, options);
    if (bytes.length > maxChunkBytes) throw new RoadChunkTooLargeError(key, bytes.length, maxChunkBytes);
    const path = `${ROAD_GEOMETRY_DIRECTORY}/${key}.json`;
    files.set(path, bytes);
    manifestChunks.push({
      chunkKey: key,
      path,
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
      uniqueEntryCount: members.unique,
      duplicateEntryCount: members.duplicate,
    });
    totalBytes += bytes.length;
    if (bytes.length > largestBytes) {
      largestBytes = bytes.length;
      largestKey = key;
    }
  }

  const manifest: RoadGeometryManifest = {
    schemaVersion: OSM_SCHEMA_VERSION,
    graphSourceSha256: options.graphSourceSha256,
    graphRecordsSha256: options.graphRecordsSha256,
    roadGraph: { file: ROAD_GRAPH_FILE_NAME, bytes: options.roadGraph.bytes, sha256: options.roadGraph.sha256 },
    encoding: { codec: GEOMETRY_CODEC, coordinateScale: GEOMETRY_COORD_SCALE },
    totals: options.totals ?? computeTotals(sorted, options),
    chunks: manifestChunks,
  };
  files.set(ROAD_GEOMETRY_MANIFEST_FILE_NAME, textEncoder.encode(`${JSON.stringify(manifest, null, 2)}\n`));

  return {
    files,
    manifest,
    stats: {
      entries: sorted.length,
      chunks: manifestChunks.length,
      entryCopies: copies,
      totalChunkBytes: totalBytes,
      largestChunkBytes: largestBytes,
      largestChunkKey: largestKey,
    },
  };
}

/** Road geometry file set as a map of file name to bytes (chunks by key, manifest last). */
export function buildRoadGeometryFiles(
  entries: readonly RoadGeometryEntryInput[],
  options: BuildRoadGeometryOptions,
): ReadonlyMap<string, Uint8Array> {
  return buildRoadGeometry(entries, options).files;
}
