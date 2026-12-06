/**
 * Property 4 (detailed-osm-map-and-road-geometry): Feature-class and bounds
 * filtering.
 *
 * For any generated OSM node, way or relation, the collector emits a feature
 * if and only if its supported tags and geometry intersect the expanded graph
 * bounds, and the emitted class equals the fixed classifier result.
 *
 * The oracle below is written from the collector's documented rules, not from
 * its code:
 *   - a node feature (place) needs a supported place type, a name that is not
 *     empty after sanitizing, and a position inside the bounds;
 *   - a line (highway, railway=rail, waterway river/stream/canal) is cut at
 *     the first node that is outside the bounds (or unknown); every run of at
 *     least two distinct consecutive points is one part;
 *   - a polygon (closed way, or a multipolygon relation with one outer way) is
 *     a candidate only if at least one vertex lies inside the bounds; it needs
 *     coordinates for all its nodes and a non-degenerate ring;
 *   - lines win over polygons; polygon classes follow the first-match table.
 *
 * Feature: detailed-osm-map-and-road-geometry, Property 4
 *
 * **Validates: Requirements 1.1, 1.5, 1.6, 1.7, 1.9**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { BASEMAP_FEATURE_CLASSES } from "../../src/basemap/basemapTypes";
import {
  classifyHighway,
  classifyPlace,
  classifyPolygonTags,
  classifyWayTags,
  collectFeatures,
  type CollectorElement,
  type CollectorTags,
} from "../../scripts/osm/featureCollector";
import { propertyConfig } from "./propertyTestHelpers";

// ---------------------------------------------------------------------------
// Bounds. Margin 0.5 is exact in binary, so the expanded rectangle is exactly
// [9.5, 11.5] x [19.5, 21.5]. Coordinates are integers in 0.001 degree units.
// ---------------------------------------------------------------------------

const GRAPH_BOUNDS = { minLat: 10, maxLat: 11, minLon: 20, maxLon: 21 };
const MARGIN = 0.5;
const OPTIONS = { bounds: GRAPH_BOUNDS, marginDegrees: MARGIN };

const LAT_LO = 9500;
const LAT_HI = 11500;
const LON_LO = 19500;
const LON_HI = 21500;
/** Collector point scale (100000 per degree) divided by the 1000 per degree unit of the generator. */
const UNIT_TO_SCALED = 100;

type Unit = readonly [latUnits: number, lonUnits: number];
const isInsideUnits = ([lat, lon]: Unit): boolean => lat >= LAT_LO && lat <= LAT_HI && lon >= LON_LO && lon <= LON_HI;
const toScaled = ([lat, lon]: Unit): readonly [number, number] => [lat * UNIT_TO_SCALED, lon * UNIT_TO_SCALED];

// ---------------------------------------------------------------------------
// Reference classifier (independent tables)
// ---------------------------------------------------------------------------

const HIGHWAY_BASES = new Set([
  "motorway",
  "trunk",
  "primary",
  "secondary",
  "tertiary",
  "unclassified",
  "residential",
  "living_street",
  "service",
  "track",
  "path",
  "footway",
  "cycleway",
  "steps",
  "pedestrian",
]);
const WATERWAY_LINES = new Set(["river", "stream", "canal"]);
const LANDUSE: Record<string, string> = {
  forest: "forest",
  wood: "wood",
  grass: "grass",
  meadow: "meadow",
  farmland: "farmland",
  residential: "landuse-residential",
  commercial: "commercial",
  industrial: "industrial",
};
const LEISURE: Record<string, string> = {
  golf_course: "golf",
  pitch: "pitch",
  nature_reserve: "nature-reserve",
  park: "grass",
  garden: "grass",
};
const PLACE_TYPES = new Set(["city", "town", "village", "suburb", "neighbourhood"]);

function own(tags: CollectorTags | undefined, key: string): string | undefined {
  return tags !== undefined && Object.prototype.hasOwnProperty.call(tags, key) ? tags[key] : undefined;
}

