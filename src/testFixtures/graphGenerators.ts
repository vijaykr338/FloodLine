/**
 * fast-check generators for bounded, valid, in-memory graph fixtures.
 *
 * Property tests use these instead of hydrating the production bundle, so
 * every fixture is small (at most 25 intersections, 80 roads, 12 gauges by
 * default). Generated graphs deliberately include:
 *
 * - isolated intersections and several disconnected components;
 * - cycles, 2-cycles (reverse roads), and parallel roads with distinct ordinals;
 * - zero-length roads and equal-cost alternative routes (diamonds, integer lengths);
 * - gauges with shared linked intersections, unsorted record order, and
 *   `hwm_count` values that can all be zero;
 * - unsorted ids so that no code can depend on record order.
 *
 * Also provided: gauge-impact permutations (Property 7), coordinate mutations
 * (Property 11), and contract mutations (Property 10).
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import * as fc from "fast-check";

import { GRAPH_CONTRACT, ROAD_STATUSES } from "../data/graphContract";
import type { GraphContract, GraphScalarType } from "../data/graphContract";
import type {
  CoordinateBounds,
  FloodGaugeRecord,
  FloodLinkRecord,
  GraphCounts,
  GraphInventory,
  GraphSnapshot,
  HwmId,
  IntersectionId,
  IntersectionRecord,
  RoadRecord,
  RoadStatus,
} from "../data/graphTypes";

/** Upper bounds for generated fixtures. Options can lower but never raise them. */
export const FIXTURE_LIMITS = {
  maxIntersections: 25,
  maxRoads: 80,
  maxGauges: 12,
} as const;

export interface GraphFixtureOptions {
  /** Default 1. Clamped to `[1, maxIntersections]`. */
  readonly minIntersections?: number;
  /** Default and ceiling: `FIXTURE_LIMITS.maxIntersections`. */
  readonly maxIntersections?: number;
  /** Default and ceiling: `FIXTURE_LIMITS.maxRoads`. */
  readonly maxRoads?: number;
  /** Default and ceiling: `FIXTURE_LIMITS.maxGauges`. */
  readonly maxGauges?: number;
  /** Default false: the audited graph is not known to contain self-loop roads. */
  readonly allowSelfLoops?: boolean;
  /**
   * `"audited"` (default) gives every gauge `affected_count = 1`, as in the
   * audited graph. `"varied"` draws 0..5 (mostly 1) so tests can check that
   * `affected_count` is shown as source data and never used as impact.
   */
  readonly affectedCount?: "audited" | "varied";
  /**
   * Default false: `is_flooded` is a fair coin and `hwm_count` is 0..4, so
   * about half the intersections flood at any positive severity. True gives
   * few exposed intersections (see `sparseNodeAttrsArb`), so scenarios leave
   * larger active networks.
   */
  readonly sparseExposure?: boolean;
}

// ---------------------------------------------------------------------------
// Inventory and snapshot builders
// ---------------------------------------------------------------------------

/** True when both values are finite numbers inside WGS84 latitude/longitude limits. */
export function isRenderableCoordinate(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === "number" &&
    typeof lon === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180
  );
}

/**
 * Computes the inventory of a record set. Intersections without a renderable
 * coordinate are ignored for the bounds; with none, the audited bounds are used.
 */
export function computeInventory(
  intersections: readonly IntersectionRecord[],
  gauges: readonly FloodGaugeRecord[],
  roads: readonly RoadRecord[],
  floods: readonly FloodLinkRecord[],
): GraphInventory {
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const node of intersections) {
    if (!isRenderableCoordinate(node.lat, node.lon)) continue;
    minLat = Math.min(minLat, node.lat);
    maxLat = Math.max(maxLat, node.lat);
    minLon = Math.min(minLon, node.lon);
    maxLon = Math.max(maxLon, node.lon);
  }
  const coordinateBounds: CoordinateBounds =
    minLat === Infinity
      ? { ...GRAPH_CONTRACT.coordinateBounds }
      : { minLat, maxLat, minLon, maxLon };
  return {
    intersections: intersections.length,
    gauges: gauges.length,
    roads: roads.length,
    floods: floods.length,
    coordinateBounds,
    componentCount: new Set(intersections.map((node) => node.component_id)).size,
  };
}

export interface GraphSnapshotParts {
  readonly intersections: readonly IntersectionRecord[];
  readonly gauges: readonly FloodGaugeRecord[];
  readonly roads: readonly RoadRecord[];
  readonly floods: readonly FloodLinkRecord[];
}

/** Fixture builder: wraps records in a `GraphSnapshot` whose inventory matches them. */
export function buildGraphSnapshot(parts: GraphSnapshotParts): GraphSnapshot {
  return {
    intersections: parts.intersections,
    gauges: parts.gauges,
    roads: parts.roads,
    floods: parts.floods,
    inventory: computeInventory(parts.intersections, parts.gauges, parts.roads, parts.floods),
  };
}

export function makeIntersection(
  id: IntersectionId,
  overrides: Partial<Omit<IntersectionRecord, "kind" | "id">> = {},
): IntersectionRecord {
  return {
    kind: "Intersection",
    id,
    lat: 35.5,
    lon: -82.5,
    component_id: 0,
    is_flooded: false,
    is_lcc: true,
    hwm_count: 0,
    ...overrides,
  };
}

export function makeRoad(
  ordinal: number,
  fromId: IntersectionId,
  toId: IntersectionId,
  length_m: number,
  status: RoadStatus = "dry",
): RoadRecord {
  return { kind: "ROAD", ordinal, fromId, toId, length_m, status };
}

export function makeGauge(hwm_id: HwmId, affected_count = 1): FloodGaugeRecord {
  return { kind: "FloodGauge", hwm_id, affected_count };
}

export function makeFloodLink(hwm_id: HwmId, intersectionId: IntersectionId): FloodLinkRecord {
  return { kind: "FLOODS", hwm_id, intersectionId };
}

/**
 * A `GraphContract` that a fixture satisfies exactly: same labels, types, and
 * property schema as the audited contract, with counts, bounds, and audited
 * measurements taken from the fixture. The production contract's counts only
 * describe the full bundle, so fixture validation tests need this.
 */
