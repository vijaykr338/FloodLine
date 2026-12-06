/**
 * Deterministic LCC chokepoint discovery (design.md, "Chokepoint and impact
 * models" and "Iterative Tarjan discovery"; Requirements 8.2, 8.4-8.5,
 * 14.1-14.4, 17.4-17.5).
 *
 * Input is the composite active network (flood scenario plus stress closures,
 * a `CompositeActivity`). Steps:
 * 1. Weak components via `computeActiveComponents`; the largest connected
 *    component (LCC) is chosen by descending size, then by the smallest member
 *    Intersection ID. No active intersection yields `empty / no-active-lcc`.
 * 2. An undirected multigraph view of the LCC: each composite-active directed
 *    ROAD is one undirected edge. Self-loops are ignored; parallel ROADs stay
 *    distinct edges (the DFS skips only the tree edge it arrived by, so a
 *    parallel road is a back edge). The graph snapshot is never cloned; edge
 *    data lives in compact typed arrays local to the call.
 * 3. Iterative Tarjan articulation analysis from the smallest LCC member, using
 *    an explicit `TarjanFrame` stack (no recursion, so a 50,000-node path does
 *    not overflow the call stack).
 *
 * Detached counts: for a non-root node `v`, the sum of sizes of the DFS child
 * subtrees `c` with `low[c] >= disc[v]` (the members cut off from the root when
 * `v` is removed). For the root, `lccSize - 1` when it has at least two DFS
 * children, otherwise 0. Only candidates with a positive count are emitted.
 * The percentage denominator is `max(1, lccSize - 1)`. Candidates sort by
 * descending detached count, then ascending Intersection ID, which does not
 * depend on record, adjacency, or parallel-edge order.
 *
 * Every candidate and the result carry `Scenario_Revision` and
 * `Stress_Revision`. Neither overlay nor the snapshot is mutated.
 *
 * Pure module: no React, Leaflet, RelateDb, or app-layer imports.
 */
import type { GraphSnapshot, IntersectionId } from "../data/graphTypes";
import { isCompositeRoadActive } from "../scenario/classifyScenario";
import type { CompositeActivity } from "../scenario/classifyScenario";
import { computeActiveComponents } from "./connectedComponents";
import type { ActiveComponents } from "./connectedComponents";

import type { StateFreshnessKey } from "./freshnessKey";

/**
 * Freshness identity of an analysis result. The one definition lives in
 * `freshnessKey.ts` (shared by analysis, app, and test-harness code); it is
 * re-exported here for existing importers.
 */
export type { StateFreshnessKey };

export interface ChokepointCandidate {
  readonly intersectionId: IntersectionId;
  readonly lccSize: number;
  readonly detachedCount: number;
  /** Percentage of other LCC members detached, in [0, 100]. */
  readonly detachedPercentage: number;
  /** `[-detachedCount, intersectionId]`; used only for deterministic sorting. */
  readonly rankKey: readonly [number, number];
  readonly scenarioRevision: number;
  readonly stressRevision: number;
}

export type ChokepointEmptyReason = "no-active-lcc" | "no-articulation-candidates";

export interface ChokepointResult {
  readonly key: StateFreshnessKey;
  readonly lccId: string | null;
  readonly lccSize: number;
  readonly candidates: readonly ChokepointCandidate[];
  readonly status: "available" | "empty";
  readonly reason: ChokepointEmptyReason | null;
}

/** One explicit DFS frame of the iterative Tarjan traversal. */
export interface TarjanFrame {
  readonly node: IntersectionId;
  /** Dense index of `node` within the LCC. */
  readonly nodeIndex: number;
  readonly parent: IntersectionId | null;
  /** Position of the tree edge used to reach `node` (identifies it among parallel roads); null for the root. */
  readonly parentEdge: number | null;
  /** Next position to read within this node's adjacency range. */
  nextEdgeIndex: number;
  childCount: number;
}

export interface ChokepointDiscoveryOptions {
  /** Origin and destination to stamp into the freshness key; default null. */
  readonly originId?: IntersectionId | null;
  readonly destinationId?: IntersectionId | null;
  /** Components already computed for the same snapshot and activity; avoids a second union-find pass. */
  readonly components?: ActiveComponents;
}

/**
 * Select the largest weak component, ties broken by the smallest minimum
 * Intersection ID. Component labels are `String(min member id)`. Returns null
 * when there are no components.
 */
export function selectLargestComponent(components: ActiveComponents): { readonly lccId: string; readonly size: number } | null {
  let bestLabel: string | null = null;
  let bestSize = 0;
  let bestMin = Number.POSITIVE_INFINITY;
  for (const [label, size] of components.componentSizes) {
    const min = Number(label);
    if (size > bestSize || (size === bestSize && min < bestMin)) {
      bestLabel = label;
      bestSize = size;
      bestMin = min;
    }
  }
  return bestLabel === null ? null : { lccId: bestLabel, size: bestSize };
}

function emptyResult(
  key: StateFreshnessKey,
  reason: ChokepointEmptyReason,
  lccId: string | null,
  lccSize: number,
): ChokepointResult {
  return Object.freeze({
    key,
    lccId,
    lccSize,
    candidates: Object.freeze([]) as readonly ChokepointCandidate[],
    status: "empty",
    reason,
  });
}

/**
 * Discover articulation-point chokepoints in the largest weak component of the
 * composite active network. O((V + E) alpha(V)) for components plus O(V + E)
 * for the iterative Tarjan pass over the LCC.
 */
