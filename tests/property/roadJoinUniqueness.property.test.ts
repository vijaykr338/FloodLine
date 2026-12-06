/**
 * Property 6 (detailed-osm-map-and-road-geometry): Join uniqueness and failure detection.
 *
 * For every generated ROAD set and edge set, the importer writes exactly one
 * entry per ROAD when every ROAD key has exactly one edge and every edge has
 * one ROAD, and fails (`ok: false`, nothing to promote) when a ROAD has no
 * edge, an edge key or ROAD key repeats, an edge has no ROAD, or the node
 * sets differ.
 *
 * **Validates: Requirements 6.2, 6.3, 7.2, 7.3**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  parseRoadGraph,
  type RoadGraphEdge,
  type RoadGraphLatLon,
} from "../../scripts/osm/roadGraphSource";
import {
  joinRoads,
  type RoadJoinEntry,
  type RoadJoinIntersection,
  type RoadJoinResult,
  type RoadJoinRoad,
} from "../../scripts/osm/roadJoin";
import { propertyConfig } from "./propertyTestHelpers";

const CONFIG = "detailed-osm-map-and-road-geometry Property 6";
const SCALE = 100_000;

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

type ScaledVertex = readonly [number, number];

/** Scaled integer vertex near North Carolina. */
const vertexArbitrary: fc.Arbitrary<ScaledVertex> = fc.tuple(
  fc.integer({ min: 3_300_000, max: 3_700_000 }),
  fc.integer({ min: -8_500_000, max: -7_500_000 }),
);

const toLatLon = ([lat, lon]: ScaledVertex): RoadGraphLatLon => [lat / SCALE, lon / SCALE];

interface PairSpec {
  /** True when the edge stores its coordinates from the target to the source. */
  readonly flip: boolean;
  readonly interior: readonly ScaledVertex[];
  readonly name: string | null;
  readonly highway: string | null;
  readonly roadSortKey: number;
  readonly edgeSortKey: number;
}

const pairSpecArbitrary: fc.Arbitrary<PairSpec> = fc.record({
  flip: fc.boolean(),
  interior: fc.array(vertexArbitrary, { minLength: 0, maxLength: 3 }),
  name: fc.constantFrom<string | null>(null, "Main St", "  Oak Ave  ", "   ", ""),
  highway: fc.constantFrom<string | null>(null, "", "residential", "primary"),
  roadSortKey: fc.integer(),
  edgeSortKey: fc.integer(),
});

interface JoinedPair {
  readonly road: RoadJoinRoad;
  readonly edge: RoadGraphEdge;
  /** Points from the `fromId` Intersection to the `toId` Intersection. */
  readonly forward: readonly RoadGraphLatLon[];
  readonly name: string | null;
  readonly highway: string | null;
  readonly spec: PairSpec;
}

interface JoinCase {
  readonly intersections: readonly RoadJoinIntersection[];
  /** Pairs in ordinal order. */
  readonly pairs: readonly JoinedPair[];
  /** ROADs, in generated (shuffled) array order. */
  readonly roads: readonly RoadJoinRoad[];
  /** Edges, in generated (shuffled) array order. */
  readonly edges: readonly RoadGraphEdge[];
  /** A directed key (fromId, toId) that no ROAD and no edge uses. */
  readonly spare: readonly [number, number];
}

function orientedEdge(pair: JoinedPair): RoadGraphEdge {
  return pair.edge;
}

function makeEdge(source: number, target: number, forward: readonly RoadGraphLatLon[], spec: PairSpec): RoadGraphEdge {
  return {
    source,
    target,
    name: spec.name,
    highway: spec.highway,
    coords: spec.flip ? [...forward].reverse() : [...forward],
  };
}

function sortedBy<T>(items: readonly T[], key: (item: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => key(a.item) - key(b.item) || a.index - b.index)
    .map(({ item }) => item);
}

