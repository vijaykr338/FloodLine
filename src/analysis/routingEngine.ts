/**
 * Routing engine (Requirement 6; design.md, "Route models and algorithms").
 *
 * `createRoutingEngine(indexes).computeRoutes(query)` returns the baseline and
 * flood-safe alternatives for one origin/destination pair under one scenario
 * overlay. Each is a complete `RouteResult` or an explicit `NoRouteResult`;
 * a partial path is never returned.
 *
 * - Baseline: shortest path by `ROAD.length_m` over every directed road,
 *   whatever its scenario status (6.3). Metrics still report each path road's
 *   scenario status.
 * - Flood-safe: the same search with every road whose scenario status is
 *   `submerged` excluded; `frontier` roads stay eligible and are listed in
 *   `frontierRoadOrdinals` (6.4). Only roads are filtered, matching
 *   `floodSafeRoadFilter`.
 * - Endpoints are validated before searching. A null/undefined endpoint gives
 *   reason `missing-origin` / `missing-destination`; an id that is not an
 *   audited intersection gives `unknown-origin` / `unknown-destination`
 *   (code `INVALID_ENDPOINT`). The origin is reported first when both are bad.
 *   Both route kinds then carry the same failure. Valid endpoints with no
 *   path give reason `no-route` (code `NO_ROUTE`) for the kind that has none (6.5).
 * - Stress (FloodLine): `query.stress` excludes every disabled intersection
 *   and every road incident to one from both kinds (baseline still allows
 *   dry/frontier/submerged roads; flood-safe still only dry/frontier). A
 *   disabled endpoint gives `no-route` (code `NO_ROUTE`), so the isolation
 *   diagnosis path still applies. Results carry `stressRevision` only when a
 *   stress overlay was supplied; otherwise they are identical to the
 *   flood-only results. `query.blockedIntersectionId` blocks one more
 *   intersection for that query only (route-impact probes); such queries
 *   bypass the cache and nothing is cloned.
 * - Cache key: `(scenarioRevision, stressRevision, originId, destinationId, routeKind)`. The
 *   whole cache is dropped as soon as a query arrives with a different
 *   scenario revision (6.6), so no result from a previous scenario is ever
 *   returned. It is also dropped if the same revision arrives with a
 *   different overlay object, or when the stress revision or stress overlay
 *   object changes, since results derive from the overlays. Endpoint
 *   failures are cheap and not cached. Cached outcomes are frozen.
 *
 * `diagnoseNoRoute` composes `diagnoseIsolation` for a no-route outcome so the
 * UI can show the Isolation_Diagnosis instead of a partial path (6.5).
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphIndexes, GraphSnapshot, IntersectionId } from "../data/graphTypes";
import type { ScenarioOverlay, StressOverlay } from "../scenario/scenarioTypes";
import type {
  IsolationDiagnosis,
  NoRouteResult,
  RouteFailureReason,
  RouteKind,
  RouteOutcome,
  RoutePair,
  RouteQuery,
} from "./analysisTypes";
import { isNoRouteResult } from "./analysisTypes";
import type { ActiveComponents } from "./connectedComponents";
import { diagnoseIsolation } from "./isolationDiagnosis";
import { assembleRouteResult, roadsByOrdinalFor } from "./routeMetrics";
import { baselineRoadFilter, floodSafeRoadFilter, shortestPath } from "./shortestPath";

export type { NoRouteResult, RouteKind, RouteOutcome, RoutePair, RouteQuery, RouteResult } from "./analysisTypes";
export { isNoRouteResult } from "./analysisTypes";

// ---------------------------------------------------------------------------
// Endpoint validation
// ---------------------------------------------------------------------------

export type EndpointValidation =
  | { readonly ok: true; readonly originId: IntersectionId; readonly destinationId: IntersectionId }
  | { readonly ok: false; readonly reason: Extract<RouteFailureReason, "missing-origin" | "missing-destination" | "unknown-origin" | "unknown-destination"> };

/** Checks that both endpoints are present and are audited intersections. */
export function validateEndpoints(
  indexes: Pick<GraphIndexes, "intersectionById">,
  originId: IntersectionId | null | undefined,
  destinationId: IntersectionId | null | undefined,
): EndpointValidation {
  if (originId === null || originId === undefined) return { ok: false, reason: "missing-origin" };
  if (destinationId === null || destinationId === undefined) return { ok: false, reason: "missing-destination" };
  if (!indexes.intersectionById.has(originId)) return { ok: false, reason: "unknown-origin" };
  if (!indexes.intersectionById.has(destinationId)) return { ok: false, reason: "unknown-destination" };
  return { ok: true, originId, destinationId };
}

