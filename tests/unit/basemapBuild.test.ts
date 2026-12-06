import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runBasemapBuild, type BasemapSource } from "../../scripts/osm/basemapBuild";
import { MANIFEST_FILE_NAME } from "../../scripts/osm/basemapEncoder";
import { memorySource, type CollectorElement } from "../../scripts/osm/featureCollector";

const BOUNDS = { minLat: 35.4, maxLat: 35.41, minLon: -82.7, maxLon: -82.69 };
const GRAPH = { sourceSha256: "a".repeat(64), recordsSha256: "b".repeat(64) };

const ELEMENTS: CollectorElement[] = [
  { type: "node", id: 1, lat: 35.402, lon: -82.698 },
  { type: "node", id: 2, lat: 35.404, lon: -82.696 },
  { type: "node", id: 3, lat: 35.406, lon: -82.694 },
  { type: "node", id: 4, lat: 35.404, lon: -82.692, tags: { place: "town", name: "Fixtureville" } },
  { type: "way", id: 10, refs: [1, 2, 3], tags: { highway: "residential", name: "Main Street" } },
  { type: "way", id: 11, refs: [1, 2, 4, 3, 1], tags: { building: "yes" } },
];

function source(): BasemapSource {
  const inner = memorySource(ELEMENTS);
  return { ...inner, readPass: (o) => inner.readPass(o), path: "fixture.osm.pbf", bytes: 1234, sha256: async () => "c".repeat(64) };
}

describe("runBasemapBuild", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "basemap-build-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes basemap files with the manifest last, records provenance, and removes only stale detail chunks", async () => {
    await mkdir(path.join(dir, "osm-detail"), { recursive: true });
    await writeFile(path.join(dir, "osm-detail", "r099c099.json"), "stale");
    await writeFile(path.join(dir, "osm-detail", "notes.txt"), "keep");
    await writeFile(path.join(dir, "osm-basemap.json"), "v1");
    await writeFile(path.join(dir, "osm-road-geometry.manifest.json"), "road");
    const logs: string[] = [];

    const result = await runBasemapBuild({ source: source(), publicDir: dir, graph: GRAPH, bounds: BOUNDS, log: (m) => logs.push(m) });

    expect(path.basename(result.writtenFiles[result.writtenFiles.length - 1]!)).toBe(MANIFEST_FILE_NAME);
    const manifest = JSON.parse(await readFile(path.join(dir, MANIFEST_FILE_NAME), "utf8"));
    expect(manifest.schemaVersion).toBe(2);
    expect(manifest.source).toMatchObject({ bytes: 1234, sha256: "c".repeat(64) });
    expect(manifest.graph).toMatchObject(GRAPH);
    expect(manifest.totals.byClass.residential).toBeGreaterThan(0);
    expect(manifest.files.every((f: { kind: string }) => f.kind === "overview" || f.kind === "detail")).toBe(true);

    expect(result.removedStaleFiles.map((p) => path.basename(p))).toEqual(["r099c099.json"]);
    expect((await readdir(path.join(dir, "osm-detail"))).includes("notes.txt")).toBe(true);
    expect(await readFile(path.join(dir, "osm-basemap.json"), "utf8")).toBe("v1");
    expect(await readFile(path.join(dir, "osm-road-geometry.manifest.json"), "utf8")).toBe("road");
    expect(logs.join("\n")).toMatch(/passes: 1/);
    expect(logs.join("\n")).toMatch(/OSM observed node bounds/);
  });

  it("is byte-identical on a second run", async () => {
    await runBasemapBuild({ source: source(), publicDir: dir, graph: GRAPH, bounds: BOUNDS });
    const first = await readFile(path.join(dir, MANIFEST_FILE_NAME), "utf8");
    const second = await runBasemapBuild({ source: source(), publicDir: dir, graph: GRAPH, bounds: BOUNDS });
    expect(await readFile(path.join(dir, MANIFEST_FILE_NAME), "utf8")).toBe(first);
    expect(second.removedStaleFiles).toEqual([]);
  });

  it("opens no output when the graph manifest is unreadable", async () => {
    await expect(runBasemapBuild({ source: source(), publicDir: dir, bounds: BOUNDS })).rejects.toThrow(/graph manifest/);
    expect(await readdir(dir)).toEqual([]);
  });
});
