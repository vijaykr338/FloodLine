/**
 * Shared helpers for the property-based tests (Requirement 11.6).
 *
 * Contents
 * - `PROPERTY_RUNS` / `propertyConfig`: every correctness property runs at
 *   least 100 cases. Pass `propertyConfig(n)` as the second argument of
 *   `fc.assert`.
 * - `propertyComment` / `propertyTag`: the required traceability comment.
 * - `deepEqualStructural` and `approxEqual`: result comparison.
 * - Reference implementations that are deliberately simple and independent of
 *   the production analysis code: Bellman-Ford and brute-force shortest paths,
 *   BFS reachability, union-find weak components, gauge ranking order.
 * - `validateSnapshotFixture`: sanity check for generated fixtures.
 *
 * Convention for property tests
 *
 *     // Feature: flood-resilience-routing, Property 4: Flood-safe route and metric conservation
 *     it("...", () => {
 *       fc.assert(fc.property(arb, (x) => { ... }), propertyConfig(4));
 *     });
 *
 * The scenario overlay modules do not exist yet, so overlay inputs are typed
 * structurally (`ScenarioOverlayLike`) using the field names from design.md
 * (`nodeState`, `roadState`). A real `ScenarioOverlay` is assignable to it.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type * as fc from "fast-check";

import { ROAD_STATUSES } from "../../src/data/graphContract";
import type {
  GraphSnapshot,
  IntersectionId,
  RoadRecord,
  RoadStatus,
} from "../../src/data/graphTypes";
import { computeInventory, isRenderableCoordinate } from "../../src/testFixtures/graphGenerators";

// ---------------------------------------------------------------------------
// Property configuration and traceability comments
// ---------------------------------------------------------------------------

/** Minimum number of generated cases for every correctness property. */
export const PROPERTY_RUNS = 100;

export const FEATURE_NAME = "flood-resilience-routing";

/** Titles of Properties 1..13, exactly as in design.md. */
export const PROPERTY_TITLES = {
  1: "Scenario determinism",
  2: "Severity monotonicity",
  3: "Zero-severity reset boundary",
  4: "Flood-safe route and metric conservation",
  5: "Baseline shortest-path semantics",
  6: "Active component and fragmentation conservation",
  7: "Gauge ranking ordering and tie-breaking",
  8: "Clear Conditions reset idempotence",
  9: "Invalid-input preservation",
  10: "Contract mutation rejection",
  11: "Invalid-coordinate isolation",
  12: "Gauge source-data separation",
  13: "Isolation diagnosis reference behavior",
} as const;

export type PropertyNumber = keyof typeof PROPERTY_TITLES;

/** `Feature: flood-resilience-routing, Property N: <title>` (no comment marker). */
export function propertyTag(property: PropertyNumber): string {
  return `Feature: ${FEATURE_NAME}, Property ${property}: ${PROPERTY_TITLES[property]}`;
}

/** The required comment line: `// Feature: flood-resilience-routing, Property N: <title>`. */
export function propertyComment(property: PropertyNumber): string {
  return `// ${propertyTag(property)}`;
}

export interface PropertyConfigOverrides {
  /** Raised to `PROPERTY_RUNS` when lower; a property never runs fewer cases. */
  readonly numRuns?: number;
  /** Fixed seed for reproducing a reported failure. */
  readonly seed?: number;
}

/**
 * fast-check parameters for one correctness property. `property` is a
 * property number from design.md or a non-empty name for supporting checks.
 * `numRuns` is always at least `PROPERTY_RUNS`.
 */
export function propertyConfig<T = unknown>(
  property: PropertyNumber | string,
  overrides: PropertyConfigOverrides = {},
): fc.Parameters<T> {
  if (typeof property === "string" && property.trim() === "") {
    throw new Error("propertyConfig requires a property number or a non-empty name");
  }
  const requested = overrides.numRuns;
  const numRuns =
    requested !== undefined && Number.isFinite(requested)
      ? Math.max(PROPERTY_RUNS, Math.trunc(requested))
      : PROPERTY_RUNS;
  return overrides.seed === undefined ? { numRuns } : { numRuns, seed: overrides.seed };
}

// ---------------------------------------------------------------------------
// Equality helpers
// ---------------------------------------------------------------------------

/** Default relative/absolute tolerance for accumulated meters. */
export const DEFAULT_TOLERANCE = 1e-9;

/**
 * True when `|a - b| <= tol * max(1, |a|, |b|)`: absolute for small values,
 * relative for large ones. Non-finite values are equal only when identical.
 */
export function approxEqual(a: number, b: number, tol: number = DEFAULT_TOLERANCE): boolean {
  if (a === b) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Object.is(a, b);
  return Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
}

/**
 * Deep structural equality for plain data, arrays, `Map`, `Set`, and `Date`.
 * Array order matters; `Map` insertion order and `Set` order do not. `NaN`
 * equals `NaN`, and `0` equals `-0`. Objects must have the same prototype and
 * the same own enumerable string keys. Functions compare by identity.
 */
