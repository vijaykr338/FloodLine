/**
 * Deterministic directed shortest-path search over `ROAD.length_m`.
 *
 * Weight: `ROAD.length_m` only (no travel time, speed, or other property).
 * Zero-length roads, parallel roads, self-loops, and cycles are supported.
 * A road whose `length_m` is not a finite non-negative number is never
 * traversed (a validated graph has none).
 *
 * Road eligibility is a caller-supplied predicate (`roadFilter`):
 * - baseline: every directed road (`baselineRoadFilter`, Requirement 6.3);
 * - flood-safe: every road whose scenario status is not `submerged`
 *   (`floodSafeRoadFilter`, Requirement 6.4). The status is read from
 *   `ScenarioOverlay.roadState`, keyed by `RoadRecord.ordinal`; a road with no
 *   entry counts as `dry`. `frontier` roads stay eligible.
 *
 * Stress (FloodLine): `options.stress` / `options.blockedIntersectionId`
 * remove intersections from the search entirely (see `ShortestPathOptions`).
 * Because a removed intersection is never entered, every incident road is
 * excluded in both route kinds, and the tie-break rule below is unchanged
 * over the remaining roads.
 *
 * Tie-break rule (total order on candidate paths to one intersection):
 *   1. smaller total distance (left-to-right float sum from the origin, so the
 *      value equals what summing the route's `length_m` in order gives);
 *   2. fewer roads (edge count);
 *   3. lexicographically smaller sequence of road ordinals, compared from the
 *      first road of the path;
 *   4. smaller intersection id (orders different intersections in the heap;
 *      it never changes which path reaches a given intersection).
 *
 * Why the chosen path does not depend on insertion or adjacency order: every
 * relaxation keeps the minimum candidate under that total order, and the
 * heap orders entries by the same key, so the outcome is the minimum over all
 * candidates whatever order they arrive in. Because the key includes the
 * edge count, an extension of a path is always strictly later than the path
 * itself (larger distance, or equal distance with more roads). Hence every
 * possible predecessor of an intersection is settled before it is, and the
 * predecessor chain is final when used for comparison. Two equal-length
 * sequences are compared by walking both predecessor chains back in lock step
 * to their first point of divergence, so the cost is proportional to the
 * divergent suffix and only paid when distance and edge count already tie.
 *
 * Float note: addition rounds monotonically, so the minimum distance is exact
 * under the left-fold sum. Rule 3 selects among paths each of whose prefixes
 * is itself the best label of its intersection; a path whose prefix is
 * strictly worse but rounds to the same total is not considered. With
 * real-valued sums that set is all equal-cost paths.
 *
 * Iterative throughout (no recursion). Results are plain data and do not
 * alias internal state.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import { PriorityQueue } from "./priorityQueue";
import type { GraphIndexes, IntersectionId, RoadRecord, RoadStatus } from "../data/graphTypes";
import type { ScenarioOverlay, StressOverlay } from "../scenario/scenarioTypes";

export type RoadFilter = (road: RoadRecord) => boolean;

export type RouteMode = "baseline" | "flood-safe";

/** The part of `ScenarioOverlay` routing reads. */
export type RoadStateSource = Pick<ScenarioOverlay, "roadState">;

export interface ShortestPathOptions {
  /** Roads for which the predicate returns false are not traversed. Default: all roads. */
  readonly roadFilter?: RoadFilter;
  /**
   * FloodLine stress closures. Every intersection in `disabledIntersectionSet`
   * is excluded from the search: it is never entered, so every road incident
   * to it (including self-loops and parallel roads) is never traversed, and a
   * disabled origin or destination yields `no-route`. This is independent of
   * `roadFilter`, so baseline and flood-safe variants both honor it. The
   * stress overlay is only read.
   */
  readonly stress?: Pick<StressOverlay, "disabledIntersectionSet">;
  /**
   * One extra intersection to treat as disabled for this search only (route
   * impact probes). Same effect as a one-element disabled set; nothing is
   * cloned or stored.
   */
  readonly blockedIntersectionId?: IntersectionId | null;
}

export type NoRouteReason = "unknown-origin" | "unknown-destination" | "no-route";

export interface ShortestPathFound {
  readonly found: true;
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
  /** Road ordinals in travel order; empty when origin equals destination. */
  readonly roadOrdinals: readonly number[];
  /** Intersection ids in travel order; `roadOrdinals.length + 1` entries. */
  readonly intersectionIds: readonly IntersectionId[];
  /** Sum of `length_m` over `roadOrdinals`, accumulated in travel order. */
  readonly totalDistanceM: number;
}

export interface ShortestPathNotFound {
  readonly found: false;
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
  readonly reason: NoRouteReason;
}

export type ShortestPathResult = ShortestPathFound | ShortestPathNotFound;

/** Baseline routing: every directed road, whatever its simulated status. */
export const baselineRoadFilter: RoadFilter = () => true;

