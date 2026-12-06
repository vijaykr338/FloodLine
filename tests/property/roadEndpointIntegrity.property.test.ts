/**
 * Property 5 (detailed-osm-map-and-road-geometry): Road endpoint integrity and
 * length independence.
 *
 * For generated ROADs and Road_Graph_Source edge sets, every accepted entry
 * starts at the exact `fromId` Intersection coordinate and ends at the exact
 * `toId` coordinate. An edge whose first and last points equal the `toId` and
 * `fromId` coordinates is stored reversed. An edge matching neither orientation
 * is rejected as `orientation-mismatch`. `ROAD.length_m` is unchanged, and the
 * edge `length_m` (unique sentinel values here) never appears in the output.
 *
 * **Validates: Requirements 6.4, 6.5, 6.7**
 */
// Feature: detailed-osm-map-and-road-geometry, Property 5
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { joinRoads, type RoadJoinIntersection, type RoadJoinRoad } from "../../scripts/osm/roadJoin";
import type { RoadGraphEdge, RoadGraphLatLon } from "../../scripts/osm/roadGraphSource";
import { propertyConfig } from "./propertyTestHelpers";

type Orientation = "forward" | "reversed" | "neither";
type NeitherShape = "first-off" | "last-off" | "both-off" | "from-twice";

interface RoadSpec {
  readonly from: number;
  readonly to: number;
  readonly orientation: Orientation;
  readonly neitherShape: NeitherShape;
  readonly middle: readonly RoadGraphLatLon[];
  readonly roadLength: number;
  readonly roadKey: number;
  readonly edgeKey: number;
}

interface Scenario {
  readonly intersections: readonly RoadJoinIntersection[];
  readonly specs: readonly RoadSpec[];
}

/** Far enough from any lattice node to differ at the 1e-5 degree scale. */
const OFFSET_DEG = 0.5;
/** Edge length sentinel base: unique per edge and absent from any coordinate text. */
const EDGE_LENGTH_BASE = 9_123_456_000;

const arbMiddle = fc.array(
  fc.tuple(fc.integer({ min: 0, max: 400 }), fc.integer({ min: 0, max: 400 })).map(
    ([a, b]): RoadGraphLatLon => [35 + a / 1000, -82 - b / 1000],
  ),
  { minLength: 0, maxLength: 3 },
);

const arbScenario: fc.Arbitrary<Scenario> = fc.integer({ min: 2, max: 6 }).chain((nodeCount) =>
  fc
    .tuple(
      fc.uniqueArray(
        fc.tuple(fc.integer({ min: 0, max: 300 }), fc.integer({ min: 0, max: 300 })),
        { selector: ([a, b]) => `${a},${b}`, minLength: nodeCount, maxLength: nodeCount },
      ),
      fc.uniqueArray(
        fc
          .tuple(fc.integer({ min: 0, max: nodeCount - 1 }), fc.integer({ min: 0, max: nodeCount - 1 }))
          .filter(([from, to]) => from !== to),
        { selector: ([from, to]) => `${from}>${to}`, minLength: 1, maxLength: 8 },
      ),
    )
    .chain(([lattice, pairs]) =>
      fc
        .tuple(
          ...pairs.map(([from, to]) =>
            fc.record({
              from: fc.constant(from),
              to: fc.constant(to),
              orientation: fc.constantFrom<Orientation>("forward", "reversed", "neither"),
              neitherShape: fc.constantFrom<NeitherShape>("first-off", "last-off", "both-off", "from-twice"),
              middle: arbMiddle,
              roadLength: fc.double({ min: 0, max: 5000, noNaN: true }),
              roadKey: fc.integer(),
              edgeKey: fc.integer(),
            }),
          ),
        )
        .map((specs): Scenario => ({
          intersections: lattice.map(([a, b], index) => ({
            id: 100 + index * 7,
            lat: 35 + a / 1000,
            lon: -82 - b / 1000,
          })),
          specs,
        })),
    ),
);

