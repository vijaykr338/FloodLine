/**
 * Property 3 (detailed-osm-map-and-road-geometry): Multipolygon assembly conservation.
 *
 * For all generated multipolygon relations whose outer and inner member ways
 * can be joined into rings, the assembled polygons have closed rings, every
 * inner ring belongs to exactly one outer ring, and the member vertex set is
 * preserved. Member order, way orientation, way-splitting, ring start and ring
 * winding are all randomised. Relations that cannot be assembled are omitted
 * as a whole with a reported reason (nothing is repaired or invented).
 *
 * **Validates: Requirements 1.2, 1.3, 1.4**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  assembleMultipolygon,
  assembleMultipolygons,
  ringSignedArea,
  type AssembledPolygon,
  type AssembledRing,
  type LatLon,
  type MultipolygonLookups,
  type MultipolygonRelationInput,
  type RelationMemberRef,
} from "../../scripts/osm/multipolygonAssembly";
import { propertyConfig } from "./propertyTestHelpers";

// ---------------------------------------------------------------------------
// Fixture model
// ---------------------------------------------------------------------------

/** Lattice step in degrees. Outer rectangles are 12 steps wide, 20 steps apart. */
const STEP = 0.001;
const OUTER_SIZE = 12;
const CELL_PITCH = 20;
/** Hole slots inside an outer rectangle; strictly interior and disjoint. */
const HOLE_BOXES: readonly (readonly [number, number, number, number])[] = [
  [2, 2, 5, 5],
  [7, 7, 10, 10],
];

interface RingSpec {
  /** Rotates the ring's start vertex. */
  readonly rotate: number;
  /** Reverses the ring's winding before it is split into ways. */
  readonly reverse: boolean;
  /** Extra collinear vertices on each of the four edges (0..2). */
  readonly extras: readonly number[];
  /** Raw split points; the ring is cut into `cuts + 1` ways (or stays one closed way). */
  readonly cuts: readonly number[];
}

interface PolygonSpec {
  readonly outer: RingSpec;
  /** Hole `i` occupies `HOLE_BOXES[i]`. */
  readonly holes: readonly RingSpec[];
}

interface FixtureSpec {
  readonly polygons: readonly PolygonSpec[];
  /** Drives way-id assignment. */
  readonly idSeed: number;
  /** Drives member order and the stored orientation of every way. */
  readonly orderSeed: number;
  readonly extraIgnoredMembers: boolean;
}

interface BuiltRing {
  /** Distinct node ids around the ring, without the closing repeat. */
  readonly nodeIds: readonly number[];
  readonly wayIds: readonly number[];
}