export function contractForSnapshot(snapshot: GraphSnapshot): GraphContract {
  const { intersections, gauges, roads, floods, inventory } = snapshot;
  const componentIds = intersections.map((node) => node.component_id);
  const intersectionIds = intersections.map((node) => node.id);
  const hwmIds = gauges.map((gauge) => gauge.hwm_id);
  const lengths = roads.map((road) => road.length_m);
  const statusCounts: Record<RoadStatus, number> = { dry: 0, frontier: 0, submerged: 0 };
  for (const road of roads) statusCounts[road.status] += 1;
  const range = (values: readonly number[]) =>
    values.length === 0
      ? { min: 0, max: 0 }
      : { min: Math.min(...values), max: Math.max(...values) };
  return {
    ...GRAPH_CONTRACT,
    counts: {
      intersections: inventory.intersections,
      gauges: inventory.gauges,
      roads: inventory.roads,
      floods: inventory.floods,
    },
    coordinateBounds: inventory.coordinateBounds,
    componentSummary: {
      verifiedComponentCount: inventory.componentCount,
      componentIdRange: range(componentIds),
    },
    audited: {
      floodedIntersections: intersections.filter((node) => node.is_flooded).length,
      lccIntersections: intersections.filter((node) => node.is_lcc).length,
      intersectionsLinkedByFloods: new Set(floods.map((link) => link.intersectionId)).size,
      intersectionIdRange: range(intersectionIds),
      hwmIdRange: range(hwmIds),
      gaugeAffectedCount: gauges[0]?.affected_count ?? GRAPH_CONTRACT.audited.gaugeAffectedCount,
      roadStatusCounts: statusCounts,
      roadLengthRangeM: range(lengths),
    },
  };
}

// ---------------------------------------------------------------------------
// Primitive arbitraries
// ---------------------------------------------------------------------------

const clampInt = (value: number, lo: number, hi: number): number =>
  Math.min(hi, Math.max(lo, Math.trunc(value)));

const bounds = GRAPH_CONTRACT.coordinateBounds;

/** Ids spread over the audited range (169,450,910 .. 14,412,909,171). Shrinks toward the low end. */
const intersectionIdArb: fc.Arbitrary<IntersectionId> = fc
  .integer({ min: 0, max: 2_000_000_000 })
  .map((n) => GRAPH_CONTRACT.audited.intersectionIdRange.min + n * 7);

const hwmIdArb: fc.Arbitrary<HwmId> = fc.integer({
  min: GRAPH_CONTRACT.audited.hwmIdRange.min,
  max: GRAPH_CONTRACT.audited.hwmIdRange.max,
});

/** Road length in meters: zero-length, small integers (equal-cost ties), or arbitrary audited-range floats. */
export const roadLengthArbitrary: fc.Arbitrary<number> = fc.oneof(
  { weight: 2, arbitrary: fc.constant(0) },
  { weight: 4, arbitrary: fc.integer({ min: 1, max: 6 }) },
  {
    weight: 3,
    arbitrary: fc
      .double({
        min: 0,
        max: GRAPH_CONTRACT.audited.roadLengthRangeM.max,
        noNaN: true,
        noDefaultInfinity: true,
      })
      .map((value) => Math.abs(value)),
  },
);

export const roadStatusArbitrary: fc.Arbitrary<RoadStatus> = fc.oneof(
  { weight: 6, arbitrary: fc.constant<RoadStatus>("dry") },
  { weight: 2, arbitrary: fc.constant<RoadStatus>("frontier") },
  { weight: 2, arbitrary: fc.constant<RoadStatus>("submerged") },
);

const coordinateArbs = {
  lat: fc.double({ min: bounds.minLat, max: bounds.maxLat, noNaN: true, noDefaultInfinity: true }),
  lon: fc.double({ min: bounds.minLon, max: bounds.maxLon, noNaN: true, noDefaultInfinity: true }),
};

const nodeAttrsArb = fc.record({
  ...coordinateArbs,
  isFlooded: fc.boolean(),
  // Small range so that all-equal and all-zero hwm_count graphs occur often.
  hwmCount: fc.integer({ min: 0, max: 4 }),
});

/**
 * Few audited exposure sources: about one intersection in eight is
 * `is_flooded` and most have `hwm_count` 0. With the default mixed attributes
 * half the intersections are flooded at any positive severity, which leaves
 * only tiny active networks; this keeps larger active networks so connectivity
 * and isolation tests meet non-trivial reach sets.
 */
const sparseNodeAttrsArb = fc.record({
  ...coordinateArbs,
  isFlooded: fc.integer({ min: 0, max: 7 }).map((n) => n === 0),
  hwmCount: fc.oneof({ weight: 6, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: 4 }) }),
});

type RoadSpec =
  | { kind: "random"; groupRaw: number; fromRaw: number; toRaw: number; length: number; status: RoadStatus }
  | { kind: "parallel"; sourceRaw: number; length: number; status: RoadStatus }
  | { kind: "reverse"; sourceRaw: number; length: number; status: RoadStatus }
  | {
      kind: "diamond";
      groupRaw: number;
      aRaw: number;
      m1Raw: number;
      m2Raw: number;
      bRaw: number;
      length: number;
      status: RoadStatus;
    };

const rawArb = fc.nat(10_000);

const roadSpecArb: fc.Arbitrary<RoadSpec> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("random" as const),
      groupRaw: rawArb,
      fromRaw: rawArb,
      toRaw: rawArb,
      length: roadLengthArbitrary,
      status: roadStatusArbitrary,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("parallel" as const),
      sourceRaw: rawArb,
      length: roadLengthArbitrary,
      status: roadStatusArbitrary,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("reverse" as const),
      sourceRaw: rawArb,
      length: roadLengthArbitrary,
      status: roadStatusArbitrary,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("diamond" as const),
      groupRaw: rawArb,
      aRaw: rawArb,
      m1Raw: rawArb,
      m2Raw: rawArb,
      bRaw: rawArb,
      length: roadLengthArbitrary,
      status: roadStatusArbitrary,
    }),
  },
);

// ---------------------------------------------------------------------------
// Snapshot generator
// ---------------------------------------------------------------------------

interface DraftRoad {
  readonly fromId: IntersectionId;
  readonly toId: IntersectionId;
  readonly length_m: number;
  readonly status: RoadStatus;
}