function edgeCoords(spec: RoadSpec, from: RoadJoinIntersection, to: RoadJoinIntersection): RoadGraphLatLon[] {
  const f: RoadGraphLatLon = [from.lat, from.lon];
  const t: RoadGraphLatLon = [to.lat, to.lon];
  const off = (p: RoadGraphLatLon): RoadGraphLatLon => [p[0] + OFFSET_DEG, p[1]];
  if (spec.orientation === "forward") return [f, ...spec.middle, t];
  if (spec.orientation === "reversed") return [t, ...spec.middle, f];
  switch (spec.neitherShape) {
    case "first-off":
      return [off(f), ...spec.middle, t];
    case "last-off":
      return [f, ...spec.middle, off(t)];
    case "both-off":
      return [off(f), ...spec.middle, off(t)];
    case "from-twice":
      return [f, ...spec.middle, f];
  }
}

describe("Property 5: Road endpoint integrity and length independence", () => {
  it("keeps exact endpoints, reverses opposite edges, rejects mismatches, and ignores edge length_m", () => {
    fc.assert(
      fc.property(arbScenario, ({ intersections, specs }) => {
        const nodeAt = (index: number): RoadJoinIntersection => intersections[index] as RoadJoinIntersection;

        const roads: RoadJoinRoad[] = [];
        const edges: RoadGraphEdge[] = [];
        const coordsByOrdinal = new Map<number, RoadGraphLatLon[]>();
        const specByOrdinal = new Map<number, RoadSpec>();
        const sentinels: number[] = [];

        const ordered = specs.map((spec, index) => ({ spec, index }));
        ordered.forEach(({ spec, index }) => {
          const ordinal = index * 3 + 1;
          const from = nodeAt(spec.from);
          const to = nodeAt(spec.to);
          const coords = edgeCoords(spec, from, to);
          coordsByOrdinal.set(ordinal, coords);
          specByOrdinal.set(ordinal, spec);
          const sentinel = EDGE_LENGTH_BASE + index * 17 + 0.375;
          sentinels.push(sentinel);
          roads.push({ ordinal, fromId: from.id, toId: to.id, length_m: spec.roadLength });
          edges.push({
            source: from.id,
            target: to.id,
            name: `Street ${index}`,
            highway: "residential",
            coords,
            length_m: sentinel,
          } as RoadGraphEdge);
        });

        // Shuffle both inputs; the join must not depend on input order.
        const roadOrder = [...roads].sort((a, b) => {
          const ka = (specs[(a.ordinal - 1) / 3] as RoadSpec).roadKey;
          const kb = (specs[(b.ordinal - 1) / 3] as RoadSpec).roadKey;
          return ka - kb;
        });
        const edgeOrder = [...edges].sort((a, b) => {
          const ia = roads.findIndex((r) => r.fromId === a.source && r.toId === a.target);
          const ib = roads.findIndex((r) => r.fromId === b.source && r.toId === b.target);
          return (specs[ia] as RoadSpec).edgeKey - (specs[ib] as RoadSpec).edgeKey;
        });

        const roadsBefore = JSON.stringify(roadOrder);
        const edgesBefore = JSON.stringify(edgeOrder);
        const result = joinRoads(roadOrder, intersections, { nodes: [], edges: edgeOrder });

        // ROAD.length_m (and every other ROAD/edge field) is untouched.
        expect(JSON.stringify(roadOrder)).toBe(roadsBefore);
        expect(JSON.stringify(edgeOrder)).toBe(edgesBefore);
        for (const road of roads) {
          const same = roadOrder.find((r) => r.ordinal === road.ordinal) as RoadJoinRoad;
          expect(same.length_m).toBe(road.length_m);
        }

        const expectedAccepted = [...specByOrdinal.entries()]
          .filter(([, spec]) => spec.orientation !== "neither")
          .map(([ordinal]) => ordinal)
          .sort((a, b) => a - b);
        const expectedRejected = [...specByOrdinal.entries()]
          .filter(([, spec]) => spec.orientation === "neither")
          .map(([ordinal]) => ordinal)
          .sort((a, b) => a - b);

        expect(result.entries.map((e) => e.ordinal)).toEqual(expectedAccepted);

        for (const entry of result.entries) {
          const spec = specByOrdinal.get(entry.ordinal) as RoadSpec;
          const from = nodeAt(spec.from);
          const to = nodeAt(spec.to);
          const coords = coordsByOrdinal.get(entry.ordinal) as RoadGraphLatLon[];

          expect(entry.fromId).toBe(from.id);
          expect(entry.toId).toBe(to.id);
          // Start and end at the exact fromId / toId Intersection coordinates.
          expect(entry.points[0]).toEqual([from.lat, from.lon]);
          expect(entry.points[entry.points.length - 1]).toEqual([to.lat, to.lon]);
          // Forward edges are kept as is; reversed edges are stored reversed; no point is changed.
          const expectedPoints = spec.orientation === "reversed" ? [...coords].reverse() : coords;
          expect(entry.points).toEqual(expectedPoints);
          // Only the six documented fields; no length field.
          expect(Object.keys(entry).sort()).toEqual(["fromId", "highway", "name", "ordinal", "points", "toId"]);
        }

        // Edges matching neither orientation are rejected, with no entry.
        const mismatch = result.failures.find((f) => f.kind === "orientation-mismatch");
        if (expectedRejected.length === 0) {
          expect(mismatch).toBeUndefined();
          expect(result.failures).toEqual([]);
          expect(result.ok).toBe(true);
        } else {
          expect(result.ok).toBe(false);
          expect(mismatch?.count).toBe(expectedRejected.length);
          const refs = (mismatch?.offenders ?? []).map((o) => o.ref).sort();
          expect(refs.length).toBe(expectedRejected.length);
          for (const ordinal of expectedRejected) {
            expect(refs.some((ref) => ref.startsWith(`ordinal=${ordinal} `))).toBe(true);
          }
          // No other failure kind is raised by this input.
          expect(result.failures.map((f) => f.kind)).toEqual(["orientation-mismatch"]);
        }

        // The edge length_m never appears anywhere in the output.
        const serialised = JSON.stringify(result);
        for (const sentinel of sentinels) {
          expect(serialised).not.toContain(String(sentinel));
        }
        expect(serialised).not.toContain("length_m");
      }),
      propertyConfig(5, { numRuns: 200 }),
    );
  });

  it("gives identical entries when the edge length_m changes", () => {
    fc.assert(
      fc.property(arbScenario, fc.double({ min: 0, max: 1e7, noNaN: true }), ({ intersections, specs }, other) => {
        const roads: RoadJoinRoad[] = [];
        const edgesA: RoadGraphEdge[] = [];
        const edgesB: RoadGraphEdge[] = [];
        specs.forEach((spec, index) => {
          const from = intersections[spec.from] as RoadJoinIntersection;
          const to = intersections[spec.to] as RoadJoinIntersection;
          const base = {
            source: from.id,
            target: to.id,
            name: null,
            highway: null,
            coords: edgeCoords(spec, from, to),
          };
          roads.push({ ordinal: index, fromId: from.id, toId: to.id, length_m: spec.roadLength });
          edgesA.push({ ...base, length_m: 1 } as RoadGraphEdge);
          edgesB.push({ ...base, length_m: other } as RoadGraphEdge);
        });
        const a = joinRoads(roads, intersections, { nodes: [], edges: edgesA });
        const b = joinRoads(roads, intersections, { nodes: [], edges: edgesB });
        expect(b).toEqual(a);
      }),
      propertyConfig("5-length-independence"),
    );
  });
});
