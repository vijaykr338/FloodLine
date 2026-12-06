import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  MAX_OFFENDERS_PER_KIND,
  RoadGraphSourceError,
  parseRoadGraph,
  readRoadGraphFile,
  type GraphIntersectionRef,
} from "../../scripts/osm/roadGraphSource";

const INTERSECTIONS: GraphIntersectionRef[] = [
  { id: 1, lat: 35.1, lon: -82.1 },
  { id: 2, lat: 35.2, lon: -82.2 },
];

function validDocument(): Record<string, unknown> {
  return {
    nodes: [
      { id: 1, lat: 35.1, lon: -82.1 },
      { id: 2, lat: 35.2, lon: -82.2 },
    ],
    edges: [
      {
        source: 1,
        target: 2,
        name: "Main St",
        highway: "residential",
        length_m: 123,
        coords: [
          [35.1, -82.1],
          [35.15, -82.15],
          [35.2, -82.2],
        ],
      },
    ],
    pois: [{ id: "p" }],
    hwms: [{ id: "h" }],
  };
}

function kinds(result: ReturnType<typeof parseRoadGraph>): string[] {
  return result.diagnostics.map((d) => d.kind);
}

describe("parseRoadGraph", () => {
  it("returns only the compact nodes and edges for a valid document", () => {
    const result = parseRoadGraph(validDocument(), INTERSECTIONS);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.nodeCount).toBe(2);
    expect(result.edgeCount).toBe(1);
    expect(result.graph.nodes).toEqual(INTERSECTIONS);
    expect(result.graph.edges).toEqual([
      {
        source: 1,
        target: 2,
        name: "Main St",
        highway: "residential",
        coords: [
          [35.1, -82.1],
          [35.15, -82.15],
          [35.2, -82.2],
        ],
      },
    ]);
    expect(Object.keys(result.graph.edges[0] ?? {}).sort()).toEqual(["coords", "highway", "name", "source", "target"]);
  });

  it("keeps a missing or non-string name and highway as null", () => {
    const doc = validDocument();
    (doc.edges as Record<string, unknown>[])[0] = { source: 1, target: 2, name: 7, coords: [[35.1, -82.1], [35.2, -82.2]] };
    const edge = parseRoadGraph(doc, INTERSECTIONS).graph.edges[0];
    expect(edge?.name).toBeNull();
    expect(edge?.highway).toBeNull();
  });

  it("reports structural problems without throwing", () => {
    expect(kinds(parseRoadGraph(null, INTERSECTIONS))).toEqual(["root-invalid"]);
    expect(kinds(parseRoadGraph({ nodes: {}, edges: "x" }, INTERSECTIONS))).toEqual(["nodes-not-array", "edges-not-array"]);
  });

  it("flags invalid, duplicate, and mismatched nodes", () => {
    const doc = validDocument();
    doc.nodes = [
      { id: 1.5, lat: 35.1, lon: -82.1 },
      { id: 1, lat: 95, lon: -82.1 },
      { id: 2, lat: 35.2, lon: -82.2 },
      { id: 2, lat: 35.2, lon: -82.2 },
      { id: 3, lat: 35.3, lon: -82.3 },
    ];
    doc.edges = [];
    const result = parseRoadGraph(doc, INTERSECTIONS);
    expect(kinds(result)).toEqual(["node-invalid", "node-duplicate-id", "node-not-in-graph"]);
    expect(result.diagnostics[0]?.count).toBe(2);
  });

  it("flags node coordinates that differ from the graph and Intersections missing from the file", () => {
    const doc = validDocument();
    doc.nodes = [{ id: 1, lat: 35.10001, lon: -82.1 }];
    doc.edges = [];
    const result = parseRoadGraph(doc, INTERSECTIONS);
    expect(kinds(result)).toEqual(["node-coordinate-mismatch", "graph-intersection-missing"]);
    expect(result.diagnostics[1]?.offenders[0]?.ref).toBe("intersection id=2");
  });

  it("does not report an Intersection as missing when its node only has bad coordinates", () => {
    const doc = validDocument();
    doc.nodes = [
      { id: 1, lat: 35.1, lon: -82.1 },
      { id: 2, lat: "x", lon: -82.2 },
    ];
    doc.edges = [];
    expect(kinds(parseRoadGraph(doc, INTERSECTIONS))).toEqual(["node-invalid"]);
  });

  it("flags edges with bad endpoints and bad coords", () => {
    const doc = validDocument();
    doc.edges = [
      "oops",
      { source: "1", target: 2, coords: [[35.1, -82.1], [35.2, -82.2]] },
      { source: 1, target: 99, coords: [[35.1, -82.1], [35.2, -82.2]] },
      { source: 1, target: 2, coords: [[35.1, -82.1]] },
      { source: 1, target: 2, coords: [[35.1, -82.1], [35.2, 181]] },
      { source: 1, target: 2, coords: [[35.1, -82.1], [35.2, Number.NaN]] },
      { source: 1, target: 2, coords: [[35.1, -82.1], [35.2]] },
      { source: 1, target: 2 },
    ];
    const result = parseRoadGraph(doc, INTERSECTIONS);
    expect(kinds(result)).toEqual(["edge-invalid", "edge-endpoint-invalid", "edge-endpoint-missing", "edge-coords-invalid"]);
    expect(result.diagnostics[3]?.count).toBe(5);
    expect(result.graph.edges).toEqual([]);
  });

  it("caps offenders per kind at 20 while still counting every occurrence", () => {
    const doc = validDocument();
    doc.edges = Array.from({ length: 35 }, () => ({ source: 1, target: 2, coords: [] }));
    const diagnostic = parseRoadGraph(doc, INTERSECTIONS).diagnostics[0];
    expect(diagnostic?.kind).toBe("edge-coords-invalid");
    expect(diagnostic?.count).toBe(35);
    expect(diagnostic?.offenders).toHaveLength(MAX_OFFENDERS_PER_KIND);
    expect(diagnostic?.offenders[0]?.ref).toBe("edges[0] 1>2");
  });

  it("does not mutate its input", () => {
    const doc = validDocument();
    const before = JSON.stringify(doc);
    parseRoadGraph(doc, INTERSECTIONS);
    expect(JSON.stringify(doc)).toBe(before);
  });
});