interface BuiltFixture {
  readonly relation: MultipolygonRelationInput;
  readonly lookups: MultipolygonLookups;
  readonly wayRefs: ReadonlyMap<number, readonly number[]>;
  readonly nodeCoords: ReadonlyMap<number, LatLon>;
  readonly polygons: readonly { readonly outer: BuiltRing; readonly holes: readonly BuiltRing[] }[];
  /** `[minLon, minLat, maxLon, maxLat]` of every outer rectangle. */
  readonly outerBoxes: readonly (readonly [number, number, number, number])[];
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

/** Counter-clockwise rectangle outline with collinear extra vertices, as lattice `[x, y]`. */
function rectangleOutline(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  extras: readonly number[],
): [number, number][] {
  const corners: [number, number][] = [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ];
  const outline: [number, number][] = [];
  corners.forEach((from, edge) => {
    const to = corners[(edge + 1) % 4]!;
    outline.push(from);
    const count = extras[edge] ?? 0;
    for (let j = 1; j <= count; j++) {
      const t = j / (count + 1);
      outline.push([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]);
    }
  });
  return outline;
}

function buildFixture(spec: FixtureSpec): BuiltFixture {
  const nodeCoords = new Map<number, LatLon>();
  let nextNodeId = 100;
  const pending: { nodeIds: number[]; slices: number[][] }[] = [];
  const polygonRingIndexes: { outer: number; holes: number[] }[] = [];
  const outerBoxes: [number, number, number, number][] = [];

  const addRing = (outline: [number, number][], ring: RingSpec, cellOffset: number): number => {
    const n = outline.length;
    const rotated = [...outline.slice(ring.rotate % n), ...outline.slice(0, ring.rotate % n)];
    const oriented = ring.reverse ? rotated.reverse() : rotated;
    const nodeIds = oriented.map(([x, y]) => {
      const id = nextNodeId++;
      nodeCoords.set(id, [35 + y * STEP, -80 + (x + cellOffset) * STEP]);
      return id;
    });
    const full = [...nodeIds, nodeIds[0]!];
    const cutPoints = [...new Set(ring.cuts.map((c) => 1 + (c % (n - 1))))].sort((a, b) => a - b);
    const bounds = [0, ...cutPoints, n];
    const slices: number[][] = [];
    for (let i = 0; i < bounds.length - 1; i++) slices.push(full.slice(bounds[i]!, bounds[i + 1]! + 1));
    pending.push({ nodeIds, slices });
    return pending.length - 1;
  };

  spec.polygons.forEach((polygon, index) => {
    const offset = index * CELL_PITCH;
    outerBoxes.push([
      -80 + offset * STEP,
      35,
      -80 + (offset + OUTER_SIZE) * STEP,
      35 + OUTER_SIZE * STEP,
    ]);
    const outer = addRing(rectangleOutline(0, 0, OUTER_SIZE, OUTER_SIZE, polygon.outer.extras), polygon.outer, offset);
    const holes = polygon.holes.map((hole, slot) => {
      const [x0, y0, x1, y1] = HOLE_BOXES[slot]!;
      return addRing(rectangleOutline(x0, y0, x1, y1, hole.extras), hole, offset);
    });
    polygonRingIndexes.push({ outer, holes });
  });

  // Way ids are unique and assigned in a shuffled order that depends only on `idSeed`.
  const wayCount = pending.reduce((sum, ring) => sum + ring.slices.length, 0);
  const idPool = shuffled(
    Array.from({ length: wayCount }, (_, i) => 1_000 + i * 3),
    mulberry32(spec.idSeed),
  );
  const orderRandom = mulberry32(spec.orderSeed);
  const wayRefs = new Map<number, readonly number[]>();
  const members: RelationMemberRef[] = [];
  const wayIdsByRing: number[][] = pending.map(() => []);
  const roleOfRing = new Map<number, "outer" | "inner">();
  polygonRingIndexes.forEach(({ outer, holes }) => {
    roleOfRing.set(outer, "outer");
    for (const hole of holes) roleOfRing.set(hole, "inner");
  });

  let idCursor = 0;
  pending.forEach((ring, ringIndex) => {
    for (const slice of ring.slices) {
      const wayId = idPool[idCursor++]!;
      wayIdsByRing[ringIndex]!.push(wayId);
      // Stored orientation is random; closed ways are reversed too.
      wayRefs.set(wayId, orderRandom() < 0.5 ? [...slice].reverse() : slice);
      members.push({ type: "way", ref: wayId, role: roleOfRing.get(ringIndex)! });
    }
  });
  if (spec.extraIgnoredMembers) {
    members.push({ type: "node", ref: 100, role: "admin_centre" });
    members.push({ type: "relation", ref: 999_999, role: "subarea" });
  }

  const built = (index: number): BuiltRing => ({
    nodeIds: pending[index]!.nodeIds,
    wayIds: wayIdsByRing[index]!,
  });
  return {
    relation: { id: 77, members: shuffled(members, orderRandom) },
    lookups: {
      wayRefs: (id) => wayRefs.get(id),
      nodeCoordinate: (id) => nodeCoords.get(id),
    },
    wayRefs,
    nodeCoords,
    polygons: polygonRingIndexes.map(({ outer, holes }) => ({ outer: built(outer), holes: holes.map(built) })),
    outerBoxes,
  };
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const ringSpecArbitrary: fc.Arbitrary<RingSpec> = fc.record({
  rotate: fc.nat(40),
  reverse: fc.boolean(),
  extras: fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 4, maxLength: 4 }),
  cuts: fc.array(fc.nat(40), { maxLength: 5 }),
});

const polygonSpecArbitrary: fc.Arbitrary<PolygonSpec> = fc.record({
  outer: ringSpecArbitrary,
  holes: fc.array(ringSpecArbitrary, { maxLength: HOLE_BOXES.length }),
});

const fixtureSpecArbitrary: fc.Arbitrary<FixtureSpec> = fc.record({
  polygons: fc.array(polygonSpecArbitrary, { minLength: 1, maxLength: 3 }),
  idSeed: fc.integer({ min: 0, max: 0x7fffffff }),
  orderSeed: fc.integer({ min: 0, max: 0x7fffffff }),
  extraIgnoredMembers: fc.boolean(),
});

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