/** Flood-safe routing: excludes roads whose scenario status is `submerged`. */
export function floodSafeRoadFilter(overlay: RoadStateSource): RoadFilter {
  const roadState = overlay.roadState;
  return (road) => (roadState.get(road.ordinal) as RoadStatus | undefined) !== "submerged";
}

/** The predicate for a route kind. `overlay` is required for `flood-safe`. */
export function roadFilterForMode(mode: RouteMode, overlay?: RoadStateSource): RoadFilter {
  if (mode === "baseline") return baselineRoadFilter;
  if (overlay === undefined) throw new TypeError("flood-safe routing requires a scenario overlay");
  return floodSafeRoadFilter(overlay);
}

// ---------------------------------------------------------------------------
// Dense adjacency (cached per GraphIndexes)
// ---------------------------------------------------------------------------

interface DenseGraph {
  /** Dense index -> intersection id. */
  readonly ids: readonly IntersectionId[];
  readonly indexById: ReadonlyMap<IntersectionId, number>;
  /** Outgoing roads of node `i` are slots `offsets[i] .. offsets[i + 1] - 1`. */
  readonly offsets: Int32Array;
  readonly targets: Int32Array;
  readonly lengths: Float64Array;
  readonly ordinals: readonly number[];
  readonly roads: readonly RoadRecord[];
  /** False for slots whose length is not a finite non-negative number. */
  readonly usable: Uint8Array;
}

const denseCache = new WeakMap<GraphIndexes, DenseGraph>();

