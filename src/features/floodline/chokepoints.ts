/**
 * Critical junction ranking for the Command Center.
 *
 * Two corrections to the raw articulation ranking, both pure and deterministic:
 *
 * 1. Leaf-node inversion. The DFS detached count of a candidate is the subtree on the DFS side,
 *    which can be almost the whole network when the candidate sits at the edge of the traversal.
 *    The island that is actually severed is the smaller side:
 *    `detachedNodes = min(severedSize, totalActive - 1 - severedSize)`. A dead end on the perimeter
 *    then ranks at its true size of 1 and never at the top.
 *
 * 2. Corridor priority. Only junctions on the origin-destination routes, or within `CORRIDOR_HOPS`
 *    road hops of them, are eligible for the top list.
 *
 * The top list takes the best junction from each route-impact class (hard cut, detour, network
 * bridge), so a closure that cuts the corridor and a closure that only lengthens the route both
 * appear. Within a class the ordering is by severed size (hard cut and bridge) or route delta
 * (detour), then by ascending Intersection ID.
 *
 * Pure: no React, Leaflet, or RelateDB imports.
 */
import { isNoRouteResult, type RouteOutcome } from "../../analysis/analysisTypes";
import type { RouteAwareImpact, RouteAwareImpactLabel } from "../../analysis/routeImpact";
import { getIntersectionLandmark } from "../../data/ashevilleLandmarks";
import type { GraphIndexes, IntersectionId } from "../../data/graphTypes";

/** Road hops from the origin-destination routes within which a junction counts as corridor. */
export const CORRIDOR_HOPS = 2;

export type CriticalClass = "hard_cut" | "detour" | "network_bridge";

const CLASS_ORDER: readonly CriticalClass[] = ["hard_cut", "detour", "network_bridge"];

export function isCriticalClass(label: RouteAwareImpactLabel): label is CriticalClass {
  return label === "hard_cut" || label === "detour" || label === "network_bridge";
}

/** Size of the smaller side of an articulation point: `min(severedSize, totalActive - 1 - severedSize)`. */
export function balancedSeveredNodes(severedSize: number, totalActive: number): number {
  return Math.max(0, Math.min(severedSize, totalActive - 1 - severedSize));
}

/** Intersections on the given routes plus everything within `hops` road hops of them, in either direction. */
export function corridorIntersections(
  routes: readonly (RouteOutcome | null)[],
  indexes: Pick<GraphIndexes, "roadsByFrom" | "roadsByTo">,
  hops: number = CORRIDOR_HOPS,
): Set<IntersectionId> {
  const reached = new Set<IntersectionId>();
  let frontier: IntersectionId[] = [];
  for (const route of routes) {
    if (route === null || isNoRouteResult(route)) continue;
    for (const id of route.intersectionIds) {
      if (reached.has(id)) continue;
      reached.add(id);
      frontier.push(id);
    }
  }
  for (let depth = 0; depth < hops; depth += 1) {
    const next: IntersectionId[] = [];
    for (const id of frontier) {
      for (const road of [...(indexes.roadsByFrom.get(id) ?? []), ...(indexes.roadsByTo.get(id) ?? [])]) {
        for (const other of [road.fromId, road.toId]) {
          if (reached.has(other)) continue;
          reached.add(other);
          next.push(other);
        }
      }
    }
    frontier = next;
  }
  return reached;
}

export interface CriticalJunction {
  /** 1 is the most severe class present (hard cut, then detour, then bridge). */
  readonly rank: number;
  readonly intersectionId: IntersectionId;
  /** Landmark name when one exists, otherwise `Intersection #<id>`. */
  readonly name: string;
  readonly label: CriticalClass;
  /** Balanced severed island size; 0 for a detour that cuts no intersections. */
  readonly severedNodes: number;
  /** Stressed replacement route minus the current route, or null when there is no replacement. */
  readonly detourDeltaM: number | null;
  readonly onSafeRoute: boolean;
}

export interface CriticalJunctionInput {
  readonly impacts: readonly RouteAwareImpact[];
  readonly lccSize: number;
  readonly corridor: ReadonlySet<IntersectionId>;
  readonly safeRouteIds: ReadonlySet<IntersectionId>;
  readonly endpointIds: readonly IntersectionId[];
  readonly limit?: number;
}

interface Scored {
  readonly impact: RouteAwareImpact;
  readonly severed: number;
}

function junctionName(id: IntersectionId): string {
  const landmark = getIntersectionLandmark(id);
  return landmark === null ? `Intersection #${id}` : landmark.name;
}

/** Best junctions of each class, round-robin in class order, so no single class fills the list. */
export function selectCriticalJunctions(input: CriticalJunctionInput): CriticalJunction[] {
  const limit = input.limit ?? 3;
  const endpoints = new Set<IntersectionId>(input.endpointIds);
  const pools = new Map<CriticalClass, Scored[]>(CLASS_ORDER.map((label) => [label, []]));
  for (const impact of input.impacts) {
    if (!isCriticalClass(impact.label)) continue;
    if (!input.corridor.has(impact.candidateId) || endpoints.has(impact.candidateId)) continue;
    const severed = balancedSeveredNodes(impact.detachedCount, input.lccSize);
    if (impact.label === "network_bridge" && severed === 0) continue;
    pools.get(impact.label)?.push({ impact, severed });
  }
  for (const label of CLASS_ORDER) {
    pools.get(label)?.sort((a, b) => {
      if (label === "detour") {
        const delta = (b.impact.distanceDeltaM ?? 0) - (a.impact.distanceDeltaM ?? 0);
        if (delta !== 0) return delta;
      } else if (b.severed !== a.severed) {
        return b.severed - a.severed;
      }
      return a.impact.candidateId - b.impact.candidateId;
    });
  }

  const picked: { label: CriticalClass; scored: Scored }[] = [];
  const cursors = new Map<CriticalClass, number>(CLASS_ORDER.map((label) => [label, 0]));
  while (picked.length < limit) {
    let advanced = false;
    for (const label of CLASS_ORDER) {
      if (picked.length >= limit) break;
      const pool = pools.get(label) ?? [];
      const at = cursors.get(label) ?? 0;
      if (at >= pool.length) continue;
      cursors.set(label, at + 1);
      picked.push({ label, scored: pool[at] as Scored });
      advanced = true;
    }
    if (!advanced) break;
  }

  return picked.map(({ label, scored }, index) => {
    const id = scored.impact.candidateId;
    return Object.freeze({
      rank: index + 1,
      intersectionId: id,
      name: junctionName(id),
      label,
      severedNodes: scored.severed,
      detourDeltaM: scored.impact.distanceDeltaM ?? null,
      onSafeRoute: input.safeRouteIds.has(id),
    });
  });
}
