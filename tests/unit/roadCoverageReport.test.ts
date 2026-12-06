import { describe, expect, it } from "vitest";
import { createChunkGrid } from "../../src/geometry/chunkGrid";
import { buildRoadGeometry } from "../../scripts/osm/roadGeometryEncoder";
import { buildCoverageReport, formatCoverageFailure } from "../../scripts/osm/roadCoverageReport";
import { joinRoads, type RoadJoinResult, type RoadJoinRoad } from "../../scripts/osm/roadJoin";
import type { RoadGraphData, RoadGraphEdge } from "../../scripts/osm/roadGraphSource";

const INTERSECTIONS = [
  { id: 1, lat: 35.1, lon: -82.1 },
  { id: 2, lat: 35.2, lon: -82.2 },
  { id: 3, lat: 35.3, lon: -82.3 },
];

const TWO: [number, number][] = [
  [35.1, -82.1],
  [35.2, -82.2],
];
const THREE: [number, number][] = [
  [35.2, -82.2],
  [35.25, -82.28],
  [35.3, -82.3],
];

function edge(source: number, target: number, coords: [number, number][], extra: Partial<RoadGraphEdge> = {}): RoadGraphEdge {
  return { source, target, name: "Main St", highway: "residential", coords, ...extra };
}
const graph = (edges: RoadGraphEdge[]): RoadGraphData => ({ nodes: [], edges });
const road = (ordinal: number, fromId: number, toId: number, length_m = 100): RoadJoinRoad => ({ ordinal, fromId, toId, length_m });

describe("buildCoverageReport", () => {
  it("passes with full coverage and computes totals the encoder accepts", () => {
    const roads = [road(0, 1, 2), road(1, 2, 3), road(2, 3, 2)];
    const joined = joinRoads(
      roads,
      INTERSECTIONS,
      graph([
        edge(1, 2, TWO, { name: "A" }),
        edge(2, 3, THREE, { name: " ", highway: "primary" }),
        edge(3, 2, [...THREE].reverse(), { name: null, highway: null }),
      ]),
    );
    const report = buildCoverageReport(joined, roads);
    expect(report.passed).toBe(true);
    expect(report.failures).toEqual([]);
    expect(formatCoverageFailure(report)).toBe("");
    expect(report.totals).toMatchObject({
      totalRoads: 3,
      entryCount: 3,
      coveragePercent: 100,
      namedRoads: 1,
      unnamedRoads: 2,
      twoPointRoads: 1,
      byHighwayClass: { primary: 1, residential: 1 },
    });
    const build = buildRoadGeometry(joined.entries, {
      graphSourceSha256: "a".repeat(64),
      graphRecordsSha256: "b".repeat(64),
      roadGraph: { bytes: 1, sha256: "c".repeat(64) },
      totals: report.totals,
      grid: createChunkGrid({ minLat: 35, maxLat: 36, minLon: -83, maxLon: -82 }),
    });
    expect(build.manifest.totals).toEqual(report.totals);
  });

  it("fails and lists each failure kind with counts and capped offenders", () => {
    const roads = [road(0, 1, 2), ...Array.from({ length: 25 }, (_, i) => road(i + 1, 1, 3))];
    const joined = joinRoads(roads, INTERSECTIONS, graph([edge(1, 2, TWO), edge(2, 3, THREE)]));
    const report = buildCoverageReport(joined, roads);
    expect(report.passed).toBe(false);
    expect(report.totals.coveragePercent).toBeCloseTo((1 / 26) * 100);
    const byKind = Object.fromEntries(report.failures.map((f) => [f.kind, f]));
    expect(byKind["duplicate-road-key"]?.count).toBe(25);
    expect(byKind["duplicate-road-key"]?.offenders).toHaveLength(20);
    expect(byKind["edge-without-road"]?.count).toBe(1);
    const text = formatCoverageFailure(report);
    expect(text).toContain("1 of 26 ROADs joined");
    expect(text).toContain("duplicate ROAD (fromId, toId) keys: 25");
    expect(text).toContain("(20 listed of 25)");
    expect(text).toContain("unused edges (no ROAD): 1");
    expect(text).toContain("2>3");
  });

  it("reports a coverage gap when the join is clean but an ordinal has no entry", () => {
    const roads = [road(0, 1, 2), road(1, 2, 3)];
    const joined = joinRoads(roads, INTERSECTIONS, graph([edge(1, 2, TWO), edge(2, 3, THREE)]));
    const short: RoadJoinResult = { ...joined, entries: joined.entries.slice(0, 1) };
    const report = buildCoverageReport(short, roads);
    expect(report.passed).toBe(false);
    expect(report.failures.map((f) => [f.kind, f.count])).toEqual([["coverage-gap", 1]]);
    expect(report.failures[0]?.offenders[0]?.ref).toBe("ordinal=1");
  });
});
