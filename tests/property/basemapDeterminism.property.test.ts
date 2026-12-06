/**
 * Property 2 (detailed-osm-map-and-road-geometry): Deterministic basemap
 * serialization.
 *
 * For any identical bounded OSM fixture, graph bounds and encoder settings,
 * two builder runs produce byte-identical overview, detail and manifest files,
 * and leave the source elements unchanged (the in-memory stand-in for the PBF
 * hash staying the same).
 *
 * Each case builds one fixture (nodes, highway / waterway / railway lines,
 * closed polygon ways, places and multipolygon relations whose outer rings are
 * split over two to four member ways with random way orientation, some with a
 * hole). The same fixture is then delivered in three element orders (two
 * different random shuffles and the first one again, so ways and relations
 * may precede their nodes and trigger replay passes), with the relation member
 * lists shuffled as well. Every delivery runs `collectFeatures` and
 * `buildBasemapFiles`, and the resulting files must match byte for byte.
 *
 * The way orientation inside a fixture is part of the fixture: it is the same
 * in every delivery. Reversing stored ways would be a different fixture.
 *
 * Feature: detailed-osm-map-and-road-geometry, Property 2
 *
 * **Validates: Requirements 4.1, 4.2, 4.3, 4.6**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { buildBasemapFiles } from "../../scripts/osm/basemapEncoder";
import {
  collectFeatures,
  memorySource,
  type CollectorElement,
  type CollectorRelationMember,
  type CollectorTags,
} from "../../scripts/osm/featureCollector";
import { propertyConfig } from "./propertyTestHelpers";

// ---------------------------------------------------------------------------
// Fixture space
// ---------------------------------------------------------------------------

/** Graph bounds; the collector expands them by its default 0.02 degree margin. */
const GRAPH_BOUNDS = { minLat: 10, maxLat: 10.2, minLon: 20, maxLon: 20.2 };
const BUILD_OPTIONS = {
  source: { bytes: 4096, sha256: "c".repeat(64) },
  graph: { sourceSha256: "a".repeat(64), recordsSha256: "b".repeat(64) },
};

/** Coordinates in 1e-5 degrees, spanning inside and outside the expanded bounds. */
const LAT_MIN = 995_000;
const LAT_MAX = 1_025_000;
const LON_MIN = 1_995_000;
const LON_MAX = 2_025_000;
const deg = (units: number): number => units / 100_000;

const NAMES = ["Main Street", "  Oak <Ave>  ", "", "Ünï Road", "Route\u00005", "A\u202Eb", "ref only"] as const;

const LINE_TAGS: readonly CollectorTags[] = [
  { highway: "motorway" },
  { highway: "trunk_link" },
  { highway: "primary" },
  { highway: "secondary" },
  { highway: "tertiary" },
  { highway: "unclassified" },
  { highway: "residential" },
  { highway: "service" },
  { highway: "footway" },
  { highway: "cycleway" },
  { highway: "steps" },
  { highway: "construction" },
  { railway: "rail" },
  { railway: "tram" },
  { waterway: "river" },
  { waterway: "stream" },
  { waterway: "canal" },
  { waterway: "drain" },
  { highway: "residential", waterway: "stream" },
];

const POLYGON_TAGS: readonly CollectorTags[] = [
  { natural: "water" },
  { waterway: "riverbank" },
  { landuse: "reservoir" },
  { building: "yes" },
  { building: "no" },
  { landuse: "forest" },
  { landuse: "residential" },
  { landuse: "commercial" },
  { landuse: "farmland" },
  { natural: "wood" },
  { leisure: "park" },
  { leisure: "golf_course" },
  { leisure: "nature_reserve" },
  { leisure: "marina" },
];

const RELATION_CLASS_TAGS: readonly CollectorTags[] = POLYGON_TAGS.filter((t) => t["building"] !== "no");

const PLACE_TYPES = ["city", "town", "village", "suburb", "neighbourhood", "hamlet"] as const;

const cellArb = fc.record({
  lat: fc.integer({ min: LAT_MIN, max: LAT_MAX }),
  lon: fc.integer({ min: LON_MIN, max: LON_MAX }),
  place: fc.option(
    fc.record({ type: fc.constantFrom(...PLACE_TYPES), name: fc.constantFrom(...NAMES) }),
    { nil: undefined, freq: 4 },
  ),
});

const lineArb = fc.record({
  tags: fc.constantFrom(...LINE_TAGS),
  name: fc.option(fc.constantFrom(...NAMES), { nil: undefined }),
  ref: fc.option(fc.constantFrom(...NAMES), { nil: undefined }),
  refs: fc.array(fc.nat({ max: 63 }), { minLength: 2, maxLength: 7 }),
});