/** Weak-component label (0-based, by first appearance in `ids`) for every id. */
function weakComponentLabels(
  ids: readonly IntersectionId[],
  roads: readonly DraftRoad[],
): Map<IntersectionId, number> {
  const parent = new Map<IntersectionId, IntersectionId>(ids.map((id) => [id, id]));
  const find = (id: IntersectionId): IntersectionId => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) as IntersectionId;
    let cursor = id;
    while (parent.get(cursor) !== root) {
      const next = parent.get(cursor) as IntersectionId;
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  };
  for (const road of roads) {
    const a = find(road.fromId);
    const b = find(road.toId);
    if (a !== b) parent.set(a, b);
  }
  const labelByRoot = new Map<IntersectionId, number>();
  const labels = new Map<IntersectionId, number>();
  for (const id of ids) {
    const root = find(id);
    if (!labelByRoot.has(root)) labelByRoot.set(root, labelByRoot.size);
    labels.set(id, labelByRoot.get(root) as number);
  }
  return labels;
}

interface RawGraph {
  readonly ids: readonly IntersectionId[];
  readonly nodeAttrs: readonly {
    lat: number;
    lon: number;
    isFlooded: boolean;
    hwmCount: number;
  }[];
  readonly groupCount: number;
  readonly roadBudget: number;
  readonly roadSpecs: readonly RoadSpec[];
  readonly gaugeSpecs: readonly { hwm_id: HwmId; targetRaw: number; affected: number }[];
}

function assembleSnapshot(raw: RawGraph, allowSelfLoops: boolean): GraphSnapshot {
  const { ids, groupCount } = raw;
  const groups: IntersectionId[][] = Array.from({ length: groupCount }, () => []);
  ids.forEach((id, index) => groups[index % groupCount]?.push(id));
  const pick = (groupRaw: number, valueRaw: number): IntersectionId => {
    const members = groups[groupRaw % groupCount] as IntersectionId[];
    return members[valueRaw % members.length] as IntersectionId;
  };

  const drafts: DraftRoad[] = [];
  const push = (fromId: number, toId: number, length_m: number, status: RoadStatus): void => {
    if (drafts.length >= raw.roadBudget) return;
    if (!allowSelfLoops && fromId === toId) return;
    drafts.push({ fromId, toId, length_m, status });
  };

  for (const spec of raw.roadSpecs) {
    if (drafts.length >= raw.roadBudget) break;
    if (spec.kind === "random") {
      push(
        pick(spec.groupRaw, spec.fromRaw),
        pick(spec.groupRaw, spec.toRaw),
        spec.length,
        spec.status,
      );
    } else if (spec.kind === "parallel" || spec.kind === "reverse") {
      const source = drafts[spec.sourceRaw % Math.max(drafts.length, 1)];
      if (source === undefined) continue;
      if (spec.kind === "parallel") push(source.fromId, source.toId, spec.length, spec.status);
      else push(source.toId, source.fromId, spec.length, spec.status);
    } else {
      // Two distinct two-hop routes a -> b with identical total cost.
      const a = pick(spec.groupRaw, spec.aRaw);
      const m1 = pick(spec.groupRaw, spec.m1Raw);
      const m2 = pick(spec.groupRaw, spec.m2Raw);
      const b = pick(spec.groupRaw, spec.bRaw);
      push(a, m1, spec.length, spec.status);
      push(m1, b, spec.length, spec.status);
      push(a, m2, spec.length, spec.status);
      push(m2, b, spec.length, spec.status);
    }
  }

  return snapshotFromDrafts(ids, raw.nodeAttrs, drafts, raw.gaugeSpecs);
}

/**
 * Turns drafted roads (ordinals are the array indices) and per-node attributes
 * into a valid snapshot: `component_id` is the weak-component label, `is_lcc`
 * marks the largest component, and every gauge gets exactly one FLOODS link.
 */
function snapshotFromDrafts(
  ids: readonly IntersectionId[],
  nodeAttrs: RawGraph["nodeAttrs"],
  drafts: readonly DraftRoad[],
  gaugeSpecs: RawGraph["gaugeSpecs"],
): GraphSnapshot {
  const labels = weakComponentLabels(ids, drafts);
  const sizes = new Map<number, number>();
  for (const label of labels.values()) sizes.set(label, (sizes.get(label) ?? 0) + 1);
  let largestLabel = 0;
  let largestSize = -1;
  for (const [label, size] of sizes) {
    if (size > largestSize) {
      largestLabel = label;
      largestSize = size;
    }
  }

  const intersections: IntersectionRecord[] = ids.map((id, index) => {
    const attrs = nodeAttrs[index] as RawGraph["nodeAttrs"][number];
    const label = labels.get(id) as number;
    return {
      kind: "Intersection",
      id,
      lat: attrs.lat,
      lon: attrs.lon,
      component_id: label,
      is_flooded: attrs.isFlooded,
      is_lcc: label === largestLabel,
      hwm_count: attrs.hwmCount,
    };
  });
  const roads: RoadRecord[] = drafts.map((draft, ordinal) => ({ kind: "ROAD", ordinal, ...draft }));
  const gauges: FloodGaugeRecord[] = gaugeSpecs.map((spec) => ({
    kind: "FloodGauge",
    hwm_id: spec.hwm_id,
    affected_count: spec.affected,
  }));
  const floods: FloodLinkRecord[] = gaugeSpecs.map((spec) => ({
    kind: "FLOODS",
    hwm_id: spec.hwm_id,
    intersectionId: ids[spec.targetRaw % ids.length] as IntersectionId,
  }));

  return buildGraphSnapshot({ intersections, gauges, roads, floods });
}

/**
 * Bounded valid graph. `component_id` is the 0-based weak-component label of
 * the full road graph and `is_lcc` marks the largest one; every gauge has
 * exactly one `FLOODS` link; road ordinals are `0..n-1`.
 */