function expectClosedRing(ring: AssembledRing, nodeCoords: ReadonlyMap<number, LatLon>): void {
  expect(ring.points.length).toBeGreaterThanOrEqual(4);
  expect(ring.nodeIds.length).toBe(ring.points.length);
  expect(ring.nodeIds[0]).toBe(ring.nodeIds[ring.nodeIds.length - 1]);
  expect(ring.points[0]).toEqual(ring.points[ring.points.length - 1]);
  // Coordinates are exactly the member nodes' coordinates, nothing invented.
  ring.nodeIds.forEach((nodeId, i) => expect(ring.points[i]).toEqual(nodeCoords.get(nodeId)));
}

/** Distinct node ids of a ring, excluding the repeated closing node. */
function ringNodeSet(ring: AssembledRing): number[] {
  return ring.nodeIds.slice(0, -1);
}

function sorted(values: readonly number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

function insideBox(point: LatLon, box: readonly [number, number, number, number]): boolean {
  const [minLon, minLat, maxLon, maxLat] = box;
  return point[1] > minLon && point[1] < maxLon && point[0] > minLat && point[0] < maxLat;
}

function assertAssemblyConserved(fixture: BuiltFixture, polygons: readonly AssembledPolygon[]): void {
  expect(polygons.length).toBe(fixture.polygons.length);

  const emittedNodes: number[] = [];
  const ownerCountByHole = new Map<string, number>();

  for (const polygon of polygons) {
    // Closed rings with fixed winding.
    expectClosedRing(polygon.outer, fixture.nodeCoords);
    expect(ringSignedArea(polygon.outer.points)).toBeGreaterThan(0);
    emittedNodes.push(...ringNodeSet(polygon.outer));
    for (const hole of polygon.holes) {
      expectClosedRing(hole, fixture.nodeCoords);
      expect(ringSignedArea(hole.points)).toBeLessThan(0);
      emittedNodes.push(...ringNodeSet(hole));
      const key = sorted(ringNodeSet(hole)).join(",");
      ownerCountByHole.set(key, (ownerCountByHole.get(key) ?? 0) + 1);
    }
  }

  // Each outer ring matches exactly one expected outer, with its own holes.
  for (const expected of fixture.polygons) {
    const expectedOuter = sorted(expected.outer.nodeIds);
    const matches = polygons.filter((p) => sorted(ringNodeSet(p.outer)).join(",") === expectedOuter.join(","));
    expect(matches.length).toBe(1);
    const owner = matches[0]!;
    expect(owner.holes.map((h) => sorted(ringNodeSet(h)).join(",")).sort()).toEqual(
      expected.holes.map((h) => sorted(h.nodeIds).join(",")).sort(),
    );
    expect(owner.outer.minWayId).toBe(Math.min(...expected.outer.wayIds));
    // Each hole lies inside its owner and inside no other outer rectangle.
    const ownerIndex = fixture.polygons.indexOf(expected);
    for (const hole of owner.holes) {
      fixture.outerBoxes.forEach((box, boxIndex) => {
        expect(insideBox(hole.points[0]!, box)).toBe(boxIndex === ownerIndex);
      });
    }
  }

  // Exactly one outer per inner ring.
  const expectedHoleCount = fixture.polygons.reduce((sum, p) => sum + p.holes.length, 0);
  expect(ownerCountByHole.size).toBe(expectedHoleCount);
  for (const count of ownerCountByHole.values()) expect(count).toBe(1);

  // Vertex-set preservation: every member way vertex appears once, none are added.
  const memberNodes = new Set<number>();
  for (const member of fixture.relation.members) {
    if (member.type !== "way") continue;
    for (const nodeId of fixture.wayRefs.get(member.ref)!) memberNodes.add(nodeId);
  }
  expect(sorted(emittedNodes)).toEqual(sorted([...memberNodes]));
  expect(new Set(emittedNodes).size).toBe(emittedNodes.length);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Property 3: Multipolygon assembly conservation", () => {
  // Feature: detailed-osm-map-and-road-geometry, Property 3
  it("assembles closed rings, one outer per inner ring, and preserves the member vertex set", () => {
    fc.assert(
      fc.property(fixtureSpecArbitrary, (spec) => {
        const fixture = buildFixture(spec);
        const result = assembleMultipolygon(fixture.relation, fixture.lookups);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        assertAssemblyConserved(fixture, result.polygons);
        expect(result.diagnostics.outerRingCount).toBe(fixture.polygons.length);
        expect(result.diagnostics.innerRingCount).toBe(fixture.polygons.reduce((s, p) => s + p.holes.length, 0));
        expect(result.diagnostics.ignoredMemberCount).toBe(spec.extraIgnoredMembers ? 2 : 0);
      }),
      propertyConfig("detailed-osm-map-and-road-geometry Property 3"),
    );
  });

  // Feature: detailed-osm-map-and-road-geometry, Property 3
  it("emits the same polygon set whatever the member order and way orientation", () => {
    fc.assert(
      fc.property(fixtureSpecArbitrary, fc.integer({ min: 0, max: 0x7fffffff }), (spec, otherOrderSeed) => {
        const first = buildFixture(spec);
        const second = buildFixture({ ...spec, orderSeed: otherOrderSeed });
        const a = assembleMultipolygon(first.relation, first.lookups);
        const b = assembleMultipolygon(second.relation, second.lookups);
        expect(a.ok && b.ok).toBe(true);
        if (!a.ok || !b.ok) return;
        assertAssemblyConserved(second, b.polygons);
        // Same polygons, same pairing of holes to outers, same order.
        const summarize = (polygons: readonly AssembledPolygon[]): unknown =>
          polygons.map((p) => ({
            outer: [p.outer.minWayId, sorted(ringNodeSet(p.outer))],
            holes: p.holes.map((h) => [h.minWayId, sorted(ringNodeSet(h))]),
          }));
        expect(summarize(b.polygons)).toEqual(summarize(a.polygons));
      }),
      propertyConfig("detailed-osm-map-and-road-geometry Property 3"),
    );
  });

  describe("omission of relations that cannot be assembled (Requirements 1.3, 1.4)", () => {
    // Feature: detailed-osm-map-and-road-geometry, Property 3
    it("omits the whole relation when a member way is missing, and reports it", () => {
      fc.assert(
        fc.property(fixtureSpecArbitrary, fc.nat(), (spec, pick) => {
          const fixture = buildFixture(spec);
          const wayIds = [...fixture.wayRefs.keys()].sort((a, b) => a - b);
          const removed = wayIds[pick % wayIds.length]!;
          const lookups: MultipolygonLookups = {
            wayRefs: (id) => (id === removed ? undefined : fixture.wayRefs.get(id)),
            nodeCoordinate: fixture.lookups.nodeCoordinate,
          };
          const result = assembleMultipolygon(fixture.relation, lookups);
          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.reason).toBe("missing-member");
          expect(result.diagnostics.missingWayIds).toEqual([removed]);

          const batch = assembleMultipolygons([fixture.relation], lookups);
          expect(batch.assembled).toEqual([]);
          expect(batch.report.relationsOmitted).toBe(1);
          expect(batch.report.omittedRelationIds).toEqual([fixture.relation.id]);
          expect(batch.report.omittedByReason["missing-member"]).toBe(1);
          expect(batch.report.polygonsEmitted).toBe(0);
        }),
        propertyConfig("detailed-osm-map-and-road-geometry Property 3"),
      );
    });

    // Feature: detailed-osm-map-and-road-geometry, Property 3
    it("omits the whole relation when a node coordinate is missing", () => {
      fc.assert(
        fc.property(fixtureSpecArbitrary, fc.nat(), (spec, pick) => {
          const fixture = buildFixture(spec);
          const nodeIds = [...fixture.nodeCoords.keys()].sort((a, b) => a - b);
          const removed = nodeIds[pick % nodeIds.length]!;
          const result = assembleMultipolygon(fixture.relation, {
            wayRefs: fixture.lookups.wayRefs,
            nodeCoordinate: (id) => (id === removed ? undefined : fixture.nodeCoords.get(id)),
          });
          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.reason).toBe("missing-node");
          expect(result.diagnostics.missingNodeIds).toEqual([removed]);
        }),
        propertyConfig("detailed-osm-map-and-road-geometry Property 3"),
      );
    });

    // Feature: detailed-osm-map-and-road-geometry, Property 3
    it("omits the whole relation when a ring cannot close", () => {
      fc.assert(
        fc.property(fixtureSpecArbitrary, fc.nat(), (spec, pick) => {
          const fixture = buildFixture(spec);
          // Drop one member way of a ring that is split over several ways.
          const splitRings = fixture.polygons
            .flatMap((p) => [p.outer, ...p.holes])
            .filter((ring) => ring.wayIds.length >= 2);
          fc.pre(splitRings.length > 0);
          const ring = splitRings[pick % splitRings.length]!;
          const dropped = ring.wayIds[pick % ring.wayIds.length]!;
          const relation: MultipolygonRelationInput = {
            id: fixture.relation.id,
            members: fixture.relation.members.filter((m) => !(m.type === "way" && m.ref === dropped)),
          };
          const result = assembleMultipolygon(relation, fixture.lookups);
          expect(result.ok).toBe(false);
          if (result.ok) return;
          // Removing the only outer's ways entirely is impossible here (>= 2 ways, one dropped).
          expect(result.reason).toBe("unclosed-ring");
          expect(result.diagnostics.unclosedPieceCount).toBeGreaterThanOrEqual(1);
          expect(result.diagnostics.unclosedWayIds).toEqual(sorted(ring.wayIds.filter((id) => id !== dropped)));
        }),
        propertyConfig("detailed-osm-map-and-road-geometry Property 3"),
      );
    });

    // Feature: detailed-osm-map-and-road-geometry, Property 3
    it("omits the whole relation when an inner ring belongs to no outer ring", () => {
      fc.assert(
        fc.property(fixtureSpecArbitrary, (spec) => {
          const fixture = buildFixture(spec);
          // A small closed way far from every outer rectangle.
          const coords = new Map(fixture.nodeCoords);
          const corners: LatLon[] = [
            [10, 10],
            [10, 10.01],
            [10.01, 10.01],
            [10.01, 10],
          ];
          const ids = corners.map((corner, i) => {
            coords.set(9_000 + i, corner);
            return 9_000 + i;
          });
          const orphanWay = 99_999;
          const wayRefs = new Map(fixture.wayRefs);
          wayRefs.set(orphanWay, [...ids, ids[0]!]);
          const relation: MultipolygonRelationInput = {
            id: fixture.relation.id,
            members: [...fixture.relation.members, { type: "way", ref: orphanWay, role: "inner" }],
          };
          const result = assembleMultipolygon(relation, {
            wayRefs: (id) => wayRefs.get(id),
            nodeCoordinate: (id) => coords.get(id),
          });
          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.reason).toBe("orphan-inner");
        }),
        propertyConfig("detailed-osm-map-and-road-geometry Property 3"),
      );
    });

    it("omits a relation without outer members, and one whose inner ring lies in two outer rings", () => {
      const square = (id: number, lo: number, hi: number): [number[], LatLon[]] => [
        [id, id + 1, id + 2, id + 3, id],
        [
          [lo, lo],
          [lo, hi],
          [hi, hi],
          [hi, lo],
        ],
      ];
      const nodeCoords = new Map<number, LatLon>();
      const wayRefs = new Map<number, readonly number[]>();
      // Way 1: outer 0..10. Way 2: outer 1..9 (nested). Way 3: inner 4..5 inside both.
      for (const [wayId, nodeBase, lo, hi] of [
        [1, 10, 0, 10],
        [2, 20, 1, 9],
        [3, 30, 4, 5],
      ] as const) {
        const [refs, corners] = square(nodeBase, lo, hi);
        wayRefs.set(wayId, refs);
        corners.forEach((corner, i) => nodeCoords.set(nodeBase + i, corner));
      }
      const lookups: MultipolygonLookups = {
        wayRefs: (id) => wayRefs.get(id),
        nodeCoordinate: (id) => nodeCoords.get(id),
      };

      const ambiguous = assembleMultipolygon(
        {
          id: 5,
          members: [
            { type: "way", ref: 1, role: "outer" },
            { type: "way", ref: 2, role: "outer" },
            { type: "way", ref: 3, role: "inner" },
          ],
        },
        lookups,
      );
      expect(ambiguous.ok).toBe(false);
      if (!ambiguous.ok) expect(ambiguous.reason).toBe("ambiguous-inner");

      const noOuter = assembleMultipolygon({ id: 6, members: [{ type: "way", ref: 3, role: "inner" }] }, lookups);
      expect(noOuter.ok).toBe(false);
      if (!noOuter.ok) expect(noOuter.reason).toBe("no-outer-members");

      const batch = assembleMultipolygons(
        [
          { id: 6, members: [{ type: "way", ref: 3, role: "inner" }] },
          { id: 5, members: [{ type: "way", ref: 1, role: "outer" }, { type: "way", ref: 3, role: "inner" }] },
        ],
        lookups,
      );
      expect(batch.assembled.map((r) => r.relationId)).toEqual([5]);
      expect(batch.report.omittedRelationIds).toEqual([6]);
      expect(batch.report.omittedByReason["no-outer-members"]).toBe(1);
    });
  });
});