const polygonWayArb = fc.record({
  tags: fc.constantFrom(...POLYGON_TAGS),
  refs: fc.uniqueArray(fc.nat({ max: 63 }), { minLength: 3, maxLength: 6 }),
  close: fc.boolean(),
});

const relationArb = fc.record({
  tags: fc.constantFrom(...RELATION_CLASS_TAGS),
  centerLat: fc.integer({ min: LAT_MIN + 10_000, max: LAT_MAX - 10_000 }),
  centerLon: fc.integer({ min: LON_MIN + 10_000, max: LON_MAX - 10_000 }),
  radius: fc.integer({ min: 500, max: 5_000 }),
  vertices: fc.integer({ min: 4, max: 8 }),
  jitter: fc.array(fc.double({ min: 0, max: 0.45, noNaN: true }), { minLength: 8, maxLength: 8 }),
  scale: fc.array(fc.double({ min: 0.5, max: 1, noNaN: true }), { minLength: 8, maxLength: 8 }),
  cuts: fc.uniqueArray(fc.nat({ max: 7 }), { minLength: 1, maxLength: 3 }),
  flips: fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
  hole: fc.boolean(),
  /** Drops the closing way sometimes, so the omission path is also serialized. */
  dropWay: fc.boolean(),
});

const fixtureArb = fc.record({
  cells: fc.array(cellArb, { minLength: 4, maxLength: 64 }),
  lines: fc.array(lineArb, { minLength: 0, maxLength: 10 }),
  polygons: fc.array(polygonWayArb, { minLength: 0, maxLength: 6 }),
  relations: fc.array(relationArb, { minLength: 1, maxLength: 4 }),
  seeds: fc.tuple(fc.integer(), fc.integer()),
  memberSeed: fc.integer(),
});

type FixtureShape = typeof fixtureArb extends fc.Arbitrary<infer T> ? T : never;

// ---------------------------------------------------------------------------
// Fixture construction
// ---------------------------------------------------------------------------

