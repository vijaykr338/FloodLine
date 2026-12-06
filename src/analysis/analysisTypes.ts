/**
 * Shared result types for analysis modules (design.md, "Isolation diagnosis
 * and connectivity").
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { IntersectionId, RoadStatus } from "../data/graphTypes";
import type { ScenarioOverlay, StressOverlay } from "../scenario/scenarioTypes";

/**
 * A road leaving the origin-side reachable set that cannot be used: it is
 * `submerged`, or it leads into a flooded intersection (its own status is
 * then reported unchanged, so a `dry` or `frontier` road can appear here).
 */
export interface BlockingRoad {
  readonly roadOrdinal: number;
  readonly fromId: IntersectionId;
  readonly toId: IntersectionId;
  /** Scenario status of the road. */
  readonly status: RoadStatus;
  /**
   * Shortest active-network distance in meters from the origin to `fromId`
   * (the origin-side endpoint). `null` only when no origin distance exists.
   */
  readonly distanceFromOriginM: number | null;
}

export interface IsolationDiagnosis {
  /** Scenario revision the diagnosis was calculated from. */
  readonly scenarioRevision: number;
  /** Stress revision the diagnosis was calculated from; present only when a stress overlay was supplied. */
  readonly stressRevision?: number;
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
  /** Origin is an active (neither flooded nor stress-disabled) intersection of the graph. */
  readonly originReachable: boolean;
  /** Destination is active and the origin can reach it over directed active roads. */
  readonly destinationReachable: boolean;
  /** `String(minimum member id)` of the origin's weak active component, or null when the origin is flooded or unknown. */
  readonly originActiveComponentId: string | null;
  readonly destinationActiveComponentId: string | null;
  readonly activeIntersectionCount: number;
  /** Active intersections reachable from the origin, including the origin; 0 for a flooded origin. */
  readonly reachableFromOriginCount: number;
  /** Ordered by distance from origin, road length, then ordinal. */
  readonly blockingRoads: readonly BlockingRoad[];
  /** Intersections removed from the network by scenario flooding (stress-disabled ones are not counted); 0 when none are flooded. */
  readonly floodedIsolatedIntersectionCount: number;
  /** Audited distinct `Intersection.component_id` count of the source graph (150). */
  readonly verifiedComponentCount: number;
}

// ---------------------------------------------------------------------------
// Routes (design.md, "Route models and algorithms"; Requirement 6)
// ---------------------------------------------------------------------------

export type RouteKind = "baseline" | "flood-safe";

/** Input to the routing engine. Endpoints may be null before the user picks them. */
export interface RouteQuery {
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  readonly scenario: ScenarioOverlay;
  /**
   * FloodLine stress closures. When present, disabled intersections and every
   * road incident to one are excluded from both route kinds, a disabled
   * endpoint yields `no-route`, and results carry `stress.revision`. When
   * absent, behavior and results are exactly the flood-only ones.
   */
  readonly stress?: StressOverlay;
  /**
   * Temporary single-intersection block for route-impact probes: treated like
   * a disabled intersection for this query only. Never stored, never cloned
   * into an overlay, and such queries bypass the route cache.
   */
  readonly blockedIntersectionId?: IntersectionId | null;
}

/** A complete path with its metrics. Never describes a partial path. */
export interface RouteResult {
  readonly kind: RouteKind;
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
  /** Road ordinals in travel order; empty when origin equals destination. */
  readonly roadOrdinals: readonly number[];
  /** Intersection ids in travel order; `roadOrdinals.length + 1` entries. */
  readonly intersectionIds: readonly IntersectionId[];
  /** Sum of `ROAD.length_m` over `roadOrdinals`, in travel order. */
  readonly totalDistanceM: number;
  readonly roadCount: number;
  /** Scenario status of each path road; the three counts sum to `roadCount`. */
  readonly statusCounts: Readonly<Record<RoadStatus, number>>;
  /** `frontier` roads on the path, in travel order. */
  readonly frontierRoadOrdinals: readonly number[];
  readonly scenarioRevision: number;
  /** Stress revision of the query; present only when the query carried a stress overlay. */
  readonly stressRevision?: number;
}

export type RouteFailureReason =
  | "missing-origin"
  | "missing-destination"
  | "unknown-origin"
  | "unknown-destination"
  | "no-route";

/** `INVALID_ENDPOINT` for the four endpoint reasons, `NO_ROUTE` for `no-route` (design.md error table). */
export type RouteFailureCode = "INVALID_ENDPOINT" | "NO_ROUTE";

/** Explicit result when no complete path is available. Carries no path data. */
export interface NoRouteResult {
  readonly kind: RouteKind;
  readonly status: "no-route";
  readonly code: RouteFailureCode;
  readonly reason: RouteFailureReason;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  readonly scenarioRevision: number;
  /** Stress revision of the query; present only when the query carried a stress overlay. */
  readonly stressRevision?: number;
}

export type RouteOutcome = RouteResult | NoRouteResult;

/** Both route alternatives for one query. */
export interface RoutePair {
  readonly baseline: RouteOutcome;
  readonly floodSafe: RouteOutcome;
}

/** True for an explicit no-route (or invalid-endpoint) outcome. */
export function isNoRouteResult(outcome: RouteOutcome): outcome is NoRouteResult {
  return "status" in outcome && outcome.status === "no-route";
}