function refPolygonClass(tags: CollectorTags | undefined): string | null {
  if (own(tags, "natural") === "water" || own(tags, "waterway") === "riverbank" || own(tags, "landuse") === "reservoir") {
    return "water";
  }
  const building = own(tags, "building");
  if (building !== undefined && building !== "" && building !== "no") return "building";
  const landuse = own(tags, "landuse");
  if (landuse !== undefined && Object.prototype.hasOwnProperty.call(LANDUSE, landuse)) return LANDUSE[landuse]!;
  if (own(tags, "natural") === "wood") return "wood";
  const leisure = own(tags, "leisure");
  if (leisure !== undefined && Object.prototype.hasOwnProperty.call(LEISURE, leisure)) return LEISURE[leisure]!;
  return null;
}

type RefWay = { kind: "line"; cls: string } | { kind: "polygon"; cls: string } | null;

function refWayClass(tags: CollectorTags | undefined): RefWay {
  const highway = own(tags, "highway");
  if (highway !== undefined) {
    const base = highway.endsWith("_link") ? highway.slice(0, -5) : highway;
    if (HIGHWAY_BASES.has(base)) return { kind: "line", cls: base };
  }
  if (own(tags, "railway") === "rail") return { kind: "line", cls: "rail" };
  const waterway = own(tags, "waterway");
  if (waterway !== undefined && WATERWAY_LINES.has(waterway)) return { kind: "line", cls: waterway };
  const polygon = refPolygonClass(tags);
  return polygon === null ? null : { kind: "polygon", cls: polygon };
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const TAG_VALUES: Record<string, readonly string[]> = {
  highway: [
    ...HIGHWAY_BASES,
    "motorway_link",
    "primary_link",
    "path_link",
    "proposed",
    "construction",
    "Motorway",
    "link",
    "motorway_link_link",
    "constructor",
  ],
  railway: ["rail", "abandoned", "light_rail", "Rail"],
  waterway: ["river", "stream", "canal", "riverbank", "drain", "ditch", "Stream"],
  natural: ["water", "wood", "scrub", "Water"],
  landuse: ["reservoir", "forest", "wood", "grass", "meadow", "farmland", "residential", "commercial", "industrial", "retail", "quarry"],
  leisure: ["golf_course", "pitch", "nature_reserve", "park", "garden", "playground", "stadium"],
  building: ["yes", "house", "no", "residential"],
  name: ["Main St", "  ", "<>"],
  ref: ["NC 12", "I 40"],
  foo: ["bar"],
};
const TAG_KEYS = Object.keys(TAG_VALUES);

const valueFor = (key: string): fc.Arbitrary<string> => fc.constantFrom(...TAG_VALUES[key]!);

const singleTag: fc.Arbitrary<Record<string, string>> = fc
  .constantFrom(...TAG_KEYS)
  .chain((key) => valueFor(key).map((value) => ({ [key]: value })));

const fullTags: fc.Arbitrary<Record<string, string>> = fc.record(
  Object.fromEntries(TAG_KEYS.map((key) => [key, valueFor(key)])),
  { requiredKeys: [] },
) as fc.Arbitrary<Record<string, string>>;

const tagsArb: fc.Arbitrary<Record<string, string>> = fc.oneof(
  { weight: 4, arbitrary: singleTag },
  { weight: 2, arbitrary: fc.tuple(singleTag, singleTag).map(([a, b]) => ({ ...a, ...b })) },
  { weight: 2, arbitrary: fullTags },
  { weight: 1, arbitrary: fc.constant({}) },
);

const latArb = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: LAT_LO - 200, max: LAT_HI + 200 }) },
  { weight: 1, arbitrary: fc.constantFrom(LAT_LO - 1, LAT_LO, LAT_LO + 1, LAT_HI - 1, LAT_HI, LAT_HI + 1) },
);
const lonArb = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: LON_LO - 200, max: LON_HI + 200 }) },
  { weight: 1, arbitrary: fc.constantFrom(LON_LO - 1, LON_LO, LON_LO + 1, LON_HI - 1, LON_HI, LON_HI + 1) },
);