function noRoute(
  kind: RouteKind,
  reason: RouteFailureReason,
  originId: IntersectionId | null | undefined,
  destinationId: IntersectionId | null | undefined,
  scenarioRevision: number,
  stressRevision?: number,
): NoRouteResult {
  return Object.freeze({
    kind,
    status: "no-route",
    code: reason === "no-route" ? "NO_ROUTE" : "INVALID_ENDPOINT",
    reason,
    originId: originId ?? null,
    destinationId: destinationId ?? null,
    scenarioRevision,
    ...(stressRevision === undefined ? {} : { stressRevision }),
  });
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export interface RoutingEngine {
  /** Baseline and flood-safe alternatives for the query. */
  computeRoutes(query: RouteQuery): RoutePair;
  /** One route kind for the query. */
  computeRoute(query: RouteQuery, kind: RouteKind): RouteOutcome;
  /** Drops every cached route. */
  clearCache(): void;
  /** Cached route count (for diagnostics and tests). */
  readonly cacheSize: number;
  /** Scenario revision the cache currently holds, or null when empty. */
  readonly cachedRevision: number | null;
  /** Stress revision the cache holds; null when empty or the last query carried no stress overlay. */
  readonly cachedStressRevision: number | null;
}

export function createRoutingEngine(indexes: GraphIndexes): RoutingEngine {
  const roadsByOrdinal = roadsByOrdinalFor(indexes);
  let cache = new Map<string, RouteOutcome>();
  let cachedRevision: number | null = null;
  let cachedOverlay: ScenarioOverlay | null = null;
  let cachedStress: StressOverlay | null = null;
  let cachedStressRevision: number | null = null;

  /** Drops the cache when the scenario revision/object or the stress revision/object changes. */
  const syncCache = (overlay: ScenarioOverlay, stress: StressOverlay | undefined): void => {
    const stressRevision = stress === undefined ? null : stress.revision;
    if (
      cachedRevision !== overlay.revision ||
      cachedOverlay !== overlay ||
      cachedStressRevision !== stressRevision ||
      cachedStress !== (stress ?? null)
    ) {
      cache = new Map();
      cachedRevision = overlay.revision;
      cachedOverlay = overlay;
      cachedStressRevision = stressRevision;
      cachedStress = stress ?? null;
    }
  };

  const search = (
    kind: RouteKind,
    originId: IntersectionId,
    destinationId: IntersectionId,
    overlay: ScenarioOverlay,
    stress: StressOverlay | undefined,
    blockedIntersectionId: IntersectionId | null,
  ): RouteOutcome => {
    const found = shortestPath(indexes, originId, destinationId, {
      roadFilter: kind === "baseline" ? baselineRoadFilter : floodSafeRoadFilter(overlay),
      ...(stress === undefined ? {} : { stress }),
      blockedIntersectionId,
    });
    if (!found.found) return noRoute(kind, found.reason, originId, destinationId, overlay.revision, stress?.revision);
    return assembleRouteResult({
      kind,
      path: found,
      roadsByOrdinal,
      overlay,
      ...(stress === undefined ? {} : { stressRevision: stress.revision }),
    });
  };

  const computeRoute = (query: RouteQuery, kind: RouteKind): RouteOutcome => {
    const overlay = query.scenario;
    const stress = query.stress;
    const blocked = query.blockedIntersectionId ?? null;
    syncCache(overlay, stress);

    const endpoints = validateEndpoints(indexes, query.originId, query.destinationId);
    if (!endpoints.ok) {
      return noRoute(kind, endpoints.reason, query.originId, query.destinationId, overlay.revision, stress?.revision);
    }

    // Probe queries (a temporary blocked node) are neither read from nor written to the cache.
    if (blocked !== null) return search(kind, endpoints.originId, endpoints.destinationId, overlay, stress, blocked);

    const stressKey = stress === undefined ? "-" : String(stress.revision);
    const key = `${String(overlay.revision)}|${stressKey}|${String(endpoints.originId)}|${String(endpoints.destinationId)}|${kind}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;

    const outcome = search(kind, endpoints.originId, endpoints.destinationId, overlay, stress, null);
    cache.set(key, outcome);
    return outcome;
  };

  return {
    computeRoute,
    computeRoutes(query) {
      return { baseline: computeRoute(query, "baseline"), floodSafe: computeRoute(query, "flood-safe") };
    },
    clearCache() {
      cache = new Map();
      cachedRevision = null;
      cachedOverlay = null;
      cachedStress = null;
      cachedStressRevision = null;
    },
    get cacheSize() {
      return cache.size;
    },
    get cachedRevision() {
      return cachedRevision;
    },
    get cachedStressRevision() {
      return cachedStressRevision;
    },
  };
}

// ---------------------------------------------------------------------------
// Isolation diagnosis for no-route results (Requirement 6.5)
// ---------------------------------------------------------------------------

/**
 * Isolation diagnosis for an outcome with no path between valid endpoints.
 * Returns null when the outcome is a route, or when it failed on a missing or
 * unknown endpoint (there is nothing to diagnose). The diagnosis carries
 * `overlay.revision`; pass the overlay the outcome was computed from.
 * Pass `components` when already computed for the same snapshot and overlay.
 */
export function diagnoseNoRoute(
  snapshot: Pick<GraphSnapshot, "intersections" | "roads" | "inventory">,
  indexes: GraphIndexes,
  overlay: ScenarioOverlay,
  outcome: RouteOutcome,
  components?: ActiveComponents,
  stress?: StressOverlay,
): IsolationDiagnosis | null {
  if (!isNoRouteResult(outcome) || outcome.reason !== "no-route") return null;
  if (outcome.originId === null || outcome.destinationId === null) return null;
  return diagnoseIsolation(snapshot, indexes, overlay, outcome.originId, outcome.destinationId, components, stress);
}
