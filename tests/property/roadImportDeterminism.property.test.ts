/**
 * Property 7 (detailed-osm-map-and-road-geometry): Import determinism.
 *
 * For every generated graph, ROAD set and edge set, running the importer
 * (`joinRoads` then `buildRoadGeometryFiles`) twice, including with the `edges`
 * array, the ROAD array and the encoder entry array shuffled, produces
 * byte-identical chunk files and manifest (same file names in the same order)
 * and the same join result. The inputs are never changed: they are deep frozen
 * for the run and their SHA-256 hashes are the same before and after, and the
 * graph source and graph records hashes in the manifest are the ones passed in.
 *
 * **Validates: Requirements 6.9, 6.10, 6.11**
 */
// Feature: detailed-osm-map-and-road-geometry, Property 7
import { createHash } from "node:crypto";

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  buildRoadGeometryFiles,
  ROAD_GEOMETRY_MANIFEST_FILE_NAME,
  type BuildRoadGeometryOptions,
} from "../../scripts/osm/roadGeometryEncoder";
import type { RoadGraphData, RoadGraphEdge, RoadGraphLatLon } from "../../scripts/osm/roadGraphSource";
import {
  joinRoads,
  type RoadJoinEntry,
  type RoadJoinIntersection,
  type RoadJoinResult,
  type RoadJoinRoad,
} from "../../scripts/osm/roadJoin";
import { propertyConfig } from "./propertyTestHelpers";

const SCALE = 100_000;

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

type ScaledVertex = readonly [number, number];

/** Scaled integer vertex inside the production chunk grid, spanning several 0.05 degree cells. */
const vertexArbitrary: fc.Arbitrary<ScaledVertex> = fc.tuple(
  fc.integer({ min: 3_539_000, max: 3_577_000 }),
  fc.integer({ min: -8_270_000, max: -8_222_000 }),
);

const toLatLon = ([lat, lon]: ScaledVertex): RoadGraphLatLon => [lat / SCALE, lon / SCALE];

/** Strings that exercise UTF-16 code unit ordering, trimming and the absent markers. */
const NAMES: readonly (string | null)[] = [
  null,
  "",
  "   ",
  "Main St",
  "  Oak Ave  ",
  "apple Rd",
  "Zebra Ln",
  "\u00c1rbol Way",
  "\ud83d\ude00 Plaza",
  "\uff21 Street",
];
const HIGHWAYS: readonly (string | null)[] = [null, "", "residential", "primary", "service", "Tertiary", "\u00fcber"];

interface PairSpec {
  readonly flip: boolean;
  readonly interior: readonly ScaledVertex[];
  readonly name: string | null;
  readonly highway: string | null;
  readonly roadLength: number;
  readonly roadSortKey: number;
  readonly edgeSortKey: number;
  readonly entrySortKey: number;
}

const pairSpecArbitrary: fc.Arbitrary<PairSpec> = fc.record({
  flip: fc.boolean(),
  interior: fc.array(vertexArbitrary, { minLength: 0, maxLength: 4 }),
  name: fc.constantFrom(...NAMES),
  highway: fc.constantFrom(...HIGHWAYS),
  roadLength: fc.double({ min: 0, max: 20_000, noNaN: true }),
  roadSortKey: fc.integer(),
  edgeSortKey: fc.integer(),
  entrySortKey: fc.integer(),
});

interface ImportCase {
  readonly intersections: readonly RoadJoinIntersection[];
  readonly roads: readonly RoadJoinRoad[];
  readonly edges: readonly RoadGraphEdge[];
  readonly roadsShuffled: readonly RoadJoinRoad[];
  readonly edgesShuffled: readonly RoadGraphEdge[];
  /** Per entry sort key for shuffling the encoder input. */
  readonly entryKeys: ReadonlyMap<number, number>;
  readonly graphSourceSha256: string;
  readonly graphRecordsSha256: string;
  readonly roadGraph: { readonly bytes: number; readonly sha256: string };
}

