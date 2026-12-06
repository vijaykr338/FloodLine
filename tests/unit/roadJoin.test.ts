import { describe, expect, it } from "vitest";
import { haversineMeters, polylineLengthMeters } from "../../scripts/osm/geo";
import { joinRoads, type RoadJoinRoad } from "../../scripts/osm/roadJoin";
import type { RoadGraphData, RoadGraphEdge } from "../../scripts/osm/roadGraphSource";

const INTERSECTIONS = [
  { id: 1, lat: 35.1, lon: -82.1 },
  { id: 2, lat: 35.2, lon: -82.2 },
  { id: 3, lat: 35.3, lon: -82.3 },
];

function edge(source: number, target: number, coords: [number, number][], extra: Partial<RoadGraphEdge> = {}): RoadGraphEdge {
  return { source, target, name: "Main St", highway: "residential", coords, ...extra };
}

function graph(edges: RoadGraphEdge[]): RoadGraphData {
  return { nodes: [], edges };
}

const FORWARD: [number, number][] = [
  [35.1, -82.1],
  [35.15, -82.16],
  [35.2, -82.2],
];

const road = (ordinal: number, fromId: number, toId: number, length_m = 100): RoadJoinRoad => ({
  ordinal,
  fromId,
  toId,
  length_m,
});

describe("joinRoads", () => {
  it("keeps forward points, reverses opposite points, and records name and highway", () => {
    const result = joinRoads(
      [road(1, 2, 1), road(0, 1, 2)],
      INTERSECTIONS,
      graph([
        edge(1, 2, FORWARD, { name: "  Main St  " }),
        edge(2, 1, FORWARD, { name: "   ", highway: null }),
      ]),
    );
    expect(result.ok).toBe(true);
    expect(result.entries.map((e) => e.ordinal)).toEqual([0, 1]);
    expect(result.entries[0]?.points).toEqual(FORWARD);
    expect(result.entries[0]?.name).toBe("Main St");
    expect(result.entries[0]?.highway).toBe("residential");
    expect(result.entries[1]?.points).toEqual([...FORWARD].reverse());
    expect(result.entries[1]?.name).toBeNull();
    expect(result.entries[1]?.highway).toBeNull();
  });

  it("never copies edge length_m into entries", () => {
    const withLength = { ...edge(1, 2, FORWARD), length_m: 987654 } as RoadGraphEdge;
    const result = joinRoads([road(0, 1, 2)], INTERSECTIONS, graph([withLength]));
    expect(JSON.stringify(result.entries)).not.toContain("987654");
    expect(Object.keys(result.entries[0] ?? {}).sort()).toEqual(
      ["fromId", "highway", "name", "ordinal", "points", "toId"].sort(),
    );
  });

  it("reports each failure kind with full counts and no entry for the failed ROAD", () => {
    const result = joinRoads(
      [road(0, 1, 2), road(1, 2, 1), road(2, 1, 3), road(3, 3, 1), road(4, 3, 3), road(5, 1, 9)],
      INTERSECTIONS,
      graph([
        edge(1, 2, FORWARD),
        edge(2, 1, [
          [35.1, -82.1],
          [35.25, -82.25],
        ]), // matches neither orientation
        edge(1, 3, [
          [35.1, -82.1],
          [35.3, -82.3],
        ]),
        edge(2, 3, FORWARD), // unused edge
      ]),
    );
    const kinds = Object.fromEntries(result.failures.map((f) => [f.kind, f.count]));
    expect(kinds).toEqual({
      "road-without-edge": 2,
      "edge-without-road": 1,
      "orientation-mismatch": 1,
      "node-mismatch": 1,
    });
    expect(result.ok).toBe(false);
    expect(result.entries.map((e) => e.ordinal)).toEqual([0, 2]);
  });

  it("fails on duplicate edge keys and duplicate ROAD keys", () => {
    const result = joinRoads(
      [road(0, 1, 2), road(1, 1, 2), road(2, 2, 3), road(3, 3, 1)],
      INTERSECTIONS,
      graph([
        edge(1, 2, FORWARD),
        edge(2, 3, [
          [35.2, -82.2],
          [35.3, -82.3],
        ]),
        edge(2, 3, [
          [35.2, -82.2],
          [35.3, -82.3],
        ]),
        edge(3, 1, [
          [35.3, -82.3],
          [35.1, -82.1],
        ]),
      ]),
    );
    const kinds = Object.fromEntries(result.failures.map((f) => [f.kind, f.count]));
    expect(kinds).toEqual({ "duplicate-road-key": 2, "duplicate-edge-key": 2 });
    expect(result.failures.find((f) => f.kind === "duplicate-edge-key")?.offenders).toHaveLength(1);
    expect(result.entries.map((e) => e.ordinal)).toEqual([3]);
  });

  it("caps offenders at 20 per kind but keeps the full count", () => {
    const many = joinRoads(
      Array.from({ length: 30 }, (_, i) => road(i, 1, 100 + i)),
      [...INTERSECTIONS, ...Array.from({ length: 30 }, (_, i) => ({ id: 100 + i, lat: 35, lon: -82 }))],
      graph([]),
    );
    expect(many.failures[0]).toMatchObject({ kind: "road-without-edge", count: 30 });
    expect(many.failures[0]?.offenders).toHaveLength(20);
  });

  it("gives identical output when the edges array is shuffled", () => {
    const edges = [
      edge(1, 2, FORWARD),
      edge(2, 1, FORWARD),
      edge(5, 6, FORWARD),
      edge(4, 6, FORWARD),
    ];
    const roads = [road(0, 1, 2), road(1, 2, 1)];
    const a = joinRoads(roads, INTERSECTIONS, graph(edges));
    const b = joinRoads(roads, INTERSECTIONS, graph([...edges].reverse()));
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  it("computes shape-length diagnostics without failing and leaves ROAD.length_m alone", () => {
    const roads = [road(0, 1, 2, 1)];
    const before = JSON.stringify(roads);
    const result = joinRoads(roads, INTERSECTIONS, graph([edge(1, 2, FORWARD)]));
    expect(result.ok).toBe(true);
    expect(result.diagnostics.shapeLengthDiffersCount).toBe(1);
    expect(result.diagnostics.maxShapeToLengthRatio).toBeGreaterThan(1000);
    expect(JSON.stringify(roads)).toBe(before);
  });
});

describe("geo", () => {
  it("measures about 111.2 km per degree of latitude", () => {
    expect(haversineMeters(0, 0, 1, 0)).toBeCloseTo(111_195, -1);
    expect(haversineMeters(10, 20, 10, 20)).toBe(0);
  });

  it("sums polyline segments", () => {
    const a = haversineMeters(0, 0, 1, 0);
    expect(polylineLengthMeters([[0, 0], [1, 0], [2, 0]])).toBeCloseTo(2 * a, 3);
    expect(polylineLengthMeters([[0, 0]])).toBe(0);
  });
});
