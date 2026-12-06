/**
 * Active-network connectivity (design.md, "Isolation diagnosis and
 * connectivity").
 *
 * Active network: intersections whose overlay node state is not `flooded`
 * and ROAD relationships whose overlay status is not `submerged` and whose two
 * endpoints are both active. Overlay entries that are absent mean "active" and
 * "dry" (the same convention as the property-test reference helpers).
 *
 * - `computeActiveComponents`: weak connected components (road direction
 *   ignored) over the active network, via union-find on dense indexes. No
 *   recursion, so 20,896 intersections cannot overflow the stack.
 *   Component ids are `String(minimum member intersection id)`, which is
 *   stable and independent of record order. Flooded intersections belong to
 *   no component. The audited `Intersection.component_id` is a separate
 *   source summary and is never used here.
 * - `computeDirectedReachability`: iterative BFS over active roads, forward
 *   (who the start can reach) or reverse (who can reach the start).
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphIndexes, GraphSnapshot, IntersectionId, RoadRecord } from "../data/graphTypes";
import { isCompositeIntersectionActive, isCompositeRoadActive } from "../scenario/classifyScenario";
import type { CompositeActivity } from "../scenario/classifyScenario";
import type { ScenarioOverlay, StressOverlay } from "../scenario/scenarioTypes";

/** The overlay parts connectivity reads. */
export type ConnectivityOverlay = Pick<ScenarioOverlay, "nodeState" | "roadState">;

/**
 * What connectivity can be evaluated against: the flood scenario alone (the
 * original behavior) or a `CompositeActivity` (scenario plus stress closures).
 * With a composite, a disabled intersection is inactive and every road
 * incident to one is inactive, in addition to the scenario rules. Neither
 * overlay is read-modified.
 */
export type ConnectivityActivity = ConnectivityOverlay | CompositeActivity;

/** True when `activity` is a `CompositeActivity` (scenario plus stress) rather than a bare scenario overlay. */
export function isCompositeActivity(activity: ConnectivityActivity): activity is CompositeActivity {
  return "stress" in activity && "scenario" in activity;
}

/** The flood-scenario part of an activity. */
function scenarioPartOf(activity: ConnectivityActivity): ConnectivityOverlay {
  return isCompositeActivity(activity) ? activity.scenario : activity;
}

/** The index parts reachability reads. */
export type ReachabilityIndexes = Pick<GraphIndexes, "roadsByFrom" | "roadsByTo">;

export type ReachabilityDirection = "forward" | "reverse";

export interface ActiveComponents {
  /** Component id (`String(minimum member id)`) for every active intersection. Flooded intersections are absent. */
  readonly componentIdByIntersection: ReadonlyMap<number, string>;
  /** Member count per component id. Sizes sum to `activeIntersectionCount`. */
  readonly componentSizes: ReadonlyMap<string, number>;
  readonly componentCount: number;
  /** 0 when there are no active intersections. */
  readonly largestComponentSize: number;
  readonly activeIntersectionCount: number;
  /** Intersections in the snapshot that are not active. */
  readonly floodedIntersectionCount: number;
}

/** True unless the scenario marks the intersection `flooded` or (composite) stress disabled it. */
export function isIntersectionActive(overlay: ConnectivityActivity, id: IntersectionId): boolean {
  if (isCompositeActivity(overlay)) return isCompositeIntersectionActive(overlay, id);
  return overlay.nodeState.get(id) !== "flooded";
}

/** True when the road is not `submerged` and both endpoints are active (so no disabled-incident road is active). */
export function isRoadActive(overlay: ConnectivityActivity, road: RoadRecord): boolean {
  if (isCompositeActivity(overlay)) return isCompositeRoadActive(overlay, road);
  return (
    overlay.roadState.get(road.ordinal) !== "submerged" &&
    isIntersectionActive(overlay, road.fromId) &&
    isIntersectionActive(overlay, road.toId)
  );
}

/**
 * Weak components of the active network. O((V + E) * alpha(V)).
 * Roads that reference unknown intersections are ignored.
 *
 * Pass a `CompositeActivity` as `overlay`, or a `ScenarioOverlay` plus an
 * optional `stress` overlay, to compute over the composite network: disabled
 * intersections are members of no component and roads incident to them join
 * nothing. With neither, the result equals the flood-only computation.
 * `floodedIntersectionCount` is the count of intersections that are not
 * active, which includes disabled ones when stress is supplied.
 */