export function graphSnapshotArbitrary(options: GraphFixtureOptions = {}): fc.Arbitrary<GraphSnapshot> {
  const maxN = clampInt(options.maxIntersections ?? FIXTURE_LIMITS.maxIntersections, 1, FIXTURE_LIMITS.maxIntersections);
  const minN = clampInt(options.minIntersections ?? 1, 1, maxN);
  const maxR = clampInt(options.maxRoads ?? FIXTURE_LIMITS.maxRoads, 0, FIXTURE_LIMITS.maxRoads);
  const maxG = clampInt(options.maxGauges ?? FIXTURE_LIMITS.maxGauges, 0, FIXTURE_LIMITS.maxGauges);
  const allowSelfLoops = options.allowSelfLoops ?? false;
  const affectedArb: fc.Arbitrary<number> =
    options.affectedCount === "varied"
      ? fc.oneof(
          { weight: 3, arbitrary: fc.constant(1) },
          { weight: 2, arbitrary: fc.integer({ min: 0, max: 5 }) },
        )
      : fc.constant(GRAPH_CONTRACT.audited.gaugeAffectedCount);

  return fc.integer({ min: minN, max: maxN }).chain((n) =>
    fc
      .record({
        ids: fc.uniqueArray(intersectionIdArb, { minLength: n, maxLength: n }),
        nodeAttrs: fc.array(options.sparseExposure === true ? sparseNodeAttrsArb : nodeAttrsArb, {
          minLength: n,
          maxLength: n,
        }),
        groupCount: fc.integer({ min: 1, max: Math.min(4, n) }),
        // Half the graphs are sparse (about one road per node) to leave isolated nodes.
        roadBudget: fc.oneof(
          fc.integer({ min: 0, max: Math.min(n, maxR) }),
          fc.integer({ min: 0, max: maxR }),
        ),
        roadSpecs: fc.array(roadSpecArb, { maxLength: maxR }),
        gaugeSpecs: fc.uniqueArray(
          fc.record({ hwm_id: hwmIdArb, targetRaw: rawArb, affected: affectedArb }),
          { selector: (spec) => spec.hwm_id, maxLength: maxG },
        ),
      })
      .map((raw) => assembleSnapshot(raw, allowSelfLoops)),
  );
}

export interface GraphWithEndpoints {
  readonly graph: GraphSnapshot;
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
}

/** A valid graph plus two intersection ids from it. Origin may equal destination. */
export function graphWithEndpointsArbitrary(
  options: GraphFixtureOptions = {},
): fc.Arbitrary<GraphWithEndpoints> {
  return graphSnapshotArbitrary(options).chain((graph) => {
    const ids = graph.intersections.map((node) => node.id);
    return fc
      .tuple(fc.constantFrom(...ids), fc.constantFrom(...ids))
      .map(([originId, destinationId]) => ({ graph, originId, destinationId }));
  });
}

// ---------------------------------------------------------------------------
// Gauge impact records and permutations (Property 7, 12)
// ---------------------------------------------------------------------------

/** Simulated one-hop impact for one gauge, before ranking. */
export interface GaugeImpactRecord {
  readonly hwm_id: HwmId;
  readonly intersectionId: IntersectionId;
  readonly affected_count: number;
  readonly floodedRoadLengthM: number;
  readonly floodedRoadCount: number;
  readonly linkedIntersectionHwmCount: number;
}

const tiedMetricArb = (small: fc.Arbitrary<number>, wide: fc.Arbitrary<number>) =>
  fc.oneof({ weight: 3, arbitrary: small }, { weight: 1, arbitrary: wide });

/**
 * Gauge impact records with unique `hwm_id`s and metric values drawn from
 * tiny sets, so complete and partial ties are common. `affected_count` is
 * independent of the impact fields.
 */
export function gaugeImpactRecordsArbitrary(
  maxGauges: number = FIXTURE_LIMITS.maxGauges,
): fc.Arbitrary<GaugeImpactRecord[]> {
  const record = fc.record({
    hwm_id: hwmIdArb,
    intersectionId: intersectionIdArb,
    affected_count: fc.integer({ min: 0, max: 5 }),
    floodedRoadLengthM: tiedMetricArb(
      fc.constantFrom(0, 5, 12.5),
      fc.double({ min: 0, max: 5000, noNaN: true, noDefaultInfinity: true }).map(Math.abs),
    ),
    floodedRoadCount: tiedMetricArb(fc.constantFrom(0, 1, 2), fc.integer({ min: 0, max: 20 })),
    linkedIntersectionHwmCount: tiedMetricArb(fc.constantFrom(0, 1, 2), fc.integer({ min: 0, max: 20 })),
  });
  return fc.uniqueArray(record, {
    selector: (item) => item.hwm_id,
    maxLength: clampInt(maxGauges, 0, FIXTURE_LIMITS.maxGauges),
  });
}

export interface GaugeImpactPermutation {
  readonly records: readonly GaugeImpactRecord[];
  /** The same records in a different random order. */
  readonly permuted: readonly GaugeImpactRecord[];
}

export function gaugeImpactPermutationArbitrary(
  maxGauges: number = FIXTURE_LIMITS.maxGauges,
): fc.Arbitrary<GaugeImpactPermutation> {
  return gaugeImpactRecordsArbitrary(maxGauges).chain((records) =>
    fc
      .shuffledSubarray(records, { minLength: records.length, maxLength: records.length })
      .map((permuted) => ({ records, permuted })),
  );
}

// ---------------------------------------------------------------------------
// Coordinate mutations (Property 11)
// ---------------------------------------------------------------------------

export type InvalidCoordinateKind =
  | "nan"
  | "infinity"
  | "negative-infinity"
  | "null"
  | "undefined"
  | "out-of-range";

export interface CoordinateMutationResult {
  /** Graph in which `invalidIntersectionIds` have an invalid lat and/or lon. */
  readonly snapshot: GraphSnapshot;
  readonly invalidIntersectionIds: readonly IntersectionId[];
  readonly validIntersectionIds: readonly IntersectionId[];
}

const coordinateMutationArb = fc.oneof(
  { weight: 3, arbitrary: fc.constant(null) },
  {
    weight: 2,
    arbitrary: fc.record({
      axis: fc.constantFrom("lat" as const, "lon" as const, "both" as const),
      kind: fc.constantFrom<InvalidCoordinateKind>(
        "nan",
        "infinity",
        "negative-infinity",
        "null",
        "undefined",
        "out-of-range",
      ),
    }),
  },
);

function invalidCoordinateValue(kind: InvalidCoordinateKind, axis: "lat" | "lon"): number {
  switch (kind) {
    case "nan":
      return Number.NaN;
    case "infinity":
      return Number.POSITIVE_INFINITY;
    case "negative-infinity":
      return Number.NEGATIVE_INFINITY;
    // Missing coordinates as they would appear from a malformed asset.
    case "null":
      return null as unknown as number;
    case "undefined":
      return undefined as unknown as number;
    case "out-of-range":
      return axis === "lat" ? 91.5 : -181.25;
  }
}

/**
 * Valid graph where a random subset of intersections gets a missing,
 * non-finite, or out-of-range coordinate. The expected omission count is
 * `invalidIntersectionIds.length`; `isRenderableCoordinate` is the oracle.
 */
export function coordinateMutationArbitrary(
  options: GraphFixtureOptions = {},
): fc.Arbitrary<CoordinateMutationResult> {
  return withInvalidCoordinates(graphSnapshotArbitrary(options));
}

