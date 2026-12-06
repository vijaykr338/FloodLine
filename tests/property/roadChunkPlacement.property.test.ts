/**
 * Property 8 (detailed-osm-map-and-road-geometry): Chunk placement completeness.
 *
 * For every generated entry set, `buildRoadGeometryFiles` writes each entry into
 * every Chunk_Grid cell that its bounding box intersects (per
 * `chunksIntersectingBox`) and into no other cell. Each chunk lists an ordinal at
 * most once, and the union of the ordinals of all chunks equals the ROAD ordinal
 * set. The chunks are decoded with the shared `polylineCodec`, so the bounding
 * box is the one a runtime reader would compute from the stored points.
 *
 * **Validates: Requirements 6.8, 7.2**
 */
// Feature: detailed-osm-map-and-road-geometry, Property 8
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  buildRoadGeometryFiles,
  ROAD_GEOMETRY_DIRECTORY,
  ROAD_GEOMETRY_MANIFEST_FILE_NAME,
  type BuildRoadGeometryOptions,
  type RoadGeometryEntryInput,
} from "../../scripts/osm/roadGeometryEncoder";
import { chunksIntersectingBox, createChunkGrid } from "../../src/geometry/chunkGrid";
import { decodeBase64Url, decodePolyline, sliceGeometryStream } from "../../src/geometry/polylineCodec";
import { propertyConfig } from "./propertyTestHelpers";

const SCALE = 100_000;

/** A 5 by 5 grid of 0.05 degree cells with no margin, so generated boxes often share and span cells. */
const GRID = createChunkGrid({ minLat: 35.0, maxLat: 35.25, minLon: -82.25, maxLon: -82.0 }, 0);

const LAT_MIN = 3_500_000;
/** One scaled unit below the grid's upper edge: a box whose minimum is exactly on that edge matches no cell in chunksIntersectingBox; production grids have a 0.02 degree margin, so it cannot occur there. */
const LAT_MAX = 3_525_000 - 1;
const LON_MIN = -8_225_000;
const LON_MAX = -8_200_000 - 1;

const OPTIONS: BuildRoadGeometryOptions = {
  graphSourceSha256: "a".repeat(64),
  graphRecordsSha256: "b".repeat(64),
  roadGraph: { bytes: 1, sha256: "c".repeat(64) },
  grid: GRID,
};

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/**
 * A polyline of two to six points inside the grid. A random spread keeps some
 * boxes inside one cell and lets others cover many cells; cell borders at
 * multiples of 5000 scaled units are hit often through the multiple-of-5000 base.
 */
const pointsArbitrary: fc.Arbitrary<[number, number][]> = fc
  .record({
    baseLat: fc.oneof(fc.integer({ min: LAT_MIN, max: LAT_MAX }), fc.integer({ min: 0, max: 4 }).map((k) => LAT_MIN + k * 5_000)),
    baseLon: fc.oneof(fc.integer({ min: LON_MIN, max: LON_MAX }), fc.integer({ min: 0, max: 4 }).map((k) => LON_MIN + k * 5_000)),
    spread: fc.constantFrom(0, 50, 2_000, 6_000, 25_000),
    offsets: fc.array(fc.tuple(fc.integer({ min: -1, max: 1 }), fc.integer({ min: -1, max: 1 })), { minLength: 1, maxLength: 5 }),
  })
  .map(({ baseLat, baseLon, spread, offsets }) => {
    const points: [number, number][] = [[baseLat, baseLon]];
    for (const [dLat, dLon] of offsets) {
      points.push([clamp(baseLat + dLat * spread, LAT_MIN, LAT_MAX), clamp(baseLon + dLon * spread, LON_MIN, LON_MAX)]);
    }
    return points.map(([lat, lon]): [number, number] => [lat / SCALE, lon / SCALE]);
  });

const entrySetArbitrary: fc.Arbitrary<RoadGeometryEntryInput[]> = fc
  .uniqueArray(
    fc.record({
      ordinal: fc.integer({ min: 0, max: 5_000 }),
      points: pointsArbitrary,
      name: fc.option(fc.constantFrom("Main St", "Oak Ave", "Elm Rd"), { nil: null }),
      highway: fc.option(fc.constantFrom("primary", "residential", "service"), { nil: null }),
    }),
    { selector: (entry) => entry.ordinal, minLength: 0, maxLength: 30 },
  )
  .map((entries) => entries.filter((entry) => entry.points.length >= 2));

