/**
 * Exact ROAD to Road_Graph_Source edge join (Requirements 6.2, 6.4-6.7, 6.12, 7.3).
 *
 * `joinRoads(roads, intersections, graph)` is pure: it reads no files, mutates
 * none of its inputs, and never throws for bad data. For each ROAD, by
 * ascending `ordinal`, it looks up the edge keyed `source>target` equal to
 * `fromId>toId`. No distance, snapping, or other spatial criterion decides the
 * join. The only coordinate use is the endpoint check below.
 *
 * Endpoint check (integer equality at `COORDINATE_SCALE`, 100000):
 *  - first point is the `fromId` Intersection and last is `toId`: points kept;
 *  - first point is `toId` and last is `fromId`: points reversed;
 *  - otherwise the ROAD is an `orientation-mismatch` failure.
 *  When both orientations match (for example a loop), the forward one wins.
 *
 * Points are stored unchanged (the same `[lat, lon]` values as the source, no
 * simplification). Edge `length_m` and every other edge field are never read,
 * and `ROAD.length_m` is only read for the informational diagnostics.
 *
 * Failure kinds (counted in full, at most `MAX_OFFENDERS_PER_KIND` offenders
 * each, ordered by ordinal or by numeric key so a shuffled `edges` array gives
 * identical output):
 *  - `duplicate-road-key`: ROADs whose `fromId>toId` is shared. Count is the
 *    number of ROADs involved; none of them gets an entry.
 *  - `duplicate-edge-key`: edges whose `source>target` is shared. Count is the
 *    number of edges involved; ROADs with that key get no entry.
 *  - `road-without-edge`: ROAD whose key has no edge.
 *  - `edge-without-road`: edge whose key no ROAD has.
 *  - `orientation-mismatch`: edge endpoints match neither orientation.
 *  - `node-mismatch`: ROAD endpoint id is not an Intersection with finite
 *    coordinates.
 *
 * Shape-length diagnostics are information only and never fail the join.
 */
import { polylineLengthMeters } from "./geo.ts";
import {
  COORDINATE_SCALE,
  MAX_OFFENDERS_PER_KIND,
  type RoadGraphData,
  type RoadGraphEdge,
  type RoadGraphLatLon,
  type RoadGraphOffender,
} from "./roadGraphSource.ts";

/** The ROAD fields the join reads. */
export interface RoadJoinRoad {
  readonly ordinal: number;
  readonly fromId: number;
  readonly toId: number;
  /** Audited endpoint distance. Read only for the informational diagnostics. */
  readonly length_m: number;
}

/** The Intersection fields the join reads. */
export interface RoadJoinIntersection {
  readonly id: number;
  readonly lat: number;
  readonly lon: number;
}

/** One joined ROAD. Contains no edge `length_m` and no other edge field. */
export interface RoadJoinEntry {
  readonly ordinal: number;
  readonly fromId: number;
  readonly toId: number;
  /** `[lat, lon]` points from the `fromId` Intersection to the `toId` Intersection, unchanged. */
  readonly points: readonly RoadGraphLatLon[];
  /** Trimmed edge name; `null` is the absent marker (missing, not a string, or empty after trimming). */
  readonly name: string | null;
  /** Edge `highway` string; `null` when missing or empty. */
  readonly highway: string | null;
}

/** Failure kinds, in the fixed order they are reported. */
export const ROAD_JOIN_FAILURE_KINDS = [
  "duplicate-road-key",
  "duplicate-edge-key",
  "road-without-edge",
  "edge-without-road",
  "orientation-mismatch",
  "node-mismatch",
] as const;

export type RoadJoinFailureKind = (typeof ROAD_JOIN_FAILURE_KINDS)[number];

export interface RoadJoinFailure {
  readonly kind: RoadJoinFailureKind;
  /** Total occurrences, including those beyond the offender cap. */
  readonly count: number;
  /** First `MAX_OFFENDERS_PER_KIND` occurrences. */
  readonly offenders: readonly RoadGraphOffender[];
}