/** `coordinateMutationArbitrary` applied to any snapshot generator (for example the multigraph one). */
export function withInvalidCoordinates(
  source: fc.Arbitrary<GraphSnapshot>,
): fc.Arbitrary<CoordinateMutationResult> {
  return source.chain((base) =>
    fc
      .array(coordinateMutationArb, {
        minLength: base.intersections.length,
        maxLength: base.intersections.length,
      })
      .map((mutations) => {
        const invalid: IntersectionId[] = [];
        const valid: IntersectionId[] = [];
        const intersections = base.intersections.map((node, index): IntersectionRecord => {
          const mutation = mutations[index];
          if (mutation === null || mutation === undefined) {
            valid.push(node.id);
            return node;
          }
          invalid.push(node.id);
          return {
            ...node,
            lat: mutation.axis === "lon" ? node.lat : invalidCoordinateValue(mutation.kind, "lat"),
            lon: mutation.axis === "lat" ? node.lon : invalidCoordinateValue(mutation.kind, "lon"),
          };
        });
        return {
          snapshot: buildGraphSnapshot({
            intersections,
            gauges: base.gauges,
            roads: base.roads,
            floods: base.floods,
          }),
          invalidIntersectionIds: invalid,
          validIntersectionIds: valid,
        };
      }),
  );
}

// ---------------------------------------------------------------------------
// Contract mutations (Property 10)
// ---------------------------------------------------------------------------

/** Mutable description of what a graph reports about its own schema. */
export interface ObservedGraphDescription {
  labels: string[];
  relationshipTypes: string[];
  counts: { intersections: number; gauges: number; roads: number; floods: number };
  intersectionProperties: Record<string, string>;
  gaugeProperties: Record<string, string>;
  roadProperties: Record<string, string>;
  floodProperties: Record<string, string>;
}

export type ContractMutationKind =
  | "label"
  | "relationshipType"
  | "propertyName"
  | "propertyType"
  | "floodProperty"
  | "count";

export interface ContractMutation {
  readonly kind: ContractMutationKind;
  /**
   * Dotted contract path a mismatch should mention, in the style of
   * `ContractMismatch.path` (for example `counts.roads` or `roadProperties.status`).
   * For `label` and `relationshipType`, the path is `labels.<original name>` /
   * `relationshipTypes.<original name>` (the required name that went missing;
   * the replacement name is also reported, at `labels.<replacement>`).
   * `propertyName` and `propertyType` use `<group>.<original property name>`;
   * `floodProperty` uses `floodProperties.<added name>`; `count` uses
   * `counts.<field>`. `compareInventoryToContract` in
   * `src/data/contractValidator.ts` produces exactly these paths.
   */
  readonly expectedPath: string;
  /** The expected (contract) value at that path, when it is a scalar. */
  readonly expected: string | number | null;
  /** The mutated value now observed, when it is a scalar. */
  readonly observed: string | number | null;
  readonly description: string;
}

export interface MutatedContractCase {
  /** Starts as an exact copy of the base contract, then has exactly one mutation applied. */
  readonly observed: ObservedGraphDescription;
  readonly mutation: ContractMutation;
}

const SCALAR_TYPES: readonly GraphScalarType[] = ["Integer", "Float", "Boolean", "String"];
const PROPERTY_ENTITIES = [
  ["intersectionProperties", "Intersection"],
  ["gaugeProperties", "FloodGauge"],
  ["roadProperties", "ROAD"],
] as const;

/** Exact (unmutated) description of a contract, as a fresh mutable object. */
export function describeContract(contract: GraphContract = GRAPH_CONTRACT): ObservedGraphDescription {
  return {
    labels: [...contract.labels],
    relationshipTypes: [...contract.relationshipTypes],
    counts: { ...contract.counts },
    intersectionProperties: { ...contract.intersectionProperties },
    gaugeProperties: { ...contract.gaugeProperties },
    roadProperties: { ...contract.roadProperties },
    floodProperties: { ...contract.floodProperties },
  };
}

function applyContractMutation(
  base: GraphContract,
  raw: { kind: ContractMutationKind; a: number; b: number; c: number },
): MutatedContractCase {
  const observed = describeContract(base);

  if (raw.kind === "label" || raw.kind === "relationshipType") {
    const key = raw.kind === "label" ? "labels" : "relationshipTypes";
    const list = observed[key];
    const index = raw.a % list.length;
    const original = list[index] as string;
    // Lowercasing, suffixing, or swapping case always changes the name.
    const replacements = [`${original}_`, original.toLowerCase(), `X${original}`];
    const replacement = replacements[raw.b % replacements.length] as string;
    list[index] = replacement;
    return {
      observed,
      mutation: {
        kind: raw.kind,
        expectedPath: `${key}.${original}`,
        expected: original,
        observed: replacement,
        description: `${key}[${index}] changed from ${original} to ${replacement}`,
      },
    };
  }

  if (raw.kind === "propertyName" || raw.kind === "propertyType") {
    const [pathKey, label] = PROPERTY_ENTITIES[raw.a % PROPERTY_ENTITIES.length] as (typeof PROPERTY_ENTITIES)[number];
    const properties = observed[pathKey];
    const names = Object.keys(properties);
    const name = names[raw.b % names.length] as string;
    const type = properties[name] as string;
    if (raw.kind === "propertyName") {
      const replacement = `${name}_renamed`;
      delete properties[name];
      properties[replacement] = type;
      return {
        observed,
        mutation: {
          kind: raw.kind,
          expectedPath: `${pathKey}.${name}`,
          expected: name,
          observed: replacement,
          description: `${label} property ${name} renamed to ${replacement}`,
        },
      };
    }
    const wrongTypes = SCALAR_TYPES.filter((candidate) => candidate !== type);
    const wrong = wrongTypes[raw.c % wrongTypes.length] as GraphScalarType;
    properties[name] = wrong;
    return {
      observed,
      mutation: {
        kind: raw.kind,
        expectedPath: `${pathKey}.${name}`,
        expected: type,
        observed: wrong,
        description: `${label}.${name} type changed from ${type} to ${wrong}`,
      },
    };
  }

  if (raw.kind === "floodProperty") {
    const name = ["weight", "since", "note"][raw.a % 3] as string;
    const type = SCALAR_TYPES[raw.b % SCALAR_TYPES.length] as GraphScalarType;
    observed.floodProperties[name] = type;
    return {
      observed,
      mutation: {
        kind: raw.kind,
        expectedPath: `floodProperties.${name}`,
        expected: null,
        observed: type,
        description: `FLOODS gained unexpected property ${name}: ${type}`,
      },
    };
  }

  const fields = Object.keys(observed.counts) as (keyof GraphCounts)[];
  const field = fields[raw.a % fields.length] as keyof GraphCounts;
  const original = observed.counts[field];
  const magnitude = 1 + (raw.b % 3);
  // Counts never go negative: step down only when there is room.
  const delta = raw.c % 2 === 0 && original >= magnitude ? -magnitude : magnitude;
  observed.counts[field] = original + delta;
  return {
    observed,
    mutation: {
      kind: "count",
      expectedPath: `counts.${field}`,
      expected: original,
      observed: original + delta,
      description: `${field} count changed from ${original} to ${original + delta}`,
    },
  };
}