/** Sanitized-name outcome is known per value: `true` means a non-empty name remains. */
const NAME_CASES: readonly (readonly [string, boolean])[] = [
  ["Springfield", true],
  ["A\u0000b", true],
  ["", false],
  ["   ", false],
  ["<>", false],
  ["\u0000\u200B", false],
];
const PLACE_VALUES = ["city", "town", "village", "suburb", "neighbourhood", "hamlet", "City", "isolated_dwelling"];

interface NodeSpec {
  readonly pos: Unit;
  readonly place: string | undefined;
  readonly name: string | undefined;
}

const nodeArb: fc.Arbitrary<NodeSpec> = fc.record({
  pos: fc.tuple(latArb, lonArb) as fc.Arbitrary<Unit>,
  place: fc.option(fc.constantFrom(...PLACE_VALUES), { nil: undefined, freq: 3 }),
  name: fc.option(fc.constantFrom(...NAME_CASES.map(([value]) => value)), { nil: undefined, freq: 4 }),
});

const GHOST_BASE = 900_000;
const idOfIndex = (n: number) => (index: number): number => (index < n ? index + 1 : GHOST_BASE + (index - n + 1));

interface WaySpec {
  readonly tags: Record<string, string>;
  readonly refs: readonly number[];
}
interface RelationSpec {
  readonly tags: Record<string, string>;
  readonly type: string | undefined;
  readonly ring: readonly number[];
  readonly ghostMember: boolean;
}

const wayArb = (n: number): fc.Arbitrary<WaySpec> => {
  const toId = idOfIndex(n);
  const anyIndex = fc.integer({ min: 0, max: n + 1 });
  const open = fc.array(anyIndex, { maxLength: 8 }).map((indexes) => indexes.map(toId));
  const ring = fc
    .uniqueArray(anyIndex, { minLength: 3, maxLength: 5 })
    .map((indexes) => indexes.map(toId))
    .map((ids) => [...ids, ids[0]!]);
  return fc.record({ tags: tagsArb, refs: fc.oneof({ weight: 1, arbitrary: open }, { weight: 2, arbitrary: ring }) });
};

const relationArb = (n: number): fc.Arbitrary<RelationSpec> =>
  fc.record({
    tags: tagsArb,
    type: fc.constantFrom("multipolygon", "multipolygon", "multipolygon", "boundary", "route", undefined),
    ring: fc
      .uniqueArray(fc.integer({ min: 0, max: n - 1 }), { minLength: 3, maxLength: 3 })
      .map((indexes) => indexes.map(idOfIndex(n))),
    ghostMember: fc.boolean(),
  });

interface Fixture {
  readonly n: number;
  readonly nodes: readonly NodeSpec[];
  readonly ways: readonly WaySpec[];
  readonly relations: readonly RelationSpec[];
  readonly layout: "nodesFirst" | "nodesLast" | "reversed";
}

const fixtureArb: fc.Arbitrary<Fixture> = fc.integer({ min: 4, max: 24 }).chain((n) =>
  fc.record({
    n: fc.constant(n),
    nodes: fc.array(nodeArb, { minLength: n, maxLength: n }),
    ways: fc.array(wayArb(n), { maxLength: 12 }),
    relations: fc.array(relationArb(n), { maxLength: 5 }),
    layout: fc.constantFrom("nodesFirst", "nodesLast", "reversed"),
  }),
);

const MEMBER_WAY_BASE = 5_000;
const GHOST_WAY_ID = 777_777;