/** Small deterministic PRNG (mulberry32). */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const random = prng(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

interface BuiltFixture {
  /** Elements in the canonical (unshuffled) order, relation members already shuffled. */
  readonly elements: readonly CollectorElement[];
  readonly relationCount: number;
  readonly multiWayRings: number;
}

function buildFixture(spec: FixtureShape): BuiltFixture {
  const elements: CollectorElement[] = [];
  let nodeId = 1_000;
  let wayId = 50_000;
  let relationId = 900_000;
  const poolIds: number[] = [];

  for (const cell of spec.cells) {
    const id = nodeId++;
    poolIds.push(id);
    const tags: Record<string, string> | undefined =
      cell.place === undefined ? undefined : { place: cell.place.type, name: cell.place.name };
    elements.push({
      type: "node",
      id,
      lat: deg(cell.lat),
      lon: deg(cell.lon),
      ...(tags === undefined ? {} : { tags }),
    });
  }
  const pick = (index: number): number => poolIds[index % poolIds.length]!;

  for (const line of spec.lines) {
    const tags: Record<string, string> = { ...line.tags };
    if (line.name !== undefined) tags["name"] = line.name;
    if (line.ref !== undefined) tags["ref"] = line.ref;
    elements.push({ type: "way", id: wayId++, refs: line.refs.map(pick), tags });
  }

  for (const polygon of spec.polygons) {
    const refs = polygon.refs.map(pick);
    if (polygon.close) refs.push(refs[0]!);
    elements.push({ type: "way", id: wayId++, refs, tags: { ...polygon.tags } });
  }

  let multiWayRings = 0;
  const memberRandomSeed = spec.memberSeed;
  spec.relations.forEach((rel, relIndex) => {
    const k = rel.vertices;
    const ringNodes: number[] = [];
    for (let i = 0; i < k; i++) {
      const angle = ((i + rel.jitter[i]!) / k) * 2 * Math.PI;
      const radius = rel.radius * rel.scale[i]!;
      const id = nodeId++;
      ringNodes.push(id);
      elements.push({
        type: "node",
        id,
        lat: deg(Math.round(rel.centerLat + radius * Math.sin(angle))),
        lon: deg(Math.round(rel.centerLon + radius * Math.cos(angle))),
      });
    }
    const cuts = [...new Set(rel.cuts.map((c) => 1 + (c % (k - 1))))].sort((a, b) => a - b);
    const bounds = [0, ...cuts, k];
    const members: CollectorRelationMember[] = [];
    const closed = [...ringNodes, ringNodes[0]!];
    const pieces = bounds.slice(0, -1).map((start, i) => closed.slice(start, bounds[i + 1]! + 1));
    if (pieces.length > 1) multiWayRings++;
    pieces.forEach((piece, i) => {
      if (rel.dropWay && i === pieces.length - 1 && pieces.length > 1) return;
      const refs = rel.flips[i % rel.flips.length]! ? [...piece].reverse() : piece;
      const id = wayId++;
      elements.push({ type: "way", id, refs });
      members.push({ type: "way", ref: id, role: "outer" });
    });
    if (rel.hole) {
      const half = Math.max(1, Math.round(rel.radius * 0.1));
      const corners: Array<readonly [number, number]> = [
        [-half, -half],
        [-half, half],
        [half, half],
        [half, -half],
      ];
      const ids = corners.map(([dLat, dLon]) => {
        const id = nodeId++;
        elements.push({ type: "node", id, lat: deg(rel.centerLat + dLat), lon: deg(rel.centerLon + dLon) });
        return id;
      });
      const id = wayId++;
      elements.push({ type: "way", id, refs: [...ids, ids[0]!] });
      members.push({ type: "way", ref: id, role: "inner" });
    }
    elements.push({
      type: "relation",
      id: relationId++,
      members: shuffled(members, memberRandomSeed + relIndex),
      tags: { type: "multipolygon", ...rel.tags },
    });
  });

  return { elements, relationCount: spec.relations.length, multiWayRings };
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

interface RunOutput {
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly omitted: number;
}

async function run(elements: readonly CollectorElement[]): Promise<RunOutput> {
  const collected = await collectFeatures(memorySource(elements), { bounds: GRAPH_BOUNDS });
  return {
    files: buildBasemapFiles(collected, BUILD_OPTIONS),
    omitted: collected.multipolygons.relationsOmitted,
  };
}

function describeDifference(label: string, a: RunOutput, b: RunOutput): string | null {
  const namesA = [...a.files.keys()];
  const namesB = [...b.files.keys()];
  if (namesA.join("|") !== namesB.join("|")) {
    return `${label}: file lists differ: [${namesA.join(", ")}] vs [${namesB.join(", ")}]`;
  }
  for (const name of namesA) {
    const x = Buffer.from(a.files.get(name)!);
    const y = Buffer.from(b.files.get(name)!);
    if (!x.equals(y)) {
      let at = 0;
      while (at < x.length && at < y.length && x[at] === y[at]) at++;
      return `${label}: ${name} differs at byte ${at} (${x.length} vs ${y.length} bytes)`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Property
// ---------------------------------------------------------------------------

describe("Property 2: Deterministic basemap serialization", () => {
  // Feature: detailed-osm-map-and-road-geometry, Property 2
  it("produces byte-identical overview, detail and manifest files for the same fixture in any element order", async () => {
    let casesWithDetail = 0;
    let casesWithMultiWayRing = 0;
    let casesWithAssembledRelation = 0;

    await fc.assert(
      fc.asyncProperty(fixtureArb, async (spec) => {
        const fixture = buildFixture(spec);
        const before = JSON.stringify(fixture.elements);

        const orderA = shuffled(fixture.elements, spec.seeds[0]);
        const orderB = shuffled(fixture.elements, spec.seeds[1]);
        const first = await run(orderA);
        const again = await run(orderA);
        const other = await run(orderB);
        const canonical = await run(fixture.elements);

        expect(describeDifference("same order, second run", first, again)).toBeNull();
        expect(describeDifference("different shuffle", first, other)).toBeNull();
        expect(describeDifference("canonical order", first, canonical)).toBeNull();
        expect(first.omitted).toBe(other.omitted);

        // The elements, the in-memory stand-in for the source PBF, are untouched.
        expect(JSON.stringify(fixture.elements)).toBe(before);

        const names = [...first.files.keys()];
        expect(names).toContain("osm-overview.json");
        expect(names[names.length - 1]).toBe("osm-presentation.manifest.json");
        if (names.some((name) => name.startsWith("osm-detail/"))) casesWithDetail++;
        if (fixture.multiWayRings > 0) casesWithMultiWayRing++;
        if (first.omitted < fixture.relationCount) casesWithAssembledRelation++;
      }),
      propertyConfig("detailed-osm-map-and-road-geometry Property 2"),
    );

    // Guard against a vacuous generator: the runs must reach the encoder, with multi-way rings.
    expect(casesWithDetail).toBeGreaterThan(20);
    expect(casesWithMultiWayRing).toBeGreaterThan(50);
    expect(casesWithAssembledRelation).toBeGreaterThan(20);
  }, 300_000);
});