/**
 * One single-field mutation of a contract's schema description: a changed
 * label, relationship type, property name, property type, an unexpected
 * `FLOODS` property, or an off-by-N entity count. Defaults to the audited
 * production contract; pass `contractForSnapshot(fixture)` to mutate a
 * fixture-sized contract.
 */
export function contractMutationArbitrary(
  base: GraphContract = GRAPH_CONTRACT,
): fc.Arbitrary<MutatedContractCase> {
  return fc
    .record({
      kind: fc.constantFrom<ContractMutationKind>(
        "label",
        "relationshipType",
        "propertyName",
        "propertyType",
        "floodProperty",
        "count",
      ),
      a: fc.nat(1000),
      b: fc.nat(1000),
      c: fc.nat(1000),
    })
    .map((raw) => applyContractMutation(base, raw));
}

/** Road statuses, re-exported so tests can iterate them without importing the contract. */
export const FIXTURE_ROAD_STATUSES: readonly RoadStatus[] = ROAD_STATUSES;

// ===========================================================================
// FloodLine stress-testing fixtures (floodline-stress-testing, task 1.2)
//
// Everything below is bounded and deterministic given the fast-check seed.
// Road ordinals are stable: they are the insertion indices 0..n-1 and travel
// with their record when records are permuted, so tests can key on them.
// ===========================================================================

/**
 * Default bounds for FloodLine fixtures. They stay small so the brute-force
 * articulation reference (`referenceArticulationAnalysis`) is cheap, and are
 * still capped by `FIXTURE_LIMITS`.
 */
export const FLOODLINE_FIXTURE_LIMITS = {
  maxIntersections: 12,
  maxRoads: 30,
  maxGauges: 4,
} as const;

// ---------------------------------------------------------------------------
// Safe and unsafe Intersection IDs
// ---------------------------------------------------------------------------

/** Intersection ids that are positive safe integers, spread over the audited range. */
export const safeIntersectionIdArbitrary: fc.Arbitrary<IntersectionId> = intersectionIdArb;

/** True for a positive safe integer: the only shape a stress mutation may accept as an id. */
export function isSafeIntersectionId(value: unknown): value is IntersectionId {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Values that must be rejected as Intersection ids (invalid, as opposed to valid-but-unknown). */
export const invalidIntersectionIdArbitrary: fc.Arbitrary<unknown> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.constantFrom<unknown>(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      1.5,
      2 ** 53,
      -(2 ** 53),
      "169450910",
      "",
      null,
      undefined,
      true,
      {},
      [],
    ),
  },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 1_000_000_000 }).map((n) => n + 0.5) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 1_000_000 }).map((n) => -n) },
);

/** A valid, safe id that is not in `ids` (for "unknown intersection" cases). */
export function absentIntersectionId(ids: readonly IntersectionId[]): IntersectionId {
  const present = new Set(ids);
  let candidate = ids.length === 0 ? GRAPH_CONTRACT.audited.intersectionIdRange.min : Math.max(...ids) + 1;
  while (present.has(candidate)) candidate += 1;
  return candidate;
}

// ---------------------------------------------------------------------------
// Bounded directed multigraph with self-loops and parallel roads
// ---------------------------------------------------------------------------

export interface MultigraphFixtureOptions {
  /** Default 1. */
  readonly minIntersections?: number;
  /** Default `FLOODLINE_FIXTURE_LIMITS.maxIntersections`; capped at `FIXTURE_LIMITS`. */
  readonly maxIntersections?: number;
  /** Default `FLOODLINE_FIXTURE_LIMITS.maxRoads`; capped at `FIXTURE_LIMITS`. */
  readonly maxRoads?: number;
  /** Default `FLOODLINE_FIXTURE_LIMITS.maxGauges`; capped at `FIXTURE_LIMITS`. */
  readonly maxGauges?: number;
  /** Default true: unlike `graphSnapshotArbitrary`, self-loops are drawn on purpose. */
  readonly allowSelfLoops?: boolean;
}

type MultigraphEdgeSpec =
  | { kind: "edge"; aRaw: number; bRaw: number; length: number; status: RoadStatus }
  | { kind: "selfLoop"; aRaw: number; length: number; status: RoadStatus }
  | { kind: "parallel"; sourceRaw: number; length: number; status: RoadStatus }
  | { kind: "reverse"; sourceRaw: number; length: number; status: RoadStatus };

const multigraphEdgeSpecArb: fc.Arbitrary<MultigraphEdgeSpec> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("edge" as const),
      aRaw: rawArb,
      bRaw: rawArb,
      length: roadLengthArbitrary,
      status: roadStatusArbitrary,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("selfLoop" as const),
      aRaw: rawArb,
      length: roadLengthArbitrary,
      status: roadStatusArbitrary,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("parallel" as const),
      sourceRaw: rawArb,
      length: roadLengthArbitrary,
      status: roadStatusArbitrary,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("reverse" as const),
      sourceRaw: rawArb,
      length: roadLengthArbitrary,
      status: roadStatusArbitrary,
    }),
  },
);

const gaugeSpecArb = fc.record({
  hwm_id: hwmIdArb,
  targetRaw: rawArb,
  affected: fc.constant(GRAPH_CONTRACT.audited.gaugeAffectedCount),
});

/**
 * Bounded directed multigraph: parallel roads with distinct ordinals, 2-cycles
 * (reverse roads), self-loops, zero-length and equal-length roads, and
 * possibly isolated nodes or several weak components. Ordinals are `0..n-1`
 * in insertion order.
 */