function buildElements(fixture: Fixture): CollectorElement[] {
  const nodes: CollectorElement[] = fixture.nodes.map((spec, index) => {
    const tags: Record<string, string> = {};
    if (spec.place !== undefined) tags.place = spec.place;
    if (spec.name !== undefined) tags.name = spec.name;
    return {
      type: "node",
      id: index + 1,
      lat: spec.pos[0] / 1000,
      lon: spec.pos[1] / 1000,
      ...(Object.keys(tags).length > 0 ? { tags } : {}),
    };
  });
  const ways: CollectorElement[] = fixture.ways.map((spec, index) => ({
    type: "way",
    id: index + 1,
    refs: spec.refs,
    tags: spec.tags,
  }));
  const memberWays: CollectorElement[] = fixture.relations.map((spec, index) => ({
    type: "way",
    id: MEMBER_WAY_BASE + index,
    refs: [...spec.ring, spec.ring[0]!],
  }));
  const relations: CollectorElement[] = fixture.relations.map((spec, index) => ({
    type: "relation",
    id: index + 1,
    members: [
      { type: "way", ref: MEMBER_WAY_BASE + index, role: "outer" },
      ...(spec.ghostMember ? [{ type: "way", ref: GHOST_WAY_ID, role: "inner" }] : []),
    ],
    tags: spec.type === undefined ? spec.tags : { ...spec.tags, type: spec.type },
  }));
  const nodesFirst = [...nodes, ...ways, ...memberWays, ...relations];
  switch (fixture.layout) {
    case "nodesFirst":
      return nodesFirst;
    case "nodesLast":
      return [...ways, ...memberWays, ...relations, ...nodes];
    case "reversed":
      return [...nodesFirst].reverse();
  }
}

// ---------------------------------------------------------------------------
// Oracle
// ---------------------------------------------------------------------------

type Scaled = readonly [number, number];

/** Closed ring after dropping consecutive duplicates; null when it degenerates. */
function cleanedRing(points: readonly Scaled[]): Scaled[] | null {
  const out: Scaled[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last === undefined || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  }
  if (out.length > 1 && (out[0]![0] !== out[out.length - 1]![0] || out[0]![1] !== out[out.length - 1]![1])) out.push(out[0]!);
  if (out.length < 4) return null;
  let area2 = 0;
  for (let i = 0; i < out.length - 1; i++) area2 += out[i]![1] * out[i + 1]![0] - out[i + 1]![1] * out[i]![0];
  return area2 === 0 ? null : out;
}

interface Expected {
  readonly lines: string[];
  readonly wayPolygons: string[];
  readonly relationPolygons: string[];
  readonly places: string[];
  /** Polygon candidates (class and closed ring) that the bounds or geometry rules dropped. */
  readonly droppedPolygons: number;
}