export function discoverChokepoints(
  snapshot: Pick<GraphSnapshot, "intersections" | "roads">,
  activity: CompositeActivity,
  options: ChokepointDiscoveryOptions = {},
): ChokepointResult {
  const scenarioRevision = activity.scenario.revision;
  const stressRevision = activity.stress.revision;
  const key: StateFreshnessKey = Object.freeze({
    scenarioRevision,
    stressRevision,
    originId: options.originId ?? null,
    destinationId: options.destinationId ?? null,
  });

  const components = options.components ?? computeActiveComponents(snapshot, activity);
  const lcc = selectLargestComponent(components);
  if (lcc === null) return emptyResult(key, "no-active-lcc", null, 0);

  // LCC members, ascending: the first is the DFS root (smallest Intersection ID).
  const members: IntersectionId[] = [];
  for (const [id, label] of components.componentIdByIntersection) {
    if (label === lcc.lccId) members.push(id);
  }
  members.sort((a, b) => a - b);
  const lccSize = members.length;
  const indexById = new Map<IntersectionId, number>();
  for (let i = 0; i < lccSize; i += 1) indexById.set(members[i]!, i);

  // Undirected multigraph edges of the LCC (compact arrays; self-loops dropped).
  const { roads } = snapshot;
  const edgeFrom: number[] = [];
  const edgeTo: number[] = [];
  const degree = new Int32Array(lccSize + 1);
  for (let r = 0; r < roads.length; r += 1) {
    const road = roads[r]!;
    if (road.fromId === road.toId || !isCompositeRoadActive(activity, road)) continue;
    const a = indexById.get(road.fromId);
    const b = indexById.get(road.toId);
    if (a === undefined || b === undefined) continue;
    edgeFrom.push(a);
    edgeTo.push(b);
    degree[a] = degree[a]! + 1;
    degree[b] = degree[b]! + 1;
  }
  const edgeCount = edgeFrom.length;
  const start = new Int32Array(lccSize + 1);
  for (let i = 0; i < lccSize; i += 1) start[i + 1] = start[i]! + degree[i]!;
  const fill = start.slice(0, lccSize);
  const adjNode = new Int32Array(edgeCount * 2);
  const adjEdge = new Int32Array(edgeCount * 2);
  for (let e = 0; e < edgeCount; e += 1) {
    const a = edgeFrom[e]!;
    const b = edgeTo[e]!;
    adjNode[fill[a]!] = b;
    adjEdge[fill[a]!] = e;
    fill[a] = fill[a]! + 1;
    adjNode[fill[b]!] = a;
    adjEdge[fill[b]!] = e;
    fill[b] = fill[b]! + 1;
  }

  // Iterative Tarjan from the root (index 0).
  const disc = new Int32Array(lccSize).fill(-1);
  const low = new Int32Array(lccSize);
  const subtreeSize = new Int32Array(lccSize);
  const detached = new Int32Array(lccSize);
  const childCounts = new Int32Array(lccSize);
  let clock = 0;

  const stack: TarjanFrame[] = [];
  const open = (nodeIndex: number, parentIndex: number | null, parentEdge: number | null): void => {
    disc[nodeIndex] = clock;
    low[nodeIndex] = clock;
    clock += 1;
    subtreeSize[nodeIndex] = 1;
    stack.push({
      node: members[nodeIndex]!,
      nodeIndex,
      parent: parentIndex === null ? null : members[parentIndex]!,
      parentEdge,
      nextEdgeIndex: start[nodeIndex]!,
      childCount: 0,
    });
  };

  open(0, null, null);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const v = frame.nodeIndex;
    if (frame.nextEdgeIndex < start[v + 1]!) {
      const slot = frame.nextEdgeIndex;
      frame.nextEdgeIndex += 1;
      const edge = adjEdge[slot]!;
      if (edge === frame.parentEdge) continue; // only the arrival edge; parallel roads are back edges
      const w = adjNode[slot]!;
      if (disc[w] === -1) {
        frame.childCount += 1;
        open(w, v, edge);
      } else if (disc[w]! < low[v]!) {
        low[v] = disc[w]!;
      }
      continue;
    }

    // Frame finished: fold it into its parent.
    stack.pop();
    childCounts[v] = frame.childCount;
    const parentFrame = stack[stack.length - 1];
    if (parentFrame === undefined) break;
    const p = parentFrame.nodeIndex;
    if (low[v]! < low[p]!) low[p] = low[v]!;
    subtreeSize[p] = subtreeSize[p]! + subtreeSize[v]!;
    if (low[v]! >= disc[p]!) detached[p] = detached[p]! + subtreeSize[v]!;
  }

  const denominator = Math.max(1, lccSize - 1);
  const candidates: ChokepointCandidate[] = [];
  for (let i = 0; i < lccSize; i += 1) {
    // Root: all other members detach only when it has two or more DFS children.
    const count = i === 0 ? (childCounts[0]! >= 2 ? lccSize - 1 : 0) : detached[i]!;
    if (count <= 0) continue;
    const intersectionId = members[i]!;
    candidates.push(
      Object.freeze({
        intersectionId,
        lccSize,
        detachedCount: count,
        detachedPercentage: (count / denominator) * 100,
        rankKey: Object.freeze([-count, intersectionId]) as readonly [number, number],
        scenarioRevision,
        stressRevision,
      }),
    );
  }
  candidates.sort((a, b) => b.detachedCount - a.detachedCount || a.intersectionId - b.intersectionId);

  if (candidates.length === 0) return emptyResult(key, "no-articulation-candidates", lcc.lccId, lccSize);
  return Object.freeze({
    key,
    lccId: lcc.lccId,
    lccSize,
    candidates: Object.freeze(candidates),
    status: "available",
    reason: null,
  });
}