function sortedBy<T>(items: readonly T[], key: (item: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => key(a.item) - key(b.item) || a.index - b.index)
    .map(({ item }) => item);
}

const hexArbitrary = fc
  .array(fc.integer({ min: 0, max: 15 }), { minLength: 64, maxLength: 64 })
  .map((digits) => digits.map((d) => d.toString(16)).join(""));

const importCaseArbitrary: fc.Arbitrary<ImportCase> = fc.integer({ min: 3, max: 7 }).chain((n) => {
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
      // At least one directed key stays unused, so an extra edge can always be added.
      chosen: fc.shuffledSubarray(allPairs, { minLength: 1, maxLength: total - 1 }),
      specs: fc.array(pairSpecArbitrary, { minLength: total, maxLength: total }),
      withUnusedEdge: fc.boolean(),
      graphSourceSha256: hexArbitrary,
      graphRecordsSha256: hexArbitrary,
      roadGraphSha256: hexArbitrary,
      roadGraphBytes: fc.integer({ min: 0, max: 100_000_000 }),
    })
    .map(
      ({
        ids,
        coords,
        chosen,
        specs,
        withUnusedEdge,
        graphSourceSha256,
        graphRecordsSha256,
        roadGraphSha256,
        roadGraphBytes,
      }): ImportCase => {
        const intersections: RoadJoinIntersection[] = ids.map((id, i) => {
          const [lat, lon] = toLatLon(coords[i] as ScaledVertex);
          return { id, lat, lon };
        });
        const pairs = chosen.map(([a, b], i) => {
          const from = intersections[a] as RoadJoinIntersection;
          const to = intersections[b] as RoadJoinIntersection;
          const spec = specs[i] as PairSpec;
          const forward: RoadGraphLatLon[] = [[from.lat, from.lon], ...spec.interior.map(toLatLon), [to.lat, to.lon]];
          const road: RoadJoinRoad = { ordinal: i * 2 + 1, fromId: from.id, toId: to.id, length_m: spec.roadLength };
          const edge: RoadGraphEdge = {
            source: from.id,
            target: to.id,
            name: spec.name,
            highway: spec.highway,
            coords: spec.flip ? [...forward].reverse() : forward,
          };
          return { road, edge, spec };
        });

        const edgeList: { edge: RoadGraphEdge; key: number }[] = pairs.map((p) => ({ edge: p.edge, key: p.spec.edgeSortKey }));
        if (withUnusedEdge) {
          const used = new Set(chosen.map(([a, b]) => `${a}>${b}`));
          const spare = allPairs.find(([a, b]) => !used.has(`${a}>${b}`)) as readonly [number, number];
          const from = intersections[spare[0]] as RoadJoinIntersection;
          const to = intersections[spare[1]] as RoadJoinIntersection;
          edgeList.push({
            edge: { source: from.id, target: to.id, name: "Unused", highway: "service", coords: [[from.lat, from.lon], [to.lat, to.lon]] },
            key: (specs[total - 1] as PairSpec).edgeSortKey,
          });
        }

        return {
          intersections,
          roads: pairs.map((p) => p.road),
          edges: edgeList.map((e) => e.edge),
          roadsShuffled: sortedBy(pairs, (p) => p.spec.roadSortKey).map((p) => p.road),
          edgesShuffled: sortedBy(edgeList, (e) => e.key).map((e) => e.edge),
          entryKeys: new Map(pairs.map((p) => [p.road.ordinal, p.spec.entrySortKey])),
          graphSourceSha256,
          graphRecordsSha256,
          roadGraph: { bytes: roadGraphBytes, sha256: roadGraphSha256 },
        };
      },
    );
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function sha256Of(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** File name and content as ordered pairs, so both names, order and bytes are compared. */
function fileListing(files: ReadonlyMap<string, Uint8Array>): [string, string][] {
  return [...files.entries()].map(([name, bytes]) => [name, Buffer.from(bytes).toString("hex")]);
}

interface Imported {
  readonly join: RoadJoinResult;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

function runImport(
  roads: readonly RoadJoinRoad[],
  intersections: readonly RoadJoinIntersection[],
  graph: RoadGraphData,
  options: BuildRoadGeometryOptions,
  entryOrder?: (entries: readonly RoadJoinEntry[]) => readonly RoadJoinEntry[],
): Imported {
  const join = joinRoads(roads, intersections, graph);
  const entries = entryOrder ? entryOrder(join.entries) : join.entries;
  const files = buildRoadGeometryFiles(entries, {
    ...options,
    totalRoads: roads.length,
    shapeDiagnostics: join.diagnostics,
  });
  return { join, files };
}

// ---------------------------------------------------------------------------
// Property 7
// ---------------------------------------------------------------------------

describe("Property 7: Import determinism", () => {
  it("produces byte-identical chunk and manifest files whatever the input order, and leaves inputs unchanged", () => {
    fc.assert(
      fc.property(importCaseArbitrary, (c) => {
        const options: BuildRoadGeometryOptions = {
          graphSourceSha256: c.graphSourceSha256,
          graphRecordsSha256: c.graphRecordsSha256,
          roadGraph: c.roadGraph,
        };
        const graph: RoadGraphData = { nodes: [], edges: c.edges };
        const graphShuffled: RoadGraphData = { nodes: [], edges: c.edgesShuffled };

        const inputs = [c.intersections, c.roads, c.roadsShuffled, graph, graphShuffled, options];
        const hashesBefore = inputs.map(sha256Of);
        // A mutation of any input now throws, in addition to the hash comparison below.
        for (const input of inputs) deepFreeze(input);

        const first = runImport(c.roads, c.intersections, graph, options);
        const second = runImport(c.roads, c.intersections, graph, options);
        const shuffled = runImport(c.roadsShuffled, c.intersections, graphShuffled, options);
        const shuffledEntries = runImport(c.roads, c.intersections, graph, options, (entries) =>
          sortedBy(entries, (entry) => c.entryKeys.get(entry.ordinal) ?? 0),
        );

        // Every generated ROAD has exactly one edge, so each gets an entry (an unused edge only adds a failure).
        expect(first.join.entries).toHaveLength(c.roads.length);

        const reference = fileListing(first.files);
        expect(reference.length).toBeGreaterThanOrEqual(2);
        // Chunks by key, the manifest last.
        expect(reference[reference.length - 1]?.[0]).toBe(ROAD_GEOMETRY_MANIFEST_FILE_NAME);

        // Same input twice, and shuffled edge, ROAD and entry arrays: byte-identical files.
        expect(fileListing(second.files)).toEqual(reference);
        expect(fileListing(shuffled.files)).toEqual(reference);
        expect(fileListing(shuffledEntries.files)).toEqual(reference);

        // The join result itself (entries, failures, diagnostics) is order independent.
        expect(second.join).toEqual(first.join);
        expect(shuffled.join).toEqual(first.join);

        // The manifest records the hashes that were passed in, unchanged.
        const manifestBytes = first.files.get(ROAD_GEOMETRY_MANIFEST_FILE_NAME) as Uint8Array;
        const manifest = JSON.parse(Buffer.from(manifestBytes).toString("utf8")) as {
          graphSourceSha256: string;
          graphRecordsSha256: string;
          roadGraph: { bytes: number; sha256: string };
        };
        expect(manifest.graphSourceSha256).toBe(c.graphSourceSha256);
        expect(manifest.graphRecordsSha256).toBe(c.graphRecordsSha256);
        expect(manifest.roadGraph).toEqual({ file: "road_graph.json", ...c.roadGraph });

        // Input hashes are the same after the runs.
        expect(inputs.map(sha256Of)).toEqual(hashesBefore);
      }),
      propertyConfig("detailed-osm-map-and-road-geometry Property 7", { numRuns: 150 }),
    );
  });
});