function expectedFeatures(fixture: Fixture): Expected {
  const idToUnit = new Map<number, Unit>(fixture.nodes.map((node, index) => [index + 1, node.pos]));
  const insideIds = new Set([...idToUnit].filter(([, pos]) => isInsideUnits(pos)).map(([id]) => id));
  const lines: string[] = [];
  const wayPolygons: string[] = [];
  const relationPolygons: string[] = [];
  const places: string[] = [];
  let droppedPolygons = 0;

  fixture.nodes.forEach((node, index) => {
    if (!isInsideUnits(node.pos)) return;
    if (node.place === undefined || !PLACE_TYPES.has(node.place)) return;
    const named = node.name !== undefined && NAME_CASES.find(([value]) => value === node.name)![1];
    if (named) places.push(`${index + 1}:${node.place}`);
  });

  fixture.ways.forEach((way, index) => {
    const osmId = index + 1;
    const classification = refWayClass(way.tags);
    if (classification === null) return;
    if (classification.kind === "line") {
      let run: Scaled[] = [];
      let part = 0;
      const flush = (): void => {
        if (run.length >= 2) lines.push(`${osmId}:${part++}:${classification.cls}:${JSON.stringify(run)}`);
        run = [];
      };
      for (const ref of way.refs) {
        if (!insideIds.has(ref)) {
          flush();
          continue;
        }
        const point = toScaled(idToUnit.get(ref)!);
        const last = run[run.length - 1];
        if (last === undefined || last[0] !== point[0] || last[1] !== point[1]) run.push(point);
      }
      flush();
      return;
    }
    const closed = way.refs.length >= 4 && way.refs[0] === way.refs[way.refs.length - 1];
    if (!closed) return;
    const emitted =
      way.refs.some((ref) => insideIds.has(ref)) &&
      way.refs.every((ref) => idToUnit.has(ref)) &&
      cleanedRing(way.refs.map((ref) => toScaled(idToUnit.get(ref)!))) !== null;
    if (emitted) wayPolygons.push(`${osmId}:${classification.cls}`);
    else droppedPolygons++;
  });

  fixture.relations.forEach((relation, index) => {
    if (relation.type !== "multipolygon") return;
    const cls = refPolygonClass(relation.tags);
    if (cls === null) return;
    const ring = cleanedRing([...relation.ring, relation.ring[0]!].map((ref) => toScaled(idToUnit.get(ref)!)));
    const emitted = !relation.ghostMember && relation.ring.some((ref) => insideIds.has(ref)) && ring !== null;
    if (emitted) relationPolygons.push(`${index + 1}:${cls}`);
    else droppedPolygons++;
  });

  return { lines: lines.sort(), wayPolygons: wayPolygons.sort(), relationPolygons: relationPolygons.sort(), places: places.sort(), droppedPolygons };
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

const seen = { lines: 0, wayPolygons: 0, relationPolygons: 0, places: 0, droppedPolygons: 0, emptyRuns: 0 };

describe("Property 4: Feature-class and bounds filtering", () => {
  // Feature: detailed-osm-map-and-road-geometry, Property 4
  it("emits a feature iff its supported tags and geometry intersect the expanded bounds, with the classifier's class", async () => {
    await fc.assert(
      fc.asyncProperty(fixtureArb, async (fixture) => {
        const expected = expectedFeatures(fixture);
        const result = await collectFeatures(buildElements(fixture), OPTIONS);

        const lines = result.lines.map((l) => `${l.osmId}:${l.part}:${l.class}:${JSON.stringify(l.points)}`).sort();
        const wayPolygons = result.polygons
          .filter((p) => p.osmType === "way")
          .map((p) => `${p.osmId}:${p.class}`)
          .sort();
        const relationPolygons = result.polygons
          .filter((p) => p.osmType === "relation")
          .map((p) => `${p.osmId}:${p.class}`)
          .sort();
        const places = result.places.map((p) => `${p.osmId}:${p.placeType}`).sort();

        expect(lines).toEqual(expected.lines);
        expect(wayPolygons).toEqual(expected.wayPolygons);
        expect(relationPolygons).toEqual(expected.relationPolygons);
        expect(places).toEqual(expected.places);

        // Every emitted class belongs to the schema.
        const schema = new Set<string>(BASEMAP_FEATURE_CLASSES);
        for (const feature of [...result.lines, ...result.polygons]) expect(schema.has(feature.class)).toBe(true);

        seen.lines += lines.length;
        seen.wayPolygons += wayPolygons.length;
        seen.relationPolygons += relationPolygons.length;
        seen.places += places.length;
        seen.droppedPolygons += expected.droppedPolygons;
        if (lines.length + wayPolygons.length + relationPolygons.length + places.length === 0) seen.emptyRuns++;
      }),
      propertyConfig("Property 4", { numRuns: 300 }),
    );
  });

  it("generated cases exercise emitted and dropped features of every kind", () => {
    expect(seen.lines).toBeGreaterThan(0);
    expect(seen.wayPolygons).toBeGreaterThan(0);
    expect(seen.relationPolygons).toBeGreaterThan(0);
    expect(seen.places).toBeGreaterThan(0);
    expect(seen.droppedPolygons).toBeGreaterThan(0);
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 4
  it("exported classifiers equal the reference class tables for random tags", () => {
    fc.assert(
      fc.property(tagsArb, fc.constantFrom(...PLACE_VALUES), (tags, place) => {
        const reference = refWayClass(tags);
        const actual = classifyWayTags(tags);
        expect(actual === null ? null : { kind: actual.kind, cls: actual.class }).toEqual(reference);
        expect(classifyPolygonTags(tags)).toBe(refPolygonClass(tags));
        const highway = tags.highway;
        const base = highway === undefined ? undefined : highway.endsWith("_link") ? highway.slice(0, -5) : highway;
        expect(classifyHighway(highway)).toBe(base !== undefined && HIGHWAY_BASES.has(base) ? base : null);
        expect(classifyPlace({ place })).toBe(PLACE_TYPES.has(place) ? place : null);
      }),
      propertyConfig("Property 4 classifiers"),
    );
  });
});