function denseGraphFor(indexes: GraphIndexes): DenseGraph {
  const cached = denseCache.get(indexes);
  if (cached !== undefined) return cached;

  const ids: IntersectionId[] = [];
  const indexById = new Map<IntersectionId, number>();
  for (const id of indexes.intersectionById.keys()) {
    indexById.set(id, ids.length);
    ids.push(id);
  }

  const offsets = new Int32Array(ids.length + 1);
  const targets: number[] = [];
  const lengths: number[] = [];
  const ordinals: number[] = [];
  const roads: RoadRecord[] = [];
  const usable: number[] = [];
  for (let i = 0; i < ids.length; i += 1) {
    offsets[i] = targets.length;
    const outgoing = indexes.roadsByFrom.get(ids[i] as IntersectionId) ?? [];
    for (const road of outgoing) {
      const target = indexById.get(road.toId);
      if (target === undefined) continue; // dangling endpoint: not traversable
      targets.push(target);
      lengths.push(road.length_m);
      ordinals.push(road.ordinal);
      roads.push(road);
      usable.push(Number.isFinite(road.length_m) && road.length_m >= 0 ? 1 : 0);
    }
  }
  offsets[ids.length] = targets.length;

  const dense: DenseGraph = {
    ids,
    indexById,
    offsets,
    targets: Int32Array.from(targets),
    lengths: Float64Array.from(lengths),
    ordinals,
    roads,
    usable: Uint8Array.from(usable),
  };
  denseCache.set(indexes, dense);
  return dense;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

interface HeapEntry {
  readonly node: number;
  readonly distance: number;
  readonly edges: number;
  /** Settled predecessor node, or -1 for the origin entry. */
  readonly prev: number;
  /** Ordinal of the road from `prev` to `node`; unused for the origin entry. */
  readonly ordinal: number;
}

/**
 * Shortest directed path from `originId` to `destinationId` by total
 * `ROAD.length_m`, deterministic under the tie-break rule in the file header.
 *
 * Never throws for bad input: unknown endpoints and unreachable destinations
 * (including a disabled or blocked endpoint) return `{ found: false, reason }`. `origin === destination` (when known)
 * returns a zero-road route at distance 0.
 */
export function shortestPath(
  indexes: GraphIndexes,
  originId: IntersectionId,
  destinationId: IntersectionId,
  options: ShortestPathOptions = {},
): ShortestPathResult {
  const graph = denseGraphFor(indexes);
  const origin = graph.indexById.get(originId);
  const destination = graph.indexById.get(destinationId);
  if (origin === undefined) return { found: false, originId, destinationId, reason: "unknown-origin" };
  if (destination === undefined) return { found: false, originId, destinationId, reason: "unknown-destination" };

  const { ids, offsets, targets, lengths, ordinals, roads, usable } = graph;
  const roadFilter = options.roadFilter;
  const count = ids.length;

  // Disabled / blocked intersections are never entered, so incident roads are never taken.
  const disabledSet = options.stress?.disabledIntersectionSet;
  const blockedId = options.blockedIntersectionId ?? null;
  const hasDisabled = disabledSet !== undefined && disabledSet.size > 0;
  const isBlocked =
    hasDisabled || blockedId !== null
      ? (node: number): boolean => {
          const id = ids[node] as IntersectionId;
          return id === blockedId || (hasDisabled && disabledSet.has(id));
        }
      : null;
  if (isBlocked !== null && (isBlocked(origin) || isBlocked(destination))) {
    return { found: false, originId, destinationId, reason: "no-route" };
  }

  const distance = new Float64Array(count).fill(Number.POSITIVE_INFINITY);
  const edges = new Int32Array(count);
  const predNode = new Int32Array(count).fill(-1);
  /** Ordinal of the road into each node (valid when predNode >= 0). */
  const predOrdinal = new Float64Array(count);
  const settled = new Uint8Array(count);

  /**
   * Compares the ordinal sequences of two distinct settled nodes with equal
   * edge counts. Walks both chains back together; the divergence nearest the
   * origin (earliest in the sequence) decides.
   */
  const compareSettledSequences = (a: number, b: number): number => {
    let result = 0;
    while (a !== b && a >= 0 && b >= 0) {
      const ra = predOrdinal[a] as number;
      const rb = predOrdinal[b] as number;
      if (ra !== rb) result = ra < rb ? -1 : 1;
      a = predNode[a] as number;
      b = predNode[b] as number;
    }
    return result;
  };

  /** Path-key comparison of (prev, ordinal) extensions; both have the same edge count. */
  const comparePathKeys = (prevA: number, ordinalA: number, prevB: number, ordinalB: number): number => {
    if (prevA === prevB) return ordinalA === ordinalB ? 0 : ordinalA < ordinalB ? -1 : 1;
    if (prevA < 0 || prevB < 0) return prevA < 0 ? -1 : 1; // unreachable: equal edge counts imply equal depth
    return compareSettledSequences(prevA, prevB);
  };

  const queue = new PriorityQueue<HeapEntry>((a, b) => {
    if (a.distance !== b.distance) return a.distance < b.distance ? -1 : 1;
    if (a.edges !== b.edges) return a.edges - b.edges;
    const byPath = comparePathKeys(a.prev, a.ordinal, b.prev, b.ordinal);
    if (byPath !== 0) return byPath;
    const idA = ids[a.node] as number;
    const idB = ids[b.node] as number;
    return idA === idB ? 0 : idA < idB ? -1 : 1;
  });

  distance[origin] = 0;
  edges[origin] = 0;
  queue.push({ node: origin, distance: 0, edges: 0, prev: -1, ordinal: -1 });

  while (!queue.isEmpty()) {
    const entry = queue.pop() as HeapEntry;
    const u = entry.node;
    if (settled[u] === 1) continue;
    // Stale: the node's label has since improved.
    if (entry.distance !== distance[u] || entry.edges !== edges[u] || entry.prev !== predNode[u]) continue;
    if (entry.prev >= 0 && entry.ordinal !== predOrdinal[u]) continue;
    settled[u] = 1;
    if (u === destination) break;

    const baseDistance = distance[u] as number;
    const baseEdges = (edges[u] as number) + 1;
    const end = offsets[u + 1] as number;
    for (let slot = offsets[u] as number; slot < end; slot += 1) {
      if (usable[slot] !== 1) continue;
      const v = targets[slot] as number;
      if (settled[v] === 1) continue;
      if (isBlocked !== null && isBlocked(v)) continue;
      if (roadFilter !== undefined && !roadFilter(roads[slot] as RoadRecord)) continue;

      const candidateDistance = baseDistance + (lengths[slot] as number);
      const candidateOrdinal = ordinals[slot] as number;
      const currentDistance = distance[v] as number;
      let better: boolean;
      if (candidateDistance !== currentDistance) {
        better = candidateDistance < currentDistance;
      } else if (baseEdges !== edges[v]) {
        better = baseEdges < (edges[v] as number);
      } else {
        better = comparePathKeys(u, candidateOrdinal, predNode[v] as number, predOrdinal[v] as number) < 0;
      }
      if (!better) continue;

      distance[v] = candidateDistance;
      edges[v] = baseEdges;
      predNode[v] = u;
      predOrdinal[v] = candidateOrdinal;
      queue.push({ node: v, distance: candidateDistance, edges: baseEdges, prev: u, ordinal: candidateOrdinal });
    }
  }

  if (settled[destination] !== 1) return { found: false, originId, destinationId, reason: "no-route" };

  const length = edges[destination] as number;
  const roadOrdinals = new Array<number>(length);
  const intersectionIds = new Array<IntersectionId>(length + 1);
  let node = destination;
  for (let position = length; position >= 0; position -= 1) {
    intersectionIds[position] = ids[node] as IntersectionId;
    if (position > 0) {
      roadOrdinals[position - 1] = predOrdinal[node] as number;
      node = predNode[node] as number;
    }
  }
  return {
    found: true,
    originId,
    destinationId,
    roadOrdinals,
    intersectionIds,
    totalDistanceM: distance[destination] as number,
  };
}