export function computeActiveComponents(
  snapshot: Pick<GraphSnapshot, "intersections" | "roads">,
  overlay: ScenarioOverlay | CompositeActivity,
  stress?: StressOverlay,
): ActiveComponents {
  const { intersections, roads } = snapshot;
  const activity: ConnectivityActivity =
    isCompositeActivity(overlay) || stress === undefined ? overlay : { scenario: overlay, stress };
  const roadState = scenarioPartOf(activity).roadState;

  // Dense indexes for active intersections only.
  const indexById = new Map<IntersectionId, number>();
  const activeIds: IntersectionId[] = [];
  for (let i = 0; i < intersections.length; i += 1) {
    const id = intersections[i]!.id;
    if (isIntersectionActive(activity, id) && !indexById.has(id)) {
      indexById.set(id, activeIds.length);
      activeIds.push(id);
    }
  }
  const activeCount = activeIds.length;

  const parent = new Int32Array(activeCount);
  for (let i = 0; i < activeCount; i += 1) parent[i] = i;

  const find = (start: number): number => {
    let root = start;
    while (parent[root] !== root) root = parent[root]!;
    // Path compression.
    let node = start;
    while (parent[node] !== root) {
      const next = parent[node]!;
      parent[node] = root;
      node = next;
    }
    return root;
  };

  for (let i = 0; i < roads.length; i += 1) {
    const road = roads[i]!;
    if (roadState.get(road.ordinal) === "submerged") continue;
    const a = indexById.get(road.fromId);
    const b = indexById.get(road.toId);
    if (a === undefined || b === undefined) continue;
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  }

  // Minimum member id per root (ids can exceed 32 bits, hence Float64Array).
  const minIdByRoot = new Float64Array(activeCount).fill(Number.POSITIVE_INFINITY);
  const sizeByRoot = new Int32Array(activeCount);
  for (let i = 0; i < activeCount; i += 1) {
    const root = find(i);
    sizeByRoot[root] = sizeByRoot[root]! + 1;
    if (activeIds[i]! < minIdByRoot[root]!) minIdByRoot[root] = activeIds[i]!;
  }

  const labelByRoot: string[] = new Array<string>(activeCount);
  const componentSizes = new Map<string, number>();
  let largest = 0;
  for (let i = 0; i < activeCount; i += 1) {
    if (parent[i] !== i) continue;
    const label = String(minIdByRoot[i]);
    labelByRoot[i] = label;
    const size = sizeByRoot[i]!;
    componentSizes.set(label, size);
    if (size > largest) largest = size;
  }

  const componentIdByIntersection = new Map<IntersectionId, string>();
  for (let i = 0; i < activeCount; i += 1) {
    componentIdByIntersection.set(activeIds[i]!, labelByRoot[find(i)]!);
  }

  return {
    componentIdByIntersection,
    componentSizes,
    componentCount: componentSizes.size,
    largestComponentSize: largest,
    activeIntersectionCount: activeCount,
    floodedIntersectionCount: intersections.length - activeCount,
  };
}

/**
 * Intersections reachable from `startId` over active roads (iterative BFS).
 * `forward` follows `fromId -> toId`; `reverse` follows roads backwards, so the
 * result is every intersection that can reach `startId`. The set includes
 * `startId` itself. A flooded or unknown start yields an empty set.
 */
export function computeDirectedReachability(
  indexes: ReachabilityIndexes,
  overlay: ConnectivityActivity,
  startId: IntersectionId,
  direction: ReachabilityDirection,
): Set<IntersectionId> {
  const reached = new Set<IntersectionId>();
  const adjacency = direction === "forward" ? indexes.roadsByFrom : indexes.roadsByTo;
  if (!adjacency.has(startId) || !isIntersectionActive(overlay, startId)) return reached;

  reached.add(startId);
  const queue: IntersectionId[] = [startId];
  for (let head = 0; head < queue.length; head += 1) {
    const roadsHere = adjacency.get(queue[head]!);
    if (roadsHere === undefined) continue;
    for (let i = 0; i < roadsHere.length; i += 1) {
      const road = roadsHere[i]!;
      const next = direction === "forward" ? road.toId : road.fromId;
      if (reached.has(next) || !isRoadActive(overlay, road)) continue;
      reached.add(next);
      queue.push(next);
    }
  }
  return reached;
}

/** Everything reachable from the origin along directed active roads. */
export function computeReachableFromOrigin(
  indexes: ReachabilityIndexes,
  overlay: ConnectivityActivity,
  originId: IntersectionId,
): Set<IntersectionId> {
  return computeDirectedReachability(indexes, overlay, originId, "forward");
}

/** Everything that can reach the destination along directed active roads. */
export function computeReachingDestination(
  indexes: ReachabilityIndexes,
  overlay: ConnectivityActivity,
  destinationId: IntersectionId,
): Set<IntersectionId> {
  return computeDirectedReachability(indexes, overlay, destinationId, "reverse");
}
