/**
 * Unit tests for scripts/osm/basemapEncoder.ts and scripts/osm/atomicWrite.ts.
 * Requirements 4.2, 4.3, 4.4, 4.7.
 */
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { writeFileAtomic, writeFilesAtomic } from "../../scripts/osm/atomicWrite";
import {
  MANIFEST_FILE_NAME,
  OVERVIEW_FILE_NAME,
  bandForZoom,
  basemapFeatureId,
  buildBasemap,
  buildBasemapFiles,
  simplifyPolyline,
  simplifyRing,
} from "../../scripts/osm/basemapEncoder";
import { collectFeatures, type CollectorElement } from "../../scripts/osm/featureCollector";
import { expandBasemapFeature, type BasemapFeatureTuple } from "../../src/basemap/basemapTypes";
import { decodeBase64Url, decodeIntegerPolyline, encodeIntegerPolyline, sliceGeometryStream } from "../../src/geometry/polylineCodec";

type P = readonly [number, number];

describe("simplifyPolyline", () => {
  it("drops points within tolerance and keeps both endpoints", () => {
    const line: P[] = [[0, 0], [0, 5], [0, 10], [3, 20], [0, 30]];
    expect(simplifyPolyline(line, 2)).toEqual([[0, 0], [3, 20], [0, 30]]);
  });

  it("keeps the endpoints of a closed line even with a huge tolerance", () => {
    const loop: P[] = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
    const out = simplifyPolyline(loop, 1000);
    expect(out[0]).toEqual([0, 0]);
    expect(out[out.length - 1]).toEqual([0, 0]);
    expect(out.length).toBeGreaterThanOrEqual(2);
  });

  it("returns the input unchanged for two points", () => {
    expect(simplifyPolyline([[1, 2], [3, 4]], 100)).toEqual([[1, 2], [3, 4]]);
  });
});

describe("simplifyRing", () => {
  it("removes collinear vertices but keeps the ring closed with its corners", () => {
    const ring: P[] = [[0, 0], [0, 500], [0, 1000], [1000, 1000], [1000, 500], [1000, 0], [0, 0]];
    const out = simplifyRing(ring, 2);
    expect(out).toEqual([[0, 0], [0, 1000], [1000, 1000], [1000, 0], [0, 0]]);
  });

  it("keeps a small ring closed with at least four points", () => {
    const triangle: P[] = [[0, 0], [0, 4], [4, 0], [0, 0]];
    const out = simplifyRing(triangle, 50);
    expect(out.length).toBeGreaterThanOrEqual(4);
    expect(out[0]).toEqual(out[out.length - 1]);
  });
});