export function deepEqualStructural(a: unknown, b: unknown): boolean {
  return equalInner(a, b, new Map<object, Set<object>>());
}

function equalInner(a: unknown, b: unknown, seen: Map<object, Set<object>>): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;

  // A pair already being compared is assumed equal; this terminates on cycles.
  let partners = seen.get(a);
  if (partners?.has(b)) return true;
  if (partners === undefined) {
    partners = new Set<object>();
    seen.set(a, partners);
  }
  partners.add(b);

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => equalInner(item, b[index], seen));
  }
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map) || !(b instanceof Map) || a.size !== b.size) return false;
    const unmatched = [...b.entries()];
    for (const [key, value] of a) {
      const index = unmatched.findIndex(
        ([otherKey, otherValue]) => equalInner(key, otherKey, seen) && equalInner(value, otherValue, seen),
      );
      if (index < 0) return false;
      unmatched.splice(index, 1);
    }
    return true;
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set) || !(b instanceof Set) || a.size !== b.size) return false;
    const unmatched = [...b];
    for (const item of a) {
      const index = unmatched.findIndex((other) => equalInner(item, other, seen));
      if (index < 0) return false;
      unmatched.splice(index, 1);
    }
    return true;
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) => Object.prototype.hasOwnProperty.call(right, key) && equalInner(left[key], right[key], seen),
  );
}

// ---------------------------------------------------------------------------
// Scenario overlay (structural) and road filters
// ---------------------------------------------------------------------------

export type OverlayNodeState = "active" | "flooded";

/**
 * The parts of design.md's `ScenarioOverlay` the references need. Missing
 * entries are read as `active` (nodes) and `dry` (roads), the Clear
 * Conditions state; `validateOverlayCoverage` reports missing entries.
 */
export interface ScenarioOverlayLike {
  readonly nodeState: ReadonlyMap<IntersectionId, OverlayNodeState>;
  /** Keyed by `RoadRecord.ordinal`. */
  readonly roadState: ReadonlyMap<number, RoadStatus>;
}

export type RoadFilter = (road: RoadRecord) => boolean;

export function scenarioRoadStatus(overlay: ScenarioOverlayLike, road: RoadRecord): RoadStatus {
  return overlay.roadState.get(road.ordinal) ?? "dry";
}

export function isNodeActive(overlay: ScenarioOverlayLike, id: IntersectionId): boolean {
  return (overlay.nodeState.get(id) ?? "active") === "active";
}

/** Baseline routing: every directed road, whatever its status. */
export const allRoads: RoadFilter = () => true;

/** Flood-safe routing: every road whose scenario status is not `submerged`. */
export function notSubmergedRoads(overlay: ScenarioOverlayLike): RoadFilter {
  return (road) => scenarioRoadStatus(overlay, road) !== "submerged";
}

/**
 * Active network (design.md "Isolation diagnosis and connectivity"): roads
 * that are not submerged and whose two endpoints are both active.
 */
export function activeNetworkRoads(overlay: ScenarioOverlayLike): RoadFilter {
  return (road) =>
    scenarioRoadStatus(overlay, road) !== "submerged" &&
    isNodeActive(overlay, road.fromId) &&
    isNodeActive(overlay, road.toId);
}