describe("readRoadGraphFile", () => {
  const dir = mkdtempSync(join(tmpdir(), "road-graph-source-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("returns the byte size and SHA-256 of the file", async () => {
    const path = join(dir, "road_graph.json");
    const text = JSON.stringify(validDocument());
    writeFileSync(path, text);
    const result = await readRoadGraphFile(path, INTERSECTIONS);
    expect(result.ok).toBe(true);
    expect(result.bytes).toBe(Buffer.byteLength(text));
    expect(result.sha256).toBe(createHash("sha256").update(text).digest("hex"));
    expect(result.graph.edges).toHaveLength(1);
  });

  it("names the path when the file is missing", async () => {
    const path = join(dir, "does-not-exist.json");
    const error = await readRoadGraphFile(path, INTERSECTIONS).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RoadGraphSourceError);
    expect((error as RoadGraphSourceError).code).toBe("missing");
    expect((error as RoadGraphSourceError).message).toContain(path);
  });

  it("rejects a directory and invalid JSON, naming the path", async () => {
    const notFile = await readRoadGraphFile(dir, INTERSECTIONS).catch((e: unknown) => e);
    expect((notFile as RoadGraphSourceError).code).toBe("not-a-file");
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ nope");
    const invalid = await readRoadGraphFile(bad, INTERSECTIONS).catch((e: unknown) => e);
    expect((invalid as RoadGraphSourceError).code).toBe("invalid-json");
    expect((invalid as RoadGraphSourceError).message).toContain(bad);
  });
});
