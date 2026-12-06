/**
 * Unit tests for scripts/osm/featureCollector.ts using in-memory fixtures.
 * Requirements 1.1, 1.2, 1.5-1.9.
 */
import { describe, expect, it } from "vitest";
import {
  BOUNDS_MARGIN_DEGREES,
  classifyHighway,
  classifyPlace,
  classifyPolygonTags,
  classifyWayTags,
  collectFeatures,
  expandBounds,
  roadName,
  sanitizeOsmName,
  type CollectorElement,
  type CollectorNode,
  type CollectorRelation,
  type CollectorWay,
} from "../../scripts/osm/featureCollector";

const BOUNDS = { minLat: 10, maxLat: 11, minLon: 20, maxLon: 21 };
/** Margin 0 keeps the fixture rectangle at exactly [10, 11] x [20, 21]. */
const OPTIONS = { bounds: BOUNDS, marginDegrees: 0 };

const node = (id: number, lat: number, lon: number, tags?: Record<string, string>): CollectorNode =>
  tags === undefined ? { type: "node", id, lat, lon } : { type: "node", id, lat, lon, tags };
const way = (id: number, refs: number[], tags?: Record<string, string>): CollectorWay =>
  tags === undefined ? { type: "way", id, refs } : { type: "way", id, refs, tags };
const relation = (
  id: number,
  members: [number, "outer" | "inner"][],
  tags: Record<string, string>,
): CollectorRelation => ({
  type: "relation",
  id,
  members: members.map(([ref, role]) => ({ type: "way", ref, role })),
  tags,
});

/** Nodes 1-4 form a 0.2 degree square inside the bounds; 5-8 a 0.05 degree square inside it. */
const square: CollectorElement[] = [
  node(1, 10.2, 20.2),
  node(2, 10.2, 20.4),
  node(3, 10.4, 20.4),
  node(4, 10.4, 20.2),
  node(5, 10.28, 20.28),
  node(6, 10.28, 20.32),
  node(7, 10.32, 20.32),
  node(8, 10.32, 20.28),
];

describe("classification", () => {
  it("maps highway values and inherits the base class for _link variants", () => {
    expect(classifyHighway("motorway_link")).toBe("motorway");
    expect(classifyHighway("residential")).toBe("residential");
    expect(classifyHighway("steps")).toBe("steps");
    expect(classifyHighway("proposed")).toBeNull();
    expect(classifyHighway("constructor")).toBeNull();
    expect(classifyHighway(undefined)).toBeNull();
  });

  it("classifies lines before polygons and ignores unsupported tags", () => {
    expect(classifyWayTags({ railway: "rail" })).toEqual({ kind: "line", class: "rail", isRoad: false });
    expect(classifyWayTags({ railway: "abandoned" })).toBeNull();
    expect(classifyWayTags({ waterway: "stream" })).toEqual({ kind: "line", class: "stream", isRoad: false });
    expect(classifyWayTags({ waterway: "riverbank" })).toEqual({ kind: "polygon", class: "water" });
    expect(classifyWayTags({ highway: "primary_link", building: "yes" })).toEqual({
      kind: "line",
      class: "primary",
      isRoad: true,
    });
  });

  it("classifies water, buildings and area classes", () => {
    expect(classifyPolygonTags({ natural: "water" })).toBe("water");
    expect(classifyPolygonTags({ landuse: "reservoir" })).toBe("water");
    expect(classifyPolygonTags({ building: "house" })).toBe("building");
    expect(classifyPolygonTags({ building: "no" })).toBeNull();
    expect(classifyPolygonTags({ landuse: "residential" })).toBe("landuse-residential");
    expect(classifyPolygonTags({ natural: "wood" })).toBe("wood");
    expect(classifyPolygonTags({ leisure: "golf_course" })).toBe("golf");
    expect(classifyPolygonTags({ leisure: "nature_reserve" })).toBe("nature-reserve");
    expect(classifyPolygonTags({ leisure: "park" })).toBe("grass");
    expect(classifyPolygonTags({ landuse: "retail" })).toBeNull();
  });

  it("accepts only the five place types", () => {
    expect(classifyPlace({ place: "neighbourhood" })).toBe("neighbourhood");
    expect(classifyPlace({ place: "hamlet" })).toBeNull();
  });

  it("selects the road name from name, then ref, then absent, and sanitizes markup", () => {
    expect(roadName({ name: "Main Street", ref: "NC 1" })).toBe("Main Street");
    expect(roadName({ name: "  ", ref: "NC 1" })).toBe("NC 1");
    expect(roadName({ highway: "primary" })).toBeNull();
    expect(sanitizeOsmName("A\u0000 <b>Rd</b>\n")).toBe("A bRd/b");
    expect(sanitizeOsmName("<>")).toBeNull();
  });

  it("expands bounds by the default margin", () => {
    const expanded = expandBounds(BOUNDS);
    expect(expanded.minLat).toBeCloseTo(10 - BOUNDS_MARGIN_DEGREES, 10);
    expect(expanded.maxLon).toBeCloseTo(21 + BOUNDS_MARGIN_DEGREES, 10);
  });
});

