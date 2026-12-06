import { describe, expect, it } from "vitest";
import { chunkKeyFor, createChunkGrid } from "../../src/geometry/chunkGrid";
import { decodeBase64Url, decodePolyline, sliceGeometryStream } from "../../src/geometry/polylineCodec";
import {
  RoadChunkTooLargeError,
  buildRoadGeometry,
  buildRoadGeometryFiles,
  type BuildRoadGeometryOptions,
  type RoadGeometryEntryInput,
} from "../../scripts/osm/roadGeometryEncoder";

const GRID = createChunkGrid({ minLat: 35.0, maxLat: 35.2, minLon: -82.2, maxLon: -82.0 }, 0);
const OPTIONS: BuildRoadGeometryOptions = {
  graphSourceSha256: "a".repeat(64),
  graphRecordsSha256: "b".repeat(64),
  roadGraph: { bytes: 123, sha256: "c".repeat(64) },
  grid: GRID,
};

const entry = (
  ordinal: number,
  points: [number, number][],
  name: string | null = null,
  highway: string | null = null,
): RoadGeometryEntryInput => ({ ordinal, points, name, highway });

// Cell r000c000 spans lat 35.00-35.05, lon -82.20 to -82.15; r000c001 spans lon -82.15 to -82.10.
const INSIDE_ONE = entry(5, [[35.01, -82.19], [35.02, -82.18]], "Oak St", "residential");
const CROSSING = entry(2, [[35.01, -82.16], [35.02, -82.14]], "Elm St", "primary");
const UNNAMED = entry(9, [[35.03, -82.19], [35.04, -82.18], [35.045, -82.17]]);

const text = new TextDecoder();

function parseChunk(bytes: Uint8Array) {
  return JSON.parse(text.decode(bytes)) as {
    chunkKey: string;
    strings: string[];
    geometry: string;
    entries: { ordinal: number; geometry: { offset: number; length: number }; nameIndex: number; highwayIndex: number }[];
  };
}

describe("buildRoadGeometryFiles", () => {
  it("places each entry in every intersected cell, sorted by ordinal, with the manifest last", () => {
    const files = buildRoadGeometryFiles([INSIDE_ONE, UNNAMED, CROSSING], OPTIONS);
    const names = [...files.keys()];
    expect(names).toEqual([
      "osm-road-geometry/r000c000.json",
      "osm-road-geometry/r000c001.json",
      "osm-road-geometry.manifest.json",
    ]);

    const c0 = parseChunk(files.get("osm-road-geometry/r000c000.json")!);
    const c1 = parseChunk(files.get("osm-road-geometry/r000c001.json")!);
    expect(c0.chunkKey).toBe(chunkKeyFor(0, 0));
    expect(c0.entries.map((e) => e.ordinal)).toEqual([2, 5, 9]);
    expect(c1.entries.map((e) => e.ordinal)).toEqual([2]);
  });

  it("writes a sorted shared strings table, -1 for absent values, and lossless points", () => {
    const files = buildRoadGeometryFiles([INSIDE_ONE, UNNAMED, CROSSING], OPTIONS);
    const chunk = parseChunk(files.get("osm-road-geometry/r000c000.json")!);
    expect(chunk.strings).toEqual(["Elm St", "Oak St", "primary", "residential"]);
    const byOrdinal = new Map(chunk.entries.map((e) => [e.ordinal, e]));
    expect(byOrdinal.get(9)).toMatchObject({ nameIndex: -1, highwayIndex: -1 });
    expect(byOrdinal.get(5)).toMatchObject({ nameIndex: 1, highwayIndex: 3 });

    const stream = decodeBase64Url(chunk.geometry);
    const e9 = byOrdinal.get(9)!;
    const decoded = decodePolyline(sliceGeometryStream(stream, e9.geometry.offset, e9.geometry.length));
    expect(decoded).toEqual(UNNAMED.points);
  });

  it("records chunk hashes, unique and duplicate counts, and computed totals in the manifest", () => {
    const build = buildRoadGeometry([INSIDE_ONE, UNNAMED, CROSSING], { ...OPTIONS, totalRoads: 3 });
    const { manifest } = build;
    expect(manifest.roadGraph).toEqual({ file: "road_graph.json", bytes: 123, sha256: "c".repeat(64) });
    expect(manifest.chunks.map((c) => [c.chunkKey, c.uniqueEntryCount, c.duplicateEntryCount])).toEqual([
      ["r000c000", 3, 0],
      ["r000c001", 0, 1],
    ]);
    expect(manifest.chunks.reduce((n, c) => n + c.uniqueEntryCount, 0)).toBe(3);
    expect(manifest.totals).toMatchObject({
      totalRoads: 3,
      entryCount: 3,
      coveragePercent: 100,
      namedRoads: 2,
      unnamedRoads: 1,
      twoPointRoads: 2,
      byHighwayClass: { primary: 1, residential: 1 },
    });
    for (const chunk of manifest.chunks) {
      expect(build.files.get(chunk.path)!.length).toBe(chunk.bytes);
    }
  });

  it("is deterministic regardless of input order", () => {
    const a = buildRoadGeometryFiles([INSIDE_ONE, UNNAMED, CROSSING], OPTIONS);
    const b = buildRoadGeometryFiles([CROSSING, UNNAMED, INSIDE_ONE], OPTIONS);
    expect([...b.keys()]).toEqual([...a.keys()]);
    for (const [name, bytes] of a) expect(Buffer.from(b.get(name)!).equals(Buffer.from(bytes))).toBe(true);
  });

  it("uses caller supplied totals unchanged", () => {
    const totals = {
      totalRoads: 10,
      entryCount: 1,
      coveragePercent: 10,
      namedRoads: 1,
      unnamedRoads: 0,
      twoPointRoads: 1,
      byHighwayClass: { residential: 1 },
      shapeLengthDiffersCount: 4,
      maxShapeToLengthRatio: 2.5,
    };
    expect(buildRoadGeometry([INSIDE_ONE], { ...OPTIONS, totals }).manifest.totals).toEqual(totals);
  });

  it("fails with the cell key when a chunk is over the size limit", () => {
    try {
      buildRoadGeometryFiles([INSIDE_ONE], { ...OPTIONS, maxChunkBytes: 50 });
      expect.unreachable("expected a size failure");
    } catch (error) {
      expect(error).toBeInstanceOf(RoadChunkTooLargeError);
      expect((error as RoadChunkTooLargeError).chunkKey).toBe("r000c000");
      expect((error as Error).message).toContain("r000c000");
    }
  });

  it("rejects duplicate ordinals and entries outside the grid", () => {
    expect(() => buildRoadGeometryFiles([INSIDE_ONE, { ...CROSSING, ordinal: 5 }], OPTIONS)).toThrow(/Duplicate/);
    expect(() => buildRoadGeometryFiles([entry(1, [[40, -70], [40.01, -70.01]])], OPTIONS)).toThrow(/outside the chunk grid/);
  });
});