/** Informational shape-length figures (Requirement 6.12). Never a pass/fail check. */
export interface ShapeLengthDiagnostics {
  /** Entries whose geodesic shape length differs from `ROAD.length_m` by more than 1 m. */
  readonly shapeLengthDiffersCount: number;
  /** Largest `shapeLength / ROAD.length_m` over entries with `length_m > 0`; 0 when there are none. */
  readonly maxShapeToLengthRatio: number;
}

export interface RoadJoinResult {
  /** True when no failure was recorded. Callers must not promote assets when false. */
  readonly ok: boolean;
  /** One entry per successfully joined ROAD, in ascending ordinal order. */
  readonly entries: readonly RoadJoinEntry[];
  /** Only kinds with a non-zero count, in `ROAD_JOIN_FAILURE_KINDS` order. */
  readonly failures: readonly RoadJoinFailure[];
  readonly diagnostics: ShapeLengthDiagnostics;
  readonly roadCount: number;
  readonly edgeCount: number;
}

/** Shape-length differences above this many meters are counted (Requirement 6.12). */
export const SHAPE_LENGTH_TOLERANCE_M = 1;

type MutableFailure = { count: number; offenders: RoadGraphOffender[] };

class FailureCollector {
  private readonly byKind = new Map<RoadJoinFailureKind, MutableFailure>();

  /** Counts one occurrence; records it as an offender only when `listed` and under the cap. */
  add(kind: RoadJoinFailureKind, ref: string, detail: string, listed = true): void {
    let entry = this.byKind.get(kind);
    if (!entry) {
      entry = { count: 0, offenders: [] };
      this.byKind.set(kind, entry);
    }
    entry.count++;
    if (listed && entry.offenders.length < MAX_OFFENDERS_PER_KIND) entry.offenders.push({ ref, detail });
  }

  list(): RoadJoinFailure[] {
    const out: RoadJoinFailure[] = [];
    for (const kind of ROAD_JOIN_FAILURE_KINDS) {
      const entry = this.byKind.get(kind);
      if (entry) out.push({ kind, count: entry.count, offenders: entry.offenders });
    }
    return out;
  }
}

function keyOf(source: number, target: number): string {
  return `${source}>${target}`;
}

function scaled(value: number): number {
  return Math.round(value * COORDINATE_SCALE);
}

function samePoint(point: RoadGraphLatLon, lat: number, lon: number): boolean {
  return scaled(point[0]) === scaled(lat) && scaled(point[1]) === scaled(lon);
}