/** Lists graph entities for which the overlay has no entry. Empty means full coverage. */
export function validateOverlayCoverage(snapshot: GraphSnapshot, overlay: ScenarioOverlayLike): string[] {
  const issues: string[] = [];
  for (const node of snapshot.intersections) {
    if (!overlay.nodeState.has(node.id)) issues.push(`nodeState missing intersection ${node.id}`);
  }
  for (const road of snapshot.roads) {
    if (!overlay.roadState.has(road.ordinal)) issues.push(`roadState missing road ordinal ${road.ordinal}`);
  }
  const ids = new Set(snapshot.intersections.map((node) => node.id));
  const ordinals = new Set(snapshot.roads.map((road) => road.ordinal));
  for (const id of overlay.nodeState.keys()) {
    if (!ids.has(id)) issues.push(`nodeState has unknown intersection ${id}`);
  }
  for (const ordinal of overlay.roadState.keys()) {
    if (!ordinals.has(ordinal)) issues.push(`roadState has unknown road ordinal ${ordinal}`);
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Reference shortest path (Bellman-Ford, brute force)
// ---------------------------------------------------------------------------

/**
 * Minimum total `length_m` from `originId` to every reachable intersection,
 * over directed roads accepted by `roadFilter` (Bellman-Ford relaxation). The
 * origin maps to 0. An unknown origin yields an empty map.
 */
export function referenceShortestDistances(
  snapshot: GraphSnapshot,
  roadFilter: RoadFilter,
  originId: IntersectionId,
): Map<IntersectionId, number> {
  const known = new Set(snapshot.intersections.map((node) => node.id));
  const distances = new Map<IntersectionId, number>();
  if (!known.has(originId)) return distances;
  distances.set(originId, 0);
  const roads = snapshot.roads.filter(
    (road) => roadFilter(road) && known.has(road.fromId) && known.has(road.toId),
  );
  for (let pass = 0; pass <= known.size; pass += 1) {
    let changed = false;
    for (const road of roads) {
      const from = distances.get(road.fromId);
      if (from === undefined) continue;
      const candidate = from + road.length_m;
      const current = distances.get(road.toId);
      if (current === undefined || candidate < current) {
        distances.set(road.toId, candidate);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return distances;
}

/**
 * Minimum total `length_m` of a directed path from `originId` to
 * `destinationId`, or `null` when none exists or an endpoint is unknown. The
 * origin reaches itself at 0.
 */
export function referenceShortestPath(
  snapshot: GraphSnapshot,
  roadFilter: RoadFilter,
  originId: IntersectionId,
  destinationId: IntersectionId,
): number | null {
  return referenceShortestDistances(snapshot, roadFilter, originId).get(destinationId) ?? null;
}

/**
 * Exhaustive search over simple paths. Exponential: use only on very small
 * fixtures, to cross-check `referenceShortestPath`. A shortest path with
 * non-negative lengths can always be a simple path, so this is exact.
 */
export function bruteForceShortestPath(
  snapshot: GraphSnapshot,
  roadFilter: RoadFilter,
  originId: IntersectionId,
  destinationId: IntersectionId,
): number | null {
  const known = new Set(snapshot.intersections.map((node) => node.id));
  if (!known.has(originId) || !known.has(destinationId)) return null;
  const outgoing = new Map<IntersectionId, RoadRecord[]>();
  for (const road of snapshot.roads) {
    if (!roadFilter(road)) continue;
    const list = outgoing.get(road.fromId) ?? [];
    list.push(road);
    outgoing.set(road.fromId, list);
  }
  let best: number | null = null;
  const onPath = new Set<IntersectionId>([originId]);
  const walk = (node: IntersectionId, cost: number): void => {
    if (node === destinationId) {
      if (best === null || cost < best) best = cost;
      return;
    }
    for (const road of outgoing.get(node) ?? []) {
      if (onPath.has(road.toId)) continue;
      onPath.add(road.toId);
      walk(road.toId, cost + road.length_m);
      onPath.delete(road.toId);
    }
  };
  walk(originId, 0);
  return best;
}

export interface PathLike {
  readonly roadOrdinals: readonly number[];
  readonly intersectionIds: readonly IntersectionId[];
}

export interface PathCostCheck {
  readonly ok: boolean;
  /** Sum of `length_m` over the path roads that exist in the snapshot. */
  readonly cost: number;
  readonly problems: readonly string[];
}

export interface VerifyPathOptions {
  /** Every path road must satisfy the filter (for example `notSubmergedRoads(overlay)`). */
  readonly roadFilter?: RoadFilter;
  /** When set, the recomputed cost must equal it within `tolerance`. */
  readonly expectedCost?: number;
  readonly tolerance?: number;
}

/**
 * Checks that a route is a real directed path in the snapshot: one more
 * intersection than roads, each road joins its consecutive intersections in
 * the road's direction, every road passes the filter, and the recomputed
 * cost matches `expectedCost`.
 */
export function verifyPathCost(
  snapshot: GraphSnapshot,
  path: PathLike,
  options: VerifyPathOptions = {},
): PathCostCheck {
  const problems: string[] = [];
  const byOrdinal = new Map<number, RoadRecord>(snapshot.roads.map((road) => [road.ordinal, road]));
  const { roadOrdinals, intersectionIds } = path;
  if (intersectionIds.length !== roadOrdinals.length + 1) {
    problems.push(
      `expected ${roadOrdinals.length + 1} intersections for ${roadOrdinals.length} roads, got ${intersectionIds.length}`,
    );
  }
  let cost = 0;
  roadOrdinals.forEach((ordinal, index) => {
    const road = byOrdinal.get(ordinal);
    if (road === undefined) {
      problems.push(`road ordinal ${ordinal} does not exist`);
      return;
    }
    cost += road.length_m;
    if (road.fromId !== intersectionIds[index] || road.toId !== intersectionIds[index + 1]) {
      problems.push(
        `road ${ordinal} (${road.fromId}->${road.toId}) does not join ${intersectionIds[index]}->${intersectionIds[index + 1]}`,
      );
    }
    if (options.roadFilter !== undefined && !options.roadFilter(road)) {
      problems.push(`road ${ordinal} is not allowed by the road filter`);
    }
  });
  if (options.expectedCost !== undefined && !approxEqual(cost, options.expectedCost, options.tolerance)) {
    problems.push(`recomputed cost ${cost} differs from expected ${options.expectedCost}`);
  }
  return { ok: problems.length === 0, cost, problems };
}

// ---------------------------------------------------------------------------
// Reference reachability and weak components
// ---------------------------------------------------------------------------

/**
 * Breadth-first reachability over roads accepted by `roadFilter`.
 * `forward` follows `fromId -> toId`; `reverse` follows roads backwards (who
 * can reach `startId`). Includes `startId` when it is a known intersection.
 */
export function referenceReachable(
  snapshot: GraphSnapshot,
  roadFilter: RoadFilter,
  startId: IntersectionId,
  direction: "forward" | "reverse" = "forward",
): Set<IntersectionId> {
  const known = new Set(snapshot.intersections.map((node) => node.id));
  const reached = new Set<IntersectionId>();
  if (!known.has(startId)) return reached;
  const adjacency = new Map<IntersectionId, IntersectionId[]>();
  for (const road of snapshot.roads) {
    if (!roadFilter(road)) continue;
    const [source, target] = direction === "forward" ? [road.fromId, road.toId] : [road.toId, road.fromId];
    const list = adjacency.get(source) ?? [];
    list.push(target);
    adjacency.set(source, list);
  }
  reached.add(startId);
  const queue: IntersectionId[] = [startId];
  for (let head = 0; head < queue.length; head += 1) {
    for (const next of adjacency.get(queue[head] as IntersectionId) ?? []) {
      if (known.has(next) && !reached.has(next)) {
        reached.add(next);
        queue.push(next);
      }
    }
  }
  return reached;
}

/**
 * Directed reachability inside the active network. A flooded (or unknown)
 * start reaches nothing: the result is empty.
 */
export function referenceActiveReachable(
  snapshot: GraphSnapshot,
  overlay: ScenarioOverlayLike,
  startId: IntersectionId,
  direction: "forward" | "reverse" = "forward",
): Set<IntersectionId> {
  if (!isNodeActive(overlay, startId)) return new Set();
  return referenceReachable(snapshot, activeNetworkRoads(overlay), startId, direction);
}

export interface ReferenceComponents {
  /** Component id (the minimum member intersection id, as a string) per active intersection. */
  readonly componentIdByIntersection: ReadonlyMap<IntersectionId, string>;
  /** Members of each component, ascending. */
  readonly membersByComponentId: ReadonlyMap<string, readonly IntersectionId[]>;
  /** Component sizes, descending. */
  readonly sizes: readonly number[];
  readonly activeIntersectionCount: number;
  readonly floodedIntersectionCount: number;
  readonly largestComponentSize: number;
}

/**
 * Weakly connected components of the active network (union-find; road
 * direction ignored). Flooded intersections belong to no component.
 *
 * Ids are `String(minimum member id)`. If production uses another string
 * format, compare partitions with `componentPartition` instead of raw ids.
 */
export function referenceWeakComponents(
  snapshot: GraphSnapshot,
  overlay: ScenarioOverlayLike,
): ReferenceComponents {
  const active = snapshot.intersections.filter((node) => isNodeActive(overlay, node.id)).map((node) => node.id);
  const parent = new Map<IntersectionId, IntersectionId>(active.map((id) => [id, id]));
  const find = (id: IntersectionId): IntersectionId => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) as IntersectionId;
    return root;
  };
  const roadFilter = activeNetworkRoads(overlay);
  for (const road of snapshot.roads) {
    if (!roadFilter(road) || !parent.has(road.fromId) || !parent.has(road.toId)) continue;
    const a = find(road.fromId);
    const b = find(road.toId);
    if (a !== b) parent.set(a, b);
  }
  const groups = new Map<IntersectionId, IntersectionId[]>();
  for (const id of active) {
    const root = find(id);
    const members = groups.get(root) ?? [];
    members.push(id);
    groups.set(root, members);
  }
  const componentIdByIntersection = new Map<IntersectionId, string>();
  const membersByComponentId = new Map<string, readonly IntersectionId[]>();
  for (const members of groups.values()) {
    const sorted = [...members].sort((x, y) => x - y);
    const componentId = String(sorted[0]);
    membersByComponentId.set(componentId, sorted);
    for (const id of sorted) componentIdByIntersection.set(id, componentId);
  }
  const sizes = [...membersByComponentId.values()].map((members) => members.length).sort((x, y) => y - x);
  return {
    componentIdByIntersection,
    membersByComponentId,
    sizes,
    activeIntersectionCount: active.length,
    floodedIntersectionCount: snapshot.intersections.length - active.length,
    largestComponentSize: sizes[0] ?? 0,
  };
}

/**
 * Component identity independent of id format: member lists, each ascending,
 * ordered by their first member.
 */
export function componentPartition(
  componentIdByIntersection: ReadonlyMap<IntersectionId, string | number>,
): IntersectionId[][] {
  const groups = new Map<string | number, IntersectionId[]>();
  for (const [id, componentId] of componentIdByIntersection) {
    const members = groups.get(componentId) ?? [];
    members.push(id);
    groups.set(componentId, members);
  }
  return [...groups.values()]
    .map((members) => [...members].sort((x, y) => x - y))
    .sort((x, y) => (x[0] as number) - (y[0] as number));
}

/**
 * `0` with no active intersections, otherwise
 * `1 - largestComponentSize / activeIntersectionCount`, kept in `[0, 1]`.
 */
export function referenceFragmentationIndex(largestComponentSize: number, activeIntersectionCount: number): number {
  if (activeIntersectionCount <= 0) return 0;
  return Math.min(1, Math.max(0, 1 - largestComponentSize / activeIntersectionCount));
}

// ---------------------------------------------------------------------------
// Gauge ranking order
// ---------------------------------------------------------------------------

/** Fields that determine ranking order; `GaugeRankingRow` satisfies this. */
export interface RankingKeyed {
  readonly hwm_id: number;
  readonly floodedRoadLengthM: number;
  readonly floodedRoadCount: number;
  readonly linkedIntersectionHwmCount: number;
  readonly rank?: number;
}

/**
 * Negative when `a` ranks before `b`: descending flooded-road length, then
 * descending flooded-road count, then descending linked `hwm_count`, then
 * ascending `hwm_id`.
 */
export function compareRanking(a: RankingKeyed, b: RankingKeyed): number {
  return (
    b.floodedRoadLengthM - a.floodedRoadLengthM ||
    b.floodedRoadCount - a.floodedRoadCount ||
    b.linkedIntersectionHwmCount - a.linkedIntersectionHwmCount ||
    a.hwm_id - b.hwm_id
  );
}

/** Reference ordering of unranked records: a sorted copy using `compareRanking`. */
export function referenceRankGauges<T extends RankingKeyed>(records: readonly T[]): T[] {
  return [...records].sort(compareRanking);
}

/**
 * Describes the first problem in a ranked list, or `null` when the rows are
 * ordered by `compareRanking`, have unique `hwm_id`s, and (when present) have
 * `rank` equal to position + 1.
 */
export function firstRankingViolation(rows: readonly RankingKeyed[]): string | null {
  const seen = new Set<number>();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index] as RankingKeyed;
    if (seen.has(row.hwm_id)) return `hwm_id ${row.hwm_id} appears more than once`;
    seen.add(row.hwm_id);
    if (row.rank !== undefined && row.rank !== index + 1) {
      return `row ${index} has rank ${row.rank}, expected ${index + 1}`;
    }
    const previous = rows[index - 1];
    if (previous !== undefined && compareRanking(previous, row) > 0) {
      return `row ${index} (hwm_id ${row.hwm_id}) ranks before row ${index - 1} (hwm_id ${previous.hwm_id})`;
    }
  }
  return null;
}

export function isRankingOrdered(rows: readonly RankingKeyed[]): boolean {
  return firstRankingViolation(rows) === null;
}

// ---------------------------------------------------------------------------
// Fixture validation
// ---------------------------------------------------------------------------

export interface ValidateSnapshotOptions {
  /** Skip the coordinate check, for fixtures from `coordinateMutationArbitrary`. */
  readonly allowInvalidCoordinates?: boolean;
}

const isSafeInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

/**
 * Checks a generated `GraphSnapshot` against the audited record contract:
 * scalar types, unique ids and ordinals, road and flood-link endpoints that
 * exist, exactly one `FLOODS` link per gauge, and an inventory that matches
 * the records. Returns problem descriptions; an empty array means valid.
 */
export function validateSnapshotFixture(
  snapshot: GraphSnapshot,
  options: ValidateSnapshotOptions = {},
): string[] {
  const issues: string[] = [];
  const ids = new Set<IntersectionId>();
  for (const node of snapshot.intersections) {
    if (!isSafeInt(node.id)) issues.push(`intersection id ${String(node.id)} is not a safe integer`);
    if (ids.has(node.id)) issues.push(`duplicate intersection id ${node.id}`);
    ids.add(node.id);
    if (options.allowInvalidCoordinates !== true && !isRenderableCoordinate(node.lat, node.lon)) {
      issues.push(`intersection ${node.id} has invalid coordinate (${String(node.lat)}, ${String(node.lon)})`);
    }
    if (!isSafeInt(node.component_id)) issues.push(`intersection ${node.id} component_id is not an integer`);
    if (typeof node.is_flooded !== "boolean") issues.push(`intersection ${node.id} is_flooded is not boolean`);
    if (typeof node.is_lcc !== "boolean") issues.push(`intersection ${node.id} is_lcc is not boolean`);
    if (!isSafeInt(node.hwm_count) || node.hwm_count < 0) {
      issues.push(`intersection ${node.id} hwm_count is not a non-negative integer`);
    }
  }

  const ordinals = new Set<number>();
  for (const road of snapshot.roads) {
    if (!isSafeInt(road.ordinal) || road.ordinal < 0) issues.push(`road ordinal ${String(road.ordinal)} is invalid`);
    if (ordinals.has(road.ordinal)) issues.push(`duplicate road ordinal ${road.ordinal}`);
    ordinals.add(road.ordinal);
    if (!ids.has(road.fromId) || !ids.has(road.toId)) {
      issues.push(`road ${road.ordinal} has an unknown endpoint (${road.fromId} -> ${road.toId})`);
    }
    if (typeof road.length_m !== "number" || !Number.isFinite(road.length_m) || road.length_m < 0) {
      issues.push(`road ${road.ordinal} length_m ${String(road.length_m)} is not finite and non-negative`);
    }
    if (!(ROAD_STATUSES as readonly string[]).includes(road.status)) {
      issues.push(`road ${road.ordinal} has unknown status ${String(road.status)}`);
    }
  }

  const hwmIds = new Set<number>();
  for (const gauge of snapshot.gauges) {
    if (!isSafeInt(gauge.hwm_id)) issues.push(`gauge hwm_id ${String(gauge.hwm_id)} is not a safe integer`);
    if (hwmIds.has(gauge.hwm_id)) issues.push(`duplicate gauge hwm_id ${gauge.hwm_id}`);
    hwmIds.add(gauge.hwm_id);
    if (!isSafeInt(gauge.affected_count) || gauge.affected_count < 0) {
      issues.push(`gauge ${gauge.hwm_id} affected_count is not a non-negative integer`);
    }
  }

  const linksPerGauge = new Map<number, number>();
  for (const link of snapshot.floods) {
    if (!hwmIds.has(link.hwm_id)) issues.push(`FLOODS link references unknown gauge ${link.hwm_id}`);
    if (!ids.has(link.intersectionId)) {
      issues.push(`FLOODS link for gauge ${link.hwm_id} references unknown intersection ${link.intersectionId}`);
    }
    linksPerGauge.set(link.hwm_id, (linksPerGauge.get(link.hwm_id) ?? 0) + 1);
  }
  for (const gauge of snapshot.gauges) {
    const count = linksPerGauge.get(gauge.hwm_id) ?? 0;
    if (count !== 1) issues.push(`gauge ${gauge.hwm_id} has ${count} FLOODS links, expected 1`);
  }

  const expected = computeInventory(snapshot.intersections, snapshot.gauges, snapshot.roads, snapshot.floods);
  if (!deepEqualStructural(snapshot.inventory, expected)) {
    issues.push(
      `inventory ${JSON.stringify(snapshot.inventory)} does not match records ${JSON.stringify(expected)}`,
    );
  }
  return issues;
}

/** Throws with every problem listed when `validateSnapshotFixture` finds any. */
export function assertValidSnapshotFixture(snapshot: GraphSnapshot, options?: ValidateSnapshotOptions): void {
  const issues = validateSnapshotFixture(snapshot, options);
  if (issues.length > 0) throw new Error(`Invalid graph fixture:\n- ${issues.join("\n- ")}`);
}

// ===========================================================================
// FloodLine stress-testing helpers (floodline-stress-testing, task 1.2)
// ===========================================================================

// ---------------------------------------------------------------------------
// Property configuration: at least 100 reproducible cases
// ---------------------------------------------------------------------------

export const FLOODLINE_FEATURE_NAME = "floodline-stress-testing";

/** Titles of Properties 1..15, exactly as in the floodline-stress-testing design.md. */
export const FLOODLINE_PROPERTY_TITLES = {
  1: "Stress mutations preserve immutable inputs",
  2: "Stress mutation idempotence and revision discipline",
  3: "Composite network excludes disabled intersections and incident roads",
  4: "Composite component and KPI conservation",
  5: "Topology-preserving stress changes preserve analysis values",
  6: "Tarjan discovery is deterministic and reference-equivalent",
  7: "Route-aware classification obeys precedence",
  8: "Freshness prevents superseded state replacement",
  9: "Stage and reset transitions preserve or restore the correct scope",
  10: "Intent parsing and grounded responses are deterministic and bounded",
  11: "Coordinate filtering isolates only map rendering",
  12: "Map, list, and gauge selection use one local contract",
  13: "Responsive layout changes arrangement without changing state",
  14: "Keyed map layers cannot survive clear or destruction",
  15: "Deterministic fixtures reproduce declared states",
} as const;

export type FloodlinePropertyNumber = keyof typeof FLOODLINE_PROPERTY_TITLES;

/** `Feature: floodline-stress-testing, Property N: <title>` (no comment marker). */
export function floodlinePropertyTag(property: FloodlinePropertyNumber): string {
  return `Feature: ${FLOODLINE_FEATURE_NAME}, Property ${property}: ${FLOODLINE_PROPERTY_TITLES[property]}`;
}

/** The required comment line: `// Feature: floodline-stress-testing, Property N: <title>`. */
export function floodlinePropertyComment(property: FloodlinePropertyNumber): string {
  return `// ${floodlinePropertyTag(property)}`;
}

/** Fixed base seed ("FLOO"); every FloodLine property derives its own seed from it. */
export const FLOODLINE_BASE_SEED = 0x464c4f4f;

/** 32-bit FNV-1a hash, used to derive a stable per-property seed from its name. */
function hashName(name: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < name.length; index += 1) {
    hash ^= name.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Seed from `FLOODLINE_PROPERTY_SEED` (an integer), or `undefined` when unset or malformed. */
function seedFromEnvironment(): number | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const text = env?.FLOODLINE_PROPERTY_SEED;
  if (text === undefined || text.trim() === "") return undefined;
  const value = Number(text);
  return Number.isInteger(value) ? value | 0 : undefined;
}

/**
 * fast-check parameters for one FloodLine property: at least `PROPERTY_RUNS`
 * (100) cases and an explicit seed, so a failure reproduces without a report.
 * Seed precedence: `overrides.seed`, then the `FLOODLINE_PROPERTY_SEED`
 * environment variable, then a fixed seed derived from `FLOODLINE_BASE_SEED`
 * and the property number or name.
 */
export function floodlinePropertyConfig<T = unknown>(
  property: FloodlinePropertyNumber | string,
  overrides: PropertyConfigOverrides = {},
): fc.Parameters<T> {
  const key = String(property);
  if (key.trim() === "") {
    throw new Error("floodlinePropertyConfig requires a property number or a non-empty name");
  }
  const derivedSeed = (FLOODLINE_BASE_SEED ^ hashName(key)) | 0;
  const seed = overrides.seed ?? seedFromEnvironment() ?? derivedSeed;
  return propertyConfig<T>(key, { ...overrides, seed });
}

// ---------------------------------------------------------------------------
// Composite (scenario + stress) activity
// ---------------------------------------------------------------------------

/**
 * Composite-active intersection: not flooded by the scenario and not
 * disabled by the stress overlay. `disabledIds` is the stress overlay's
 * disabled set.
 */
export function isCompositeNodeActive(
  overlay: ScenarioOverlayLike,
  disabledIds: ReadonlySet<IntersectionId>,
  id: IntersectionId,
): boolean {
  return isNodeActive(overlay, id) && !disabledIds.has(id);
}

/**
 * Composite-active ROAD: not submerged and both endpoints composite-active,
 * so a disabled intersection's incident roads are excluded.
 */
export function compositeActiveRoads(
  overlay: ScenarioOverlayLike,
  disabledIds: ReadonlySet<IntersectionId>,
): RoadFilter {
  return (road) =>
    scenarioRoadStatus(overlay, road) !== "submerged" &&
    isCompositeNodeActive(overlay, disabledIds, road.fromId) &&
    isCompositeNodeActive(overlay, disabledIds, road.toId);
}

// ---------------------------------------------------------------------------
// Bounded brute-force articulation reference
// ---------------------------------------------------------------------------

/** Upper bounds that keep the O(n * (n + m)) reference cheap. */
export const REFERENCE_ARTICULATION_LIMITS = { maxIntersections: 64, maxRoads: 512 } as const;

export type ArticulationEmptyReason = "no-active-lcc" | "no-articulation-candidate";

export interface ReferenceArticulationCandidate {
  readonly intersectionId: IntersectionId;
  readonly lccSize: number;
  readonly detachedCount: number;
  /** `detachedCount / max(1, lccSize - 1) * 100`, in [0, 100]. */
  readonly detachedPercentage: number;
  /** `[-detachedCount, intersectionId]`. */
  readonly rankKey: readonly [number, number];
}

export interface ReferenceArticulationResult {
  /** Members of the selected LCC, ascending; empty when there is no active node. */
  readonly lccMembers: readonly IntersectionId[];
  readonly lccSize: number;
  /** Smallest LCC member: the fixed side that stays attached. `null` without an LCC. */
  readonly rootId: IntersectionId | null;
  /** Sorted by descending detached count, then ascending Intersection ID. */
  readonly candidates: readonly ReferenceArticulationCandidate[];
  readonly emptyReason: ArticulationEmptyReason | null;
}

export interface ReferenceArticulationOptions {
  /** Active intersections; default every intersection. Use `isCompositeNodeActive` for stress cases. */
  readonly isNodeActive?: (id: IntersectionId) => boolean;
  /** Roads that may connect; default every road. Both endpoints must also be active. */
  readonly roadFilter?: RoadFilter;
}

/**
 * Brute-force articulation analysis of the largest weakly connected active
 * component, by removing each member and re-running a breadth-first search.
 * Independent of any Tarjan implementation and of record order.
 *
 * Semantics match the design's iterative Tarjan discovery:
 * - the road graph is undirected; self-loops are ignored; parallel roads are
 *   one adjacency (they never change articulation);
 * - the LCC is the largest component, ties broken by the smallest member id;
 * - the DFS root is the smallest LCC member, so for a non-root `v` the
 *   detached count is the number of other members cut off from the root when
 *   `v` is removed; for the root it is `lccSize - 1` when its removal leaves
 *   two or more components and 0 otherwise;
 * - only candidates with a positive detached count are emitted.
 *
 * Throws `RangeError` beyond `REFERENCE_ARTICULATION_LIMITS`.
 */
export function referenceArticulationAnalysis(
  snapshot: GraphSnapshot,
  options: ReferenceArticulationOptions = {},
): ReferenceArticulationResult {
  const nodeActive = options.isNodeActive ?? (() => true);
  const roadFilter = options.roadFilter ?? allRoads;
  const activeIds = snapshot.intersections.map((node) => node.id).filter((id) => nodeActive(id));
  if (activeIds.length > REFERENCE_ARTICULATION_LIMITS.maxIntersections) {
    throw new RangeError(
      `referenceArticulationAnalysis is bounded to ${REFERENCE_ARTICULATION_LIMITS.maxIntersections} active intersections, got ${activeIds.length}`,
    );
  }
  if (snapshot.roads.length > REFERENCE_ARTICULATION_LIMITS.maxRoads) {
    throw new RangeError(
      `referenceArticulationAnalysis is bounded to ${REFERENCE_ARTICULATION_LIMITS.maxRoads} roads, got ${snapshot.roads.length}`,
    );
  }

  const active = new Set(activeIds);
  const adjacency = new Map<IntersectionId, Set<IntersectionId>>(activeIds.map((id) => [id, new Set()]));
  for (const road of snapshot.roads) {
    if (road.fromId === road.toId || !roadFilter(road)) continue;
    if (!active.has(road.fromId) || !active.has(road.toId)) continue;
    adjacency.get(road.fromId)?.add(road.toId);
    adjacency.get(road.toId)?.add(road.fromId);
  }

  /** Nodes reachable from `start` without entering `removed`. */
  const reach = (start: IntersectionId, allowed: ReadonlySet<IntersectionId>, removed?: IntersectionId): Set<IntersectionId> => {
    const seen = new Set<IntersectionId>([start]);
    const queue: IntersectionId[] = [start];
    for (let head = 0; head < queue.length; head += 1) {
      for (const next of adjacency.get(queue[head] as IntersectionId) ?? []) {
        if (next === removed || !allowed.has(next) || seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    return seen;
  };

  // Weak components of the active network; the LCC is largest, then smallest min id.
  let lcc: IntersectionId[] = [];
  const assigned = new Set<IntersectionId>();
  for (const id of [...activeIds].sort((a, b) => a - b)) {
    if (assigned.has(id)) continue;
    const members = [...reach(id, active)].sort((a, b) => a - b);
    for (const member of members) assigned.add(member);
    // Ascending start ids mean a later component with an equal size has a larger min id.
    if (members.length > lcc.length) lcc = members;
  }
  if (lcc.length === 0) {
    return { lccMembers: [], lccSize: 0, rootId: null, candidates: [], emptyReason: "no-active-lcc" };
  }

  const lccSet = new Set(lcc);
  const rootId = lcc[0] as IntersectionId;
  const lccSize = lcc.length;
  const candidates: ReferenceArticulationCandidate[] = [];
  for (const id of lcc) {
    let detachedCount = 0;
    if (id === rootId) {
      let components = 0;
      const covered = new Set<IntersectionId>();
      for (const other of lcc) {
        if (other === id || covered.has(other)) continue;
        components += 1;
        for (const member of reach(other, lccSet, id)) covered.add(member);
      }
      detachedCount = components >= 2 ? lccSize - 1 : 0;
    } else {
      detachedCount = lccSize - 1 - reach(rootId, lccSet, id).size;
    }
    if (detachedCount > 0) {
      candidates.push({
        intersectionId: id,
        lccSize,
        detachedCount,
        detachedPercentage: (detachedCount / Math.max(1, lccSize - 1)) * 100,
        rankKey: [-detachedCount, id],
      });
    }
  }
  candidates.sort((a, b) => b.detachedCount - a.detachedCount || a.intersectionId - b.intersectionId);
  return {
    lccMembers: lcc,
    lccSize,
    rootId,
    candidates,
    emptyReason: candidates.length === 0 ? "no-articulation-candidate" : null,
  };
}

/** Candidate fields a discovery result must share with the reference. */
export interface ArticulationCandidateLike {
  readonly intersectionId: IntersectionId;
  readonly lccSize: number;
  readonly detachedCount: number;
  readonly detachedPercentage: number;
  readonly rankKey: readonly [number, number];
}

/**
 * First difference between an expected and an actual sorted candidate list
 * (ids, order, sizes, detached counts, percentages within tolerance, rank
 * keys), or `null` when they agree.
 */
export function firstArticulationMismatch(
  expected: readonly ArticulationCandidateLike[],
  actual: readonly ArticulationCandidateLike[],
): string | null {
  if (expected.length !== actual.length) {
    return `expected ${expected.length} candidates, got ${actual.length}`;
  }
  for (let index = 0; index < expected.length; index += 1) {
    const want = expected[index] as ArticulationCandidateLike;
    const got = actual[index] as ArticulationCandidateLike;
    if (want.intersectionId !== got.intersectionId) {
      return `candidate ${index}: expected id ${want.intersectionId}, got ${got.intersectionId}`;
    }
    if (want.lccSize !== got.lccSize) {
      return `candidate ${want.intersectionId}: expected lccSize ${want.lccSize}, got ${got.lccSize}`;
    }
    if (want.detachedCount !== got.detachedCount) {
      return `candidate ${want.intersectionId}: expected detachedCount ${want.detachedCount}, got ${got.detachedCount}`;
    }
    if (!approxEqual(want.detachedPercentage, got.detachedPercentage)) {
      return `candidate ${want.intersectionId}: expected percentage ${want.detachedPercentage}, got ${got.detachedPercentage}`;
    }
    if (want.rankKey[0] !== got.rankKey[0] || want.rankKey[1] !== got.rankKey[1]) {
      return `candidate ${want.intersectionId}: expected rankKey [${want.rankKey.join(", ")}], got [${got.rankKey.join(", ")}]`;
    }
  }
  return null;
}