// ---------------------------------------------------------------------------
// Chunk decoding
// ---------------------------------------------------------------------------

interface ChunkDocument {
  readonly chunkKey: string;
  readonly geometry: string;
  readonly entries: readonly {
    readonly ordinal: number;
    readonly geometry: { readonly offset: number; readonly length: number };
  }[];
}

interface DecodedChunkEntry {
  readonly ordinal: number;
  readonly points: readonly (readonly [number, number])[];
}

const textDecoder = new TextDecoder();

function decodeChunk(bytes: Uint8Array): { key: string; entries: DecodedChunkEntry[] } {
  const document = JSON.parse(textDecoder.decode(bytes)) as ChunkDocument;
  const stream = decodeBase64Url(document.geometry);
  return {
    key: document.chunkKey,
    entries: document.entries.map((entry) => ({
      ordinal: entry.ordinal,
      points: decodePolyline(sliceGeometryStream(stream, entry.geometry.offset, entry.geometry.length)),
    })),
  };
}

function boxOf(points: readonly (readonly [number, number])[]) {
  const lats = points.map((point) => point[0]);
  const lons = points.map((point) => point[1]);
  return { minLat: Math.min(...lats), maxLat: Math.max(...lats), minLon: Math.min(...lons), maxLon: Math.max(...lons) };
}

// ---------------------------------------------------------------------------
// Property
// ---------------------------------------------------------------------------

describe("Property 8: chunk placement completeness", () => {
  it("places every entry in exactly the cells its bounding box intersects, once, covering the ordinal set", () => {
    fc.assert(
      fc.property(entrySetArbitrary, (entries) => {
        const files = buildRoadGeometryFiles(entries, OPTIONS);

        const chunks = new Map<string, DecodedChunkEntry[]>();
        for (const [name, bytes] of files) {
          if (name === ROAD_GEOMETRY_MANIFEST_FILE_NAME) continue;
          expect(name.startsWith(`${ROAD_GEOMETRY_DIRECTORY}/`)).toBe(true);
          const chunk = decodeChunk(bytes);
          expect(name).toBe(`${ROAD_GEOMETRY_DIRECTORY}/${chunk.key}.json`);
          expect(chunks.has(chunk.key)).toBe(false);
          chunks.set(chunk.key, chunk.entries);
        }

        // Each chunk lists an ordinal at most once.
        for (const [key, chunkEntries] of chunks) {
          const ordinals = chunkEntries.map((entry) => entry.ordinal);
          expect(new Set(ordinals).size, `chunk ${key} repeats an ordinal`).toBe(ordinals.length);
        }

        // Cells holding each ordinal, as found in the written chunks.
        const placedCells = new Map<number, string[]>();
        for (const [key, chunkEntries] of chunks) {
          for (const entry of chunkEntries) {
            const cells = placedCells.get(entry.ordinal) ?? [];
            cells.push(key);
            placedCells.set(entry.ordinal, cells);
          }
        }

        // Union of chunk ordinals equals the ROAD ordinal set.
        expect([...placedCells.keys()].sort((a, b) => a - b)).toEqual(
          entries.map((entry) => entry.ordinal).sort((a, b) => a - b),
        );

        // Each entry is in exactly the intersected cells, and its decoded points equal the source.
        for (const entry of entries) {
          const expectedCells = [...chunksIntersectingBox(boxOf(entry.points), 0, GRID)].sort();
          expect(expectedCells.length).toBeGreaterThan(0);
          expect([...(placedCells.get(entry.ordinal) ?? [])].sort(), `ordinal ${entry.ordinal}`).toEqual(expectedCells);

          const decoded = chunks.get(expectedCells[0]!)!.find((candidate) => candidate.ordinal === entry.ordinal)!;
          expect(decoded.points).toEqual(entry.points);
          for (const key of expectedCells) {
            const copy = chunks.get(key)!.find((candidate) => candidate.ordinal === entry.ordinal)!;
            expect(copy.points).toEqual(entry.points);
          }
        }
      }),
      propertyConfig(8),
    );
  });

  it("writes only the manifest for an empty entry set", () => {
    const files = buildRoadGeometryFiles([], OPTIONS);
    expect([...files.keys()]).toEqual([ROAD_GEOMETRY_MANIFEST_FILE_NAME]);
  });
});