function compareNumbers(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Joins every ROAD to its edge by exact `(fromId, toId)` key. See the module
 * comment for the rules. `graph.nodes` is not read: node ids and coordinates
 * were already validated against `intersections` by `parseRoadGraph`.
 */
export function joinRoads(
  roads: readonly RoadJoinRoad[],
  intersections: readonly RoadJoinIntersection[],
  graph: RoadGraphData,
): RoadJoinResult {
  const failures = new FailureCollector();
  const coordinateById = new Map<number, RoadJoinIntersection>();
  for (const intersection of intersections) coordinateById.set(intersection.id, intersection);

  const orderedRoads = [...roads].sort((a, b) => compareNumbers(a.ordinal, b.ordinal));

  // ROAD key occurrence counts.
  const roadKeyCounts = new Map<string, number>();
  for (const road of orderedRoads) {
    const key = keyOf(road.fromId, road.toId);
    roadKeyCounts.set(key, (roadKeyCounts.get(key) ?? 0) + 1);
  }

  // Edge lookup and duplicate edge keys.
  const edgeByKey = new Map<string, RoadGraphEdge>();
  const edgeKeyCounts = new Map<string, number>();
  for (const edge of graph.edges) {
    const key = keyOf(edge.source, edge.target);
    const seen = edgeKeyCounts.get(key) ?? 0;
    edgeKeyCounts.set(key, seen + 1);
    if (seen === 0) edgeByKey.set(key, edge);
  }

  // Duplicate edge keys, reported by ascending (source, target).
  const duplicateEdgeKeys = [...edgeKeyCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([key, count]) => {
      const edge = edgeByKey.get(key) as RoadGraphEdge;
      return { key, count, source: edge.source, target: edge.target };
    })
    .sort((a, b) => compareNumbers(a.source, b.source) || compareNumbers(a.target, b.target));
  for (const duplicate of duplicateEdgeKeys) {
    // Every edge in the group counts; the key is listed once.
    for (let i = 0; i < duplicate.count; i++) {
      failures.add("duplicate-edge-key", duplicate.key, `${duplicate.count} edges share this key`, i === 0);
    }
  }

  const entries: RoadJoinEntry[] = [];
  let shapeLengthDiffersCount = 0;
  let maxShapeToLengthRatio = 0;

  for (const road of orderedRoads) {
    const key = keyOf(road.fromId, road.toId);
    const ref = `ordinal=${road.ordinal} ${key}`;

    const from = coordinateById.get(road.fromId);
    const to = coordinateById.get(road.toId);
    if (!from || !to || !Number.isFinite(from.lat) || !Number.isFinite(from.lon) || !Number.isFinite(to.lat) || !Number.isFinite(to.lon)) {
      const missing = !from ? `fromId ${road.fromId}` : `toId ${road.toId}`;
      failures.add("node-mismatch", ref, `${missing} is not an Intersection with finite coordinates`);
      continue;
    }

    const roadKeyCount = roadKeyCounts.get(key) ?? 0;
    if (roadKeyCount > 1) {
      failures.add("duplicate-road-key", ref, `${roadKeyCount} ROADs share this key`);
      continue;
    }

    if ((edgeKeyCounts.get(key) ?? 0) > 1) continue; // already reported as duplicate-edge-key

    const edge = edgeByKey.get(key);
    if (!edge) {
      failures.add("road-without-edge", ref, "no Road_Graph_Source edge has this source>target key");
      continue;
    }

    const first = edge.coords[0] as RoadGraphLatLon;
    const last = edge.coords[edge.coords.length - 1] as RoadGraphLatLon;
    let points: readonly RoadGraphLatLon[];
    if (samePoint(first, from.lat, from.lon) && samePoint(last, to.lat, to.lon)) {
      points = edge.coords;
    } else if (samePoint(first, to.lat, to.lon) && samePoint(last, from.lat, from.lon)) {
      points = [...edge.coords].reverse();
    } else {
      failures.add(
        "orientation-mismatch",
        ref,
        `edge ends ${first[0]},${first[1]} .. ${last[0]},${last[1]} match neither ${from.lat},${from.lon} .. ${to.lat},${to.lon} nor its reverse`,
      );
      continue;
    }

    const name = typeof edge.name === "string" ? edge.name.trim() : "";
    entries.push({
      ordinal: road.ordinal,
      fromId: road.fromId,
      toId: road.toId,
      points,
      name: name === "" ? null : name,
      highway: edge.highway === null || edge.highway === "" ? null : edge.highway,
    });

    const shapeM = polylineLengthMeters(points);
    if (Math.abs(shapeM - road.length_m) > SHAPE_LENGTH_TOLERANCE_M) shapeLengthDiffersCount++;
    if (road.length_m > 0) maxShapeToLengthRatio = Math.max(maxShapeToLengthRatio, shapeM / road.length_m);
  }

  // Edges no ROAD refers to, by ascending (source, target).
  const unusedEdges = graph.edges
    .filter((edge) => !roadKeyCounts.has(keyOf(edge.source, edge.target)))
    .sort((a, b) => compareNumbers(a.source, b.source) || compareNumbers(a.target, b.target));
  for (const edge of unusedEdges) {
    failures.add("edge-without-road", keyOf(edge.source, edge.target), "no ROAD has this fromId>toId key");
  }

  const list = failures.list();
  return {
    ok: list.length === 0,
    entries,
    failures: list,
    diagnostics: { shapeLengthDiffersCount, maxShapeToLengthRatio },
    roadCount: roads.length,
    edgeCount: graph.edges.length,
  };
}