describe("collectFeatures", () => {
  it("clips lines to in-bounds runs and drops runs with fewer than two points", async () => {
    const result = await collectFeatures(
      [
        node(1, 10.1, 20.1),
        node(2, 10.2, 20.2),
        node(3, 12, 22), // outside
        node(4, 10.3, 20.3),
        node(5, 10.4, 20.4),
        node(6, 10.5, 20.5),
        node(7, 13, 23), // outside
        node(8, 10.6, 20.6), // run of one point
        way(100, [1, 2, 3, 4, 5, 3, 6, 7, 8], { highway: "residential", name: "Oak Ave" }),
        way(101, [3, 7], { highway: "residential" }), // fully outside
      ],
      OPTIONS,
    );
    expect(result.lines.map((l) => [l.osmId, l.part, l.points.length, l.name])).toEqual([
      [100, 0, 2, "Oak Ave"],
      [100, 1, 2, "Oak Ave"],
    ]);
    expect(result.stats.nodesRetained).toBe(6);
    expect(result.stats.outsideNodesRetained).toBe(0);
    expect(result.stats.passes).toBe(1);
  });

  it("emits road, rail and waterway lines with names only on roads", async () => {
    const result = await collectFeatures(
      [
        node(1, 10.1, 20.1),
        node(2, 10.2, 20.2),
        way(1, [1, 2], { highway: "motorway_link", ref: "I 40" }),
        way(2, [1, 2], { railway: "rail", name: "Main Line" }),
        way(3, [1, 2], { waterway: "canal", name: "Cut" }),
        way(4, [1, 2], { highway: "proposed" }),
      ],
      OPTIONS,
    );
    expect(result.lines.map((l) => [l.osmId, l.class, l.name])).toEqual([
      [1, "motorway", "I 40"],
      [2, "rail", null],
      [3, "canal", null],
    ]);
    expect(result.stats.featureCountsByClass).toEqual({ motorway: 1, rail: 1, canal: 1 });
  });

  it("emits supported places inside the bounds only", async () => {
    const result = await collectFeatures(
      [
        node(1, 10.5, 20.5, { place: "town", name: "Fairview" }),
        node(2, 10.5, 20.6, { place: "hamlet", name: "Tiny" }),
        node(3, 10.5, 20.7, { place: "city" }),
        node(4, 50, 50, { place: "city", name: "Faraway" }),
      ],
      OPTIONS,
    );
    expect(result.places).toEqual([{ osmId: 1, placeType: "town", name: "Fairview", point: [1050000, 2050000] }]);
  });

  it("keeps closed polygon ways whole and orients the outer ring counter-clockwise", async () => {
    // Clockwise input ring.
    const result = await collectFeatures(
      [...square, way(10, [1, 4, 3, 2, 1], { building: "yes" }), way(11, [1, 2, 3], { building: "yes" })],
      OPTIONS,
    );
    expect(result.polygons).toHaveLength(1);
    const polygon = result.polygons[0]!;
    expect([polygon.osmType, polygon.osmId, polygon.class]).toEqual(["way", 10, "building"]);
    const ring = polygon.rings[0]!;
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    expect(ring).toHaveLength(5);
    // Counter-clockwise in (lon, lat): shoelace sum is positive.
    let sum = 0;
    for (let i = 0; i < ring.length - 1; i++) sum += ring[i]![1] * ring[i + 1]![0] - ring[i + 1]![1] * ring[i]![0];
    expect(sum).toBeGreaterThan(0);
    expect(result.stats.unclosedPolygonWays).toBe(1);
  });

  it("assembles a multipolygon with a hole from untagged member ways", async () => {
    const result = await collectFeatures(
      [
        ...square,
        way(20, [1, 2, 3], {}),
        way(21, [3, 4, 1], {}),
        way(22, [5, 6, 7, 8, 5], {}),
        relation(30, [[20, "outer"], [21, "outer"], [22, "inner"]], { type: "multipolygon", natural: "water" }),
      ],
      OPTIONS,
    );
    expect(result.polygons).toHaveLength(1);
    const polygon = result.polygons[0]!;
    expect([polygon.osmType, polygon.osmId, polygon.class, polygon.rings.length]).toEqual(["relation", 30, "water", 2]);
    expect(result.multipolygons.relationsAssembled).toBe(1);
    expect(result.stats.passes).toBe(1);
  });

  it("replays for member ways outside the bounds and for ring nodes outside the bounds", async () => {
    // Outer ring crosses the right edge (lon 21): nodes 3 and 4 are outside, way 41 has no node inside.
    const elements: CollectorElement[] = [
      node(1, 10.2, 20.2),
      node(2, 10.2, 20.9),
      node(3, 10.4, 21.5),
      node(4, 10.8, 21.5),
      node(5, 10.8, 20.2),
      way(40, [1, 2, 3], {}),
      way(41, [3, 4], {}),
      way(42, [4, 5, 1], {}),
      relation(50, [[40, "outer"], [41, "outer"], [42, "outer"]], { type: "multipolygon", landuse: "forest" }),
    ];
    const result = await collectFeatures(elements, OPTIONS);
    expect(result.polygons.map((p) => [p.osmType, p.osmId, p.class])).toEqual([["relation", 50, "forest"]]);
    expect(result.stats.replays.missingMemberWaysRequested).toBe(1);
    expect(result.stats.replays.outsideNodesRequested).toBe(2);
    expect(result.stats.replayPasses).toBe(2);
    expect(result.stats.passes).toBe(3);
    expect(result.stats.outsideNodesRetained).toBe(2);
    expect(result.stats.missingRelationMembers).toBe(0);
  });

  it("omits a relation whose member way does not exist and counts the missing member", async () => {
    const result = await collectFeatures(
      [
        ...square,
        way(20, [1, 2, 3, 4, 1], {}),
        relation(60, [[20, "outer"], [99, "inner"]], { type: "multipolygon", natural: "water" }),
      ],
      OPTIONS,
    );
    expect(result.polygons).toHaveLength(0);
    expect(result.stats.missingRelationMembers).toBe(1);
    expect(result.multipolygons.relationsOmitted).toBe(1);
    expect(result.multipolygons.omittedRelationIds).toEqual([60]);
    expect(result.stats.replayPasses).toBe(1);
  });

  it("ignores relations and polygons that lie outside the bounds", async () => {
    const result = await collectFeatures(
      [
        node(1, 50, 50),
        node(2, 50, 51),
        node(3, 51, 51),
        node(4, 51, 50),
        way(70, [1, 2, 3, 4, 1], { natural: "water" }),
        way(71, [1, 2, 3, 4, 1], {}),
        relation(72, [[71, "outer"]], { type: "multipolygon", natural: "water" }),
      ],
      OPTIONS,
    );
    expect(result.polygons).toHaveLength(0);
    expect(result.stats.relationsTouched).toBe(0);
    expect(result.stats.missingRelationMembers).toBe(0);
    expect(result.stats.passes).toBe(1);
  });

  it("gives identical output when nodes arrive after ways, using one way-order replay", async () => {
    const elements: CollectorElement[] = [
      ...square,
      way(100, [1, 2, 3], { highway: "residential", name: "Elm St" }),
      way(10, [1, 2, 3, 4, 1], { landuse: "grass" }),
      way(20, [1, 2, 3], {}),
      way(21, [3, 4, 1], {}),
      relation(30, [[20, "outer"], [21, "outer"]], { type: "multipolygon", building: "yes" }),
      node(9, 10.5, 20.5, { place: "village", name: "Late" }),
    ];
    const sorted = await collectFeatures([...elements.slice(-1), ...elements.slice(0, -1)], OPTIONS);
    const unsorted = await collectFeatures(elements, OPTIONS);
    expect(sorted.stats.replays.wayOrder).toBe(false);
    expect(unsorted.stats.replays.wayOrder).toBe(true);
    expect(unsorted.stats.passes).toBe(2);
    const strip = (r: typeof sorted): unknown => ({ lines: r.lines, polygons: r.polygons, places: r.places });
    expect(strip(unsorted)).toEqual(strip(sorted));
    expect(sorted.lines).toHaveLength(1);
    expect(sorted.polygons).toHaveLength(2);
    expect(sorted.places).toHaveLength(1);
  });

  it("rejects invalid bounds", async () => {
    await expect(collectFeatures([], { bounds: { minLat: 2, maxLat: 1, minLon: 0, maxLon: 1 } })).rejects.toThrow(RangeError);
  });
});