describe("tolerance bands and feature ids", () => {
  it("maps zooms to the documented tolerances", () => {
    expect([8, 10, 11, 12, 13, 14, 15, 16, 17, 18].map((z) => bandForZoom(z).tolerance)).toEqual([
      8, 8, 4, 4, 3, 3, 2, 2, 1, 1,
    ]);
  });

  it("gives distinct ids to the same OSM id in different roles and parts", () => {
    const ids = [
      basemapFeatureId("line", 7, 0),
      basemapFeatureId("line", 7, 1),
      basemapFeatureId("polygon-way", 7, 0),
      basemapFeatureId("polygon-relation", 7, 0),
      basemapFeatureId("place", 7, 0),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });
});

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const BOUNDS = { minLat: 35.5, maxLat: 35.6, minLon: -78.7, maxLon: -78.6 };
const OPTIONS = { bounds: BOUNDS, marginDegrees: 0 };
const BUILD_OPTIONS = {
  source: { bytes: 123, sha256: "a".repeat(64) },
  graph: { sourceSha256: "b".repeat(64), recordsSha256: "c".repeat(64) },
};

function fixtureElements(): CollectorElement[] {
  const elements: CollectorElement[] = [];
  // Primary road: 40 nodes, slightly jittered around a straight east-west line.
  const roadRefs: number[] = [];
  for (let i = 0; i < 40; i++) {
    const id = 1000 + i;
    elements.push({ type: "node", id, lat: 35.52 + (i % 2) * 0.000004, lon: -78.69 + i * 0.002 });
    roadRefs.push(id);
  }
  elements.push({ type: "way", id: 10, refs: roadRefs, tags: { highway: "primary", name: "Main Street" } });
  // Building (about 20 m square), closed way.
  const corners: [number, number][] = [
    [35.55, -78.65],
    [35.55, -78.6498],
    [35.5502, -78.6498],
    [35.5502, -78.65],
  ];
  corners.forEach(([lat, lon], i) => elements.push({ type: "node", id: 2000 + i, lat, lon }));
  elements.push({ type: "way", id: 20, refs: [2000, 2001, 2002, 2003, 2000], tags: { building: "yes" } });
  // Lake of about 4 square kilometers, closed way.
  const lake: [number, number][] = [
    [35.56, -78.68],
    [35.56, -78.66],
    [35.58, -78.66],
    [35.58, -78.68],
  ];
  lake.forEach(([lat, lon], i) => elements.push({ type: "node", id: 3000 + i, lat, lon }));
  elements.push({ type: "way", id: 30, refs: [3000, 3001, 3002, 3003, 3000], tags: { natural: "water" } });
  elements.push({ type: "node", id: 4000, lat: 35.57, lon: -78.62, tags: { place: "city", name: "Fixtureville" } });
  return elements;
}

function shuffled(elements: CollectorElement[], seed: number): CollectorElement[] {
  const out = [...elements];
  let state = seed;
  for (let i = out.length - 1; i > 0; i--) {
    state = (state * 1664525 + 1013904223) % 4294967296;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

describe("buildBasemapFiles", () => {
  it("is byte-identical for shuffled input and lists the manifest last", async () => {
    const a = buildBasemapFiles(await collectFeatures(shuffled(fixtureElements(), 1), OPTIONS), BUILD_OPTIONS);
    const b = buildBasemapFiles(await collectFeatures(shuffled(fixtureElements(), 2), OPTIONS), BUILD_OPTIONS);
    expect([...a.keys()]).toEqual([...b.keys()]);
    for (const [name, bytes] of a) expect(Buffer.from(bytes).equals(Buffer.from(b.get(name)!))).toBe(true);
    const names = [...a.keys()];
    expect(names[0]).toBe(OVERVIEW_FILE_NAME);
    expect(names[names.length - 1]).toBe(MANIFEST_FILE_NAME);
    expect(names.length).toBeGreaterThan(2);
  });

  it("splits overview and detail, simplifies lines, and round-trips geometry", async () => {
    const collected = await collectFeatures(fixtureElements(), OPTIONS);
    const { files, manifest, stats } = buildBasemap(collected, BUILD_OPTIONS);

    const overview = JSON.parse(new TextDecoder().decode(files.get(OVERVIEW_FILE_NAME)!));
    expect(overview.kind).toBe("basemap-overview");
    const expanded = (overview.features as BasemapFeatureTuple[]).map((tuple) => {
      const feature = expandBasemapFeature(overview.classes, tuple);
      expect(feature).not.toBeNull();
      return feature!;
    });
    const classes = expanded.map((f) => f.class);
    expect(classes).toEqual(expect.arrayContaining(["primary", "water", "place"]));
    expect(classes).not.toContain("building");
    expect(overview.classes).not.toContain("building");
    const ids = expanded.map((f) => f.id);
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
    // A single-ring lake has no ringOffsets; the place carries a name index and its type.
    expect(expanded.find((f) => f.class === "water")!.geometry.ringOffsets).toBeUndefined();
    expect(expanded.find((f) => f.class === "place")).toMatchObject({ nameIndex: 0, placeType: "city" });

    const stream = decodeBase64Url(overview.geometry);
    const road = expanded.find((f) => f.class === "primary")!;
    const decoded = decodeIntegerPolyline(sliceGeometryStream(stream, road.geometry.offset, road.geometry.length));
    const original = collected.lines[0]!.points;
    expect(decoded.length / 2).toBeLessThan(original.length);
    expect([decoded[0], decoded[1]]).toEqual([...original[0]!]);
    expect([decoded[decoded.length - 2], decoded[decoded.length - 1]]).toEqual([...original[original.length - 1]!]);
    expect([...encodeIntegerPolyline(decoded)]).toEqual([...sliceGeometryStream(stream, road.geometry.offset, road.geometry.length)]);
    expect(overview.strings).toEqual(["Fixtureville", "Main Street"]);

    // Detail chunks hold every feature, including the building that the overview omits.
    const detailNames = [...files.keys()].filter((n) => n.startsWith("osm-detail/"));
    expect(detailNames.length).toBe(stats.detailChunks);
    const buildingChunks = detailNames.filter((n) =>
      (JSON.parse(new TextDecoder().decode(files.get(n)!)).classes as string[]).includes("building"),
    );
    expect(buildingChunks.length).toBeGreaterThan(0);
    expect(stats.unplacedFeatures).toBe(0);
    expect(stats.uniqueDetailFeatures).toBe(collected.lines.length + collected.polygons.length + collected.places.length);

    // Manifest lists the basemap files only, in file order, with matching sizes.
    expect(manifest.files.map((f) => f.path)).toEqual([...files.keys()].filter((n) => n !== MANIFEST_FILE_NAME));
    for (const entry of manifest.files) expect(entry.bytes).toBe(files.get(entry.path)!.length);
    expect(manifest.totals.uniqueByClass?.["building"]).toBe(1);
  });
});

describe("atomicWrite", () => {
  it("replaces files atomically, leaves no temp files and writes the last file last", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "atomic-write-"));
    try {
      const target = path.join(dir, "a.json");
      await writeFileAtomic(target, new TextEncoder().encode("one"));
      await writeFileAtomic(target, "two");
      expect(await readFile(target, "utf8")).toBe("two");

      const files = new Map<string, Uint8Array>([
        ["manifest.json", new TextEncoder().encode("m")],
        ["sub/b.json", new TextEncoder().encode("b")],
      ]);
      const written = await writeFilesAtomic(dir, files, "manifest.json");
      expect(written.map((p) => path.basename(p))).toEqual(["b.json", "manifest.json"]);
      expect(await readFile(path.join(dir, "sub", "b.json"), "utf8")).toBe("b");
      expect((await readdir(dir)).filter((n) => n.includes(".tmp-"))).toEqual([]);
      await expect(writeFilesAtomic(dir, new Map([["../x", new Uint8Array(1)]]))).rejects.toThrow(/unsafe/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