export function multigraphSnapshotArbitrary(
  options: MultigraphFixtureOptions = {},
): fc.Arbitrary<GraphSnapshot> {
  const maxN = clampInt(
    options.maxIntersections ?? FLOODLINE_FIXTURE_LIMITS.maxIntersections,
    1,
    FIXTURE_LIMITS.maxIntersections,
  );
  const minN = clampInt(options.minIntersections ?? 1, 1, maxN);
  const maxR = clampInt(options.maxRoads ?? FLOODLINE_FIXTURE_LIMITS.maxRoads, 0, FIXTURE_LIMITS.maxRoads);
  const maxG = clampInt(options.maxGauges ?? FLOODLINE_FIXTURE_LIMITS.maxGauges, 0, FIXTURE_LIMITS.maxGauges);
  const allowSelfLoops = options.allowSelfLoops ?? true;

  return fc.integer({ min: minN, max: maxN }).chain((n) =>
    fc
      .record({
        ids: fc.uniqueArray(intersectionIdArb, { minLength: n, maxLength: n }),
        nodeAttrs: fc.array(nodeAttrsArb, { minLength: n, maxLength: n }),
        edges: fc.array(multigraphEdgeSpecArb, { maxLength: maxR }),
        gaugeSpecs: fc.uniqueArray(gaugeSpecArb, { selector: (spec) => spec.hwm_id, maxLength: maxG }),
      })
      .map((raw) => {
        const drafts: DraftRoad[] = [];
        const push = (fromId: number, toId: number, length_m: number, status: RoadStatus): void => {
          if (drafts.length >= maxR) return;
          if (!allowSelfLoops && fromId === toId) return;
          drafts.push({ fromId, toId, length_m, status });
        };
        const nodeAt = (raw_: number): IntersectionId => raw.ids[raw_ % n] as IntersectionId;
        for (const edge of raw.edges) {
          if (edge.kind === "edge") push(nodeAt(edge.aRaw), nodeAt(edge.bRaw), edge.length, edge.status);
          else if (edge.kind === "selfLoop") push(nodeAt(edge.aRaw), nodeAt(edge.aRaw), edge.length, edge.status);
          else {
            const source = drafts[edge.sourceRaw % Math.max(drafts.length, 1)];
            if (source === undefined) continue;
            if (edge.kind === "parallel") push(source.fromId, source.toId, edge.length, edge.status);
            else push(source.toId, source.fromId, edge.length, edge.status);
          }
        }
        return snapshotFromDrafts(raw.ids, raw.nodeAttrs, drafts, raw.gaugeSpecs);
      }),
  );
}

// ---------------------------------------------------------------------------
// Disconnected components with isolated nodes
// ---------------------------------------------------------------------------

export interface DisconnectedComponentsFixture {
  readonly snapshot: GraphSnapshot;
  /**
   * Every weak component (isolated nodes are singleton components), members
   * ascending, ordered by smallest member. Always at least two.
   */
  readonly components: readonly (readonly IntersectionId[])[];
  /** Ids with no incident road other than possible self-loops. */
  readonly isolatedIds: readonly IntersectionId[];
}

const componentSpecArb = fc.record({
  size: fc.integer({ min: 1, max: 5 }),
  tree: fc.array(
    fc.record({
      parentRaw: rawArb,
      forward: fc.boolean(),
      length: roadLengthArbitrary,
      status: roadStatusArbitrary,
    }),
    { minLength: 4, maxLength: 4 },
  ),
  // Extra roads inside one component: cycles, parallels, and self-loops.
  extras: fc.array(
    fc.record({ aRaw: rawArb, bRaw: rawArb, length: roadLengthArbitrary, status: roadStatusArbitrary }),
    { maxLength: 4 },
  ),
});

/**
 * Two to four connected components of one to five nodes, plus zero to three
 * isolated nodes. At most 23 intersections.
 */
export function disconnectedComponentsArbitrary(): fc.Arbitrary<DisconnectedComponentsFixture> {
  return fc
    .record({
      specs: fc.array(componentSpecArb, { minLength: 2, maxLength: 4 }),
      isolatedCount: fc.integer({ min: 0, max: 3 }),
    })
    .chain(({ specs, isolatedCount }) => {
      const total = specs.reduce((sum, spec) => sum + spec.size, 0) + isolatedCount;
      return fc
        .record({
          ids: fc.uniqueArray(intersectionIdArb, { minLength: total, maxLength: total }),
          nodeAttrs: fc.array(nodeAttrsArb, { minLength: total, maxLength: total }),
          gaugeSpecs: fc.uniqueArray(gaugeSpecArb, { selector: (spec) => spec.hwm_id, maxLength: 2 }),
        })
        .map((raw): DisconnectedComponentsFixture => {
          const drafts: DraftRoad[] = [];
          const components: IntersectionId[][] = [];
          let offset = 0;
          for (const spec of specs) {
            const members = raw.ids.slice(offset, offset + spec.size);
            offset += spec.size;
            for (let index = 1; index < spec.size; index += 1) {
              const edge = spec.tree[index - 1] as (typeof spec.tree)[number];
              const parent = members[edge.parentRaw % index] as IntersectionId;
              const child = members[index] as IntersectionId;
              drafts.push({
                fromId: edge.forward ? parent : child,
                toId: edge.forward ? child : parent,
                length_m: edge.length,
                status: edge.status,
              });
            }
            for (const extra of spec.extras) {
              drafts.push({
                fromId: members[extra.aRaw % spec.size] as IntersectionId,
                toId: members[extra.bRaw % spec.size] as IntersectionId,
                length_m: extra.length,
                status: extra.status,
              });
            }
            components.push([...members].sort((a, b) => a - b));
          }
          const isolatedIds = raw.ids.slice(offset, offset + isolatedCount);
          for (const id of isolatedIds) components.push([id]);
          components.sort((a, b) => (a[0] as number) - (b[0] as number));
          const singletons = components.filter((members) => members.length === 1).map((members) => members[0] as number);
          const touched = new Set<IntersectionId>();
          for (const draft of drafts) {
            if (draft.fromId !== draft.toId) {
              touched.add(draft.fromId);
              touched.add(draft.toId);
            }
          }
          return {
            snapshot: snapshotFromDrafts(raw.ids, raw.nodeAttrs, drafts, raw.gaugeSpecs),
            components,
            isolatedIds: singletons.filter((id) => !touched.has(id)).sort((a, b) => a - b),
          };
        });
    });
}

// ---------------------------------------------------------------------------
// Equal-cost alternative routes
// ---------------------------------------------------------------------------