const joinCaseArbitrary: fc.Arbitrary<JoinCase> = fc.integer({ min: 3, max: 6 }).chain((n) => {
  const allPairs: (readonly [number, number])[] = [];
  for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) if (a !== b) allPairs.push([a, b]);
  const total = allPairs.length;
  return fc
    .record({
      ids: fc.uniqueArray(fc.integer({ min: 1, max: 1_000_000 }), { minLength: n, maxLength: n }),
      coords: fc.uniqueArray(vertexArbitrary, {
        minLength: n,
        maxLength: n,
        selector: (v) => `${v[0]},${v[1]}`,
      }),
      // At least one directed key is left unused, so there is always a spare.
      chosen: fc.shuffledSubarray(allPairs, { minLength: 2, maxLength: total - 1 }),
      specs: fc.array(pairSpecArbitrary, { minLength: total, maxLength: total }),
    })
    .map(({ ids, coords, chosen, specs }): JoinCase => {
      const intersections: RoadJoinIntersection[] = ids.map((id, i) => {
        const [lat, lon] = toLatLon(coords[i] as ScaledVertex);
        return { id, lat, lon };
      });
      const pairs: JoinedPair[] = chosen.map(([a, b], i) => {
        const from = intersections[a] as RoadJoinIntersection;
        const to = intersections[b] as RoadJoinIntersection;
        const spec = specs[i] as PairSpec;
        const forward: RoadGraphLatLon[] = [
          [from.lat, from.lon],
          ...spec.interior.map(toLatLon),
          [to.lat, to.lon],
        ];
        const trimmed = spec.name === null ? "" : spec.name.trim();
        return {
          road: { ordinal: i * 2 + 1, fromId: from.id, toId: to.id, length_m: 10 + i },
          edge: makeEdge(from.id, to.id, forward, spec),
          forward,
          name: trimmed === "" ? null : trimmed,
          highway: spec.highway === null || spec.highway === "" ? null : spec.highway,
          spec,
        };
      });
      const used = new Set(chosen.map(([a, b]) => `${a}>${b}`));
      const spareIndex = allPairs.find(([a, b]) => !used.has(`${a}>${b}`)) as readonly [number, number];
      return {
        intersections,
        pairs,
        roads: sortedBy(pairs, (p) => p.spec.roadSortKey).map((p) => p.road),
        edges: sortedBy(pairs, (p) => p.spec.edgeSortKey).map(orientedEdge),
        spare: [
          (intersections[spareIndex[0]] as RoadJoinIntersection).id,
          (intersections[spareIndex[1]] as RoadJoinIntersection).id,
        ],
      };
    });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function graphOf(edges: readonly RoadGraphEdge[]) {
  return { nodes: [], edges };
}

function failureCounts(result: RoadJoinResult): Record<string, number> {
  return Object.fromEntries(result.failures.map((f) => [f.kind, f.count]));
}

/** The entries a successful join of `pairs` must produce, ascending by ordinal. */
function expectedEntries(pairs: readonly JoinedPair[], excluded: ReadonlySet<number> = new Set()): RoadJoinEntry[] {
  return pairs
    .filter((p) => !excluded.has(p.road.ordinal))
    .map((p) => ({
      ordinal: p.road.ordinal,
      fromId: p.road.fromId,
      toId: p.road.toId,
      points: p.forward,
      name: p.name,
      highway: p.highway,
    }))
    .sort((a, b) => a.ordinal - b.ordinal);
}

function pick(pairs: readonly JoinedPair[], index: number): JoinedPair {
  return pairs[index % pairs.length] as JoinedPair;
}

function offenderRefs(result: RoadJoinResult, kind: string): string[] {
  return (result.failures.find((f) => f.kind === kind)?.offenders ?? []).map((o) => o.ref);
}

const keyOf = (from: number, to: number): string => `${from}>${to}`;

// ---------------------------------------------------------------------------
// Property 6
// ---------------------------------------------------------------------------

describe("Property 6: Join uniqueness and failure detection", () => {
  // Feature: detailed-osm-map-and-road-geometry, Property 6: Join uniqueness and failure detection
  it("a full join writes exactly one entry per ROAD, with no failure", () => {
    fc.assert(
      fc.property(joinCaseArbitrary, (c) => {
        const result = joinRoads(c.roads, c.intersections, graphOf(c.edges));
        expect(result.failures).toEqual([]);
        expect(result.ok).toBe(true);
        expect(result.roadCount).toBe(c.roads.length);
        expect(result.edgeCount).toBe(c.edges.length);
        expect(result.entries).toHaveLength(c.roads.length);
        const ordinals = result.entries.map((e) => e.ordinal);
        expect(new Set(ordinals).size).toBe(c.roads.length);
        expect(result.entries).toEqual(expectedEntries(c.pairs));
      }),
      propertyConfig(CONFIG),
    );
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 6: Join uniqueness and failure detection
  it("a full join through parseRoadGraph accepts the matching node set and joins every ROAD once", () => {
    fc.assert(
      fc.property(joinCaseArbitrary, (c) => {
        const parsed = parseRoadGraph({ nodes: c.intersections, edges: c.edges, pois: [], hwms: [] }, c.intersections);
        expect(parsed.diagnostics).toEqual([]);
        expect(parsed.ok).toBe(true);
        const result = joinRoads(c.roads, c.intersections, parsed.graph);
        expect(result.ok).toBe(true);
        expect(result.entries).toEqual(expectedEntries(c.pairs));
      }),
      propertyConfig(CONFIG),
    );
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 6: Join uniqueness and failure detection
  it("a ROAD without an edge fails as road-without-edge and gets no entry", () => {
    fc.assert(
      fc.property(joinCaseArbitrary, fc.nat(), (c, k) => {
        const victim = pick(c.pairs, k);
        const edges = c.edges.filter((e) => e !== victim.edge);
        const result = joinRoads(c.roads, c.intersections, graphOf(edges));
        expect(result.ok).toBe(false);
        expect(failureCounts(result)).toEqual({ "road-without-edge": 1 });
        expect(offenderRefs(result, "road-without-edge")).toEqual([
          `ordinal=${victim.road.ordinal} ${keyOf(victim.road.fromId, victim.road.toId)}`,
        ]);
        expect(result.entries).toEqual(expectedEntries(c.pairs, new Set([victim.road.ordinal])));
      }),
      propertyConfig(CONFIG),
    );
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 6: Join uniqueness and failure detection
  it("a repeated edge key fails as duplicate-edge-key and the ROAD with that key gets no entry", () => {
    fc.assert(
      fc.property(joinCaseArbitrary, fc.nat(), fc.boolean(), (c, k, flipCopy) => {
        const victim = pick(c.pairs, k);
        const copy = makeEdge(victim.road.fromId, victim.road.toId, victim.forward, { ...victim.spec, flip: flipCopy });
        const result = joinRoads(c.roads, c.intersections, graphOf([...c.edges, copy]));
        expect(result.ok).toBe(false);
        expect(failureCounts(result)).toEqual({ "duplicate-edge-key": 2 });
        expect(offenderRefs(result, "duplicate-edge-key")).toEqual([keyOf(victim.road.fromId, victim.road.toId)]);
        expect(result.entries).toEqual(expectedEntries(c.pairs, new Set([victim.road.ordinal])));
      }),
      propertyConfig(CONFIG),
    );
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 6: Join uniqueness and failure detection
  it("a repeated ROAD key fails as duplicate-road-key and neither ROAD with that key gets an entry", () => {
    fc.assert(
      fc.property(joinCaseArbitrary, fc.nat(), (c, k) => {
        const victim = pick(c.pairs, k);
        const twin: RoadJoinRoad = { ...victim.road, ordinal: 1_000_000 + k };
        const result = joinRoads([...c.roads, twin], c.intersections, graphOf(c.edges));
        expect(result.ok).toBe(false);
        expect(failureCounts(result)).toEqual({ "duplicate-road-key": 2 });
        const key = keyOf(victim.road.fromId, victim.road.toId);
        expect(offenderRefs(result, "duplicate-road-key")).toEqual([
          `ordinal=${victim.road.ordinal} ${key}`,
          `ordinal=${twin.ordinal} ${key}`,
        ]);
        expect(result.entries).toEqual(expectedEntries(c.pairs, new Set([victim.road.ordinal])));
      }),
      propertyConfig(CONFIG),
    );
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 6: Join uniqueness and failure detection
  it("an edge without a ROAD fails as edge-without-road and never changes the other entries", () => {
    fc.assert(
      fc.property(joinCaseArbitrary, fc.boolean(), (c, flip) => {
        const [source, target] = c.spare;
        const from = c.intersections.find((i) => i.id === source) as RoadJoinIntersection;
        const to = c.intersections.find((i) => i.id === target) as RoadJoinIntersection;
        const unused = makeEdge(
          source,
          target,
          [
            [from.lat, from.lon],
            [to.lat, to.lon],
          ],
          { flip, interior: [], name: null, highway: null, roadSortKey: 0, edgeSortKey: 0 },
        );
        const result = joinRoads(c.roads, c.intersections, graphOf([...c.edges, unused]));
        expect(result.ok).toBe(false);
        expect(failureCounts(result)).toEqual({ "edge-without-road": 1 });
        expect(offenderRefs(result, "edge-without-road")).toEqual([keyOf(source, target)]);
        expect(result.entries).toEqual(expectedEntries(c.pairs));
      }),
      propertyConfig(CONFIG),
    );
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 6: Join uniqueness and failure detection
  it("a ROAD endpoint missing from the Intersection set fails as node-mismatch and gets no entry", () => {
    fc.assert(
      fc.property(joinCaseArbitrary, fc.nat(), fc.boolean(), (c, k, dropFrom) => {
        const victim = pick(c.pairs, k);
        const droppedId = dropFrom ? victim.road.fromId : victim.road.toId;
        const intersections = c.intersections.filter((i) => i.id !== droppedId);
        const touching = c.pairs.filter((p) => p.road.fromId === droppedId || p.road.toId === droppedId);
        const result = joinRoads(c.roads, intersections, graphOf(c.edges));
        expect(result.ok).toBe(false);
        expect(failureCounts(result)).toEqual({ "node-mismatch": touching.length });
        expect(result.entries).toEqual(expectedEntries(c.pairs, new Set(touching.map((p) => p.road.ordinal))));
      }),
      propertyConfig(CONFIG),
    );
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 6: Join uniqueness and failure detection
  it("a ROAD and edge that use an unknown node id fail as node-mismatch only", () => {
    fc.assert(
      fc.property(joinCaseArbitrary, fc.nat(), fc.boolean(), (c, k, replaceFrom) => {
        const victim = pick(c.pairs, k);
        const unknownId = 2_000_000;
        const road: RoadJoinRoad = replaceFrom
          ? { ...victim.road, fromId: unknownId }
          : { ...victim.road, toId: unknownId };
        const edge: RoadGraphEdge = replaceFrom
          ? { ...victim.edge, source: unknownId }
          : { ...victim.edge, target: unknownId };
        const roads = c.roads.map((r) => (r === victim.road ? road : r));
        const edges = c.edges.map((e) => (e === victim.edge ? edge : e));
        const result = joinRoads(roads, c.intersections, graphOf(edges));
        expect(result.ok).toBe(false);
        expect(failureCounts(result)).toEqual({ "node-mismatch": 1 });
        expect(result.entries).toEqual(expectedEntries(c.pairs, new Set([victim.road.ordinal])));
      }),
      propertyConfig(CONFIG),
    );
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 6: Join uniqueness and failure detection
  it("parseRoadGraph rejects a node set that differs from the Intersection set", () => {
    fc.assert(
      fc.property(joinCaseArbitrary, fc.nat(), (c, k) => {
        const index = k % c.intersections.length;
        const target = c.intersections[index] as RoadJoinIntersection;

        const missing = parseRoadGraph(
          { nodes: c.intersections.filter((i) => i !== target), edges: [] },
          c.intersections,
        );
        expect(missing.ok).toBe(false);
        expect(missing.diagnostics.map((d) => [d.kind, d.count])).toEqual([["graph-intersection-missing", 1]]);
        expect(missing.diagnostics[0]?.offenders[0]?.ref).toContain(`id=${target.id}`);

        const extra = parseRoadGraph(
          { nodes: [...c.intersections, { id: 2_000_000 + index, lat: target.lat, lon: target.lon }], edges: [] },
          c.intersections,
        );
        expect(extra.ok).toBe(false);
        expect(extra.diagnostics.map((d) => [d.kind, d.count])).toEqual([["node-not-in-graph", 1]]);

        const moved = parseRoadGraph(
          { nodes: c.intersections.map((i) => (i === target ? { ...i, lat: i.lat + 0.0001 } : i)), edges: [] },
          c.intersections,
        );
        expect(moved.ok).toBe(false);
        expect(moved.diagnostics.map((d) => [d.kind, d.count])).toEqual([["node-coordinate-mismatch", 1]]);
        expect(moved.diagnostics[0]?.offenders[0]?.ref).toContain(`id=${target.id}`);
      }),
      propertyConfig(CONFIG),
    );
  });
});