export interface EqualCostRouteFixture {
  readonly snapshot: GraphSnapshot;
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
  /** Total length of every shortest route. */
  readonly distanceM: number;
  /** Ordinals of the primary road of each hop, per branch (2 to 4 branches). */
  readonly branches: readonly (readonly number[])[];
  /** Ordinals of parallel duplicates (same endpoints and length as a primary road). */
  readonly duplicateOrdinals: readonly number[];
  /** Ordinal of a strictly longer direct road origin -> destination, or null. */
  readonly decoyOrdinal: number | null;
}

/**
 * Two to four branches origin -> ... -> destination of one to three dry hops,
 * all of identical total length (integer meters, so sums are exact), some
 * hops duplicated by an equal parallel road with a later ordinal, and an
 * optional strictly longer direct decoy road.
 */
export function equalCostRouteArbitrary(): fc.Arbitrary<EqualCostRouteFixture> {
  return fc
    .record({
      branchCount: fc.integer({ min: 2, max: 4 }),
      hops: fc.integer({ min: 1, max: 3 }),
      hopLength: fc.integer({ min: 1, max: 6 }),
      duplicates: fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
      decoy: fc.boolean(),
    })
    .chain((spec) => {
      const total = 2 + spec.branchCount * (spec.hops - 1);
      return fc
        .uniqueArray(intersectionIdArb, { minLength: total, maxLength: total })
        .map((ids): EqualCostRouteFixture => {
          const originId = ids[0] as IntersectionId;
          const destinationId = ids[1] as IntersectionId;
          const drafts: DraftRoad[] = [];
          const branches: number[][] = [];
          const duplicateOrdinals: number[] = [];
          const add = (fromId: number, toId: number, length_m: number): number => {
            drafts.push({ fromId, toId, length_m, status: "dry" });
            return drafts.length - 1;
          };
          for (let branch = 0; branch < spec.branchCount; branch += 1) {
            const path: IntersectionId[] = [originId];
            for (let step = 1; step < spec.hops; step += 1) {
              path.push(ids[2 + branch * (spec.hops - 1) + (step - 1)] as IntersectionId);
            }
            path.push(destinationId);
            const ordinals: number[] = [];
            for (let hop = 0; hop < spec.hops; hop += 1) {
              const from = path[hop] as IntersectionId;
              const to = path[hop + 1] as IntersectionId;
              ordinals.push(add(from, to, spec.hopLength));
              if (spec.duplicates[(branch * 3 + hop) % spec.duplicates.length] === true) {
                duplicateOrdinals.push(add(from, to, spec.hopLength));
              }
            }
            branches.push(ordinals);
          }
          const distanceM = spec.hops * spec.hopLength;
          const decoyOrdinal = spec.decoy ? add(originId, destinationId, distanceM + 1) : null;
          const nodeAttrs = ids.map((_, index) => ({
            lat: bounds.minLat + index * 1e-4,
            lon: bounds.minLon + index * 1e-4,
            isFlooded: false,
            hwmCount: 0,
          }));
          return {
            snapshot: snapshotFromDrafts(ids, nodeAttrs, drafts, []),
            originId,
            destinationId,
            distanceM,
            branches,
            duplicateOrdinals,
            decoyOrdinal,
          };
        });
    });
}

// ---------------------------------------------------------------------------
// Deterministic permutations
// ---------------------------------------------------------------------------

/** Small deterministic PRNG (mulberry32) so permutations never depend on `Math.random`. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A permutation of `0..length-1` fully determined by `seed` (Fisher-Yates). */
export function seededPermutation(length: number, seed: number): number[] {
  const order = Array.from({ length: Math.max(0, Math.trunc(length)) }, (_, index) => index);
  const next = mulberry32(seed);
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(next() * (index + 1));
    [order[index], order[swap]] = [order[swap] as number, order[index] as number];
  }
  return order;
}

/** `items` reordered by the seeded permutation. Never mutates `items`. */
export function permuteRecords<T>(items: readonly T[], seed: number): T[] {
  return seededPermutation(items.length, seed).map((index) => items[index] as T);
}

/**
 * Same graph with every record list reordered. Road ordinals, ids, and all
 * field values are untouched, so parallel roads keep their identity while
 * their input and adjacency insertion order change. The inventory is rebuilt
 * and equals the original.
 */
export function permuteSnapshotRecords(snapshot: GraphSnapshot, seed: number): GraphSnapshot {
  return buildGraphSnapshot({
    intersections: permuteRecords(snapshot.intersections, seed),
    gauges: permuteRecords(snapshot.gauges, seed + 1),
    roads: permuteRecords(snapshot.roads, seed + 2),
    floods: permuteRecords(snapshot.floods, seed + 3),
  });
}

/** Same graph with every record list reversed (a fixed worst-case reordering). */
export function reverseSnapshotRecordOrder(snapshot: GraphSnapshot): GraphSnapshot {
  return buildGraphSnapshot({
    intersections: [...snapshot.intersections].reverse(),
    gauges: [...snapshot.gauges].reverse(),
    roads: [...snapshot.roads].reverse(),
    floods: [...snapshot.floods].reverse(),
  });
}

export interface PermutedSnapshotCase {
  readonly original: GraphSnapshot;
  readonly permuted: GraphSnapshot;
  readonly reversed: GraphSnapshot;
  /** Seed that produced `permuted`; pass it to `permuteSnapshotRecords` to reproduce. */
  readonly seed: number;
}

/** A snapshot with a seeded shuffle and a reversal of its records (multigraph by default). */
export function permutedSnapshotArbitrary(
  source: fc.Arbitrary<GraphSnapshot> = multigraphSnapshotArbitrary(),
): fc.Arbitrary<PermutedSnapshotCase> {
  return fc.tuple(source, fc.integer({ min: 0, max: 2 ** 31 - 1 })).map(([original, seed]) => ({
    original,
    permuted: permuteSnapshotRecords(original, seed),
    reversed: reverseSnapshotRecordOrder(original),
    seed,
  }));
}

/** True when both snapshots hold the same roads under the same ordinals (order ignored). */
export function haveSameRoadIdentity(a: GraphSnapshot, b: GraphSnapshot): boolean {
  if (a.roads.length !== b.roads.length) return false;
  const byOrdinal = new Map<number, RoadRecord>(b.roads.map((road) => [road.ordinal, road]));
  return a.roads.every((road) => {
    const other = byOrdinal.get(road.ordinal);
    return (
      other !== undefined &&
      other.fromId === road.fromId &&
      other.toId === road.toId &&
      other.length_m === road.length_m &&
      other.status === road.status
    );
  });
}
