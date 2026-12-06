/**
 * Route-aware chokepoint impact (design.md, "Chokepoint and impact models" and
 * "Route-probing strategy"; Requirements 8.5-8.8, 14.5-14.12, 17.3, 17.6-17.7).
 *
 * The articulation candidates from `chokepointDiscovery.ts` say what a closure
 * does to the network; this module says what it does to the current
 * flood-safe route between the selected endpoints.
 *
 * Probe set
 * - The current flood-safe route is computed once (or supplied by the caller).
 * - The probe set is the deduplicated union, keyed by Intersection ID, of
 *   (a) every emitted LCC articulation candidate and (b) every intermediate
 *   intersection of that route. Route endpoints are NOT added just because they
 *   are endpoints; an endpoint that is an emitted articulation candidate is in
 *   (a) and is probed like any other member (blocking it makes the route
 *   disappear, so it is `hard_cut`).
 * - Members are probed in ascending Intersection ID order. Each probe is one
 *   `computeRoute(..., "flood-safe")` call with `blockedIntersectionId`, which
 *   bypasses the route cache and never clones or mutates the snapshot, the
 *   scenario overlay, or the stress overlay.
 * - Off-route shortcut: closing an intersection that is not on the current
 *   route cannot change it. The current path is still a valid path in the
 *   reduced network, and it is the minimum of the (total) tie-break order over
 *   the larger network, so it is the minimum over the subset too. Such members
 *   are therefore classified with replacement = current distance (delta 0)
 *   without a search. Only on-route members (including endpoints that are
 *   emitted candidates) run a search. This is result-identical to probing every
 *   member and keeps a ~7,000-candidate LCC within the performance budget
 *   (Requirement 17.3, 17.7).
 *
 * Classification (first match wins)
 * 1. no replacement flood-safe route          -> `hard_cut`
 * 2. replacement - current >= 500 m           -> `detour`
 * 3. emitted articulation with detached > 0   -> `network_bridge`
 * 4. otherwise                                -> `no-significant-route-impact`
 * Every probed member carries `currentDistanceM`; when a replacement route
 * exists it also carries `replacementDistanceM` and `distanceDeltaM`,
 * whichever candidate source it came from (and whichever label it received).
 *
 * Result representation
 * - `impacts` is in candidate order: first one impact per emitted articulation
 *   candidate, exactly in the discovery ranking order (labels never reorder
 *   it); then one impact per route-intermediate intersection that is NOT an
 *   articulation candidate, in ascending Intersection ID. These appended
 *   impacts have `detachedCount` 0 and `detachedPercentage` 0 and can only be
 *   `hard_cut`, `detour`, or `no-significant-route-impact`. Order is
 *   deterministic for equal inputs.
 * - `reason` is `candidate-closure` for `hard_cut`, `no-current-flood-safe-route`
 *   for `unavailable`, and null otherwise. `analysis-failed` is part of the
 *   design's union but is never produced here: a failing probe throws.
 *
 * No current flood-safe route (missing/invalid endpoints, disabled endpoint, or
 * no path): no probe runs; every articulation candidate becomes
 * `unavailable` / `no-current-flood-safe-route` with its detached count and
 * percentage retained and null distances. `complete` is false. Nothing is
 * labelled `hard_cut` or `detour` in this case.
 *
 * Probe failure: if the routing engine throws, or returns an outcome that is
 * not a complete route or a plain `no-route` (for example an invalid-endpoint
 * result), `RouteImpactProbeError` is thrown. No label is guessed; the caller
 * (the analysis coordinator) rejects the result for the current key.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphSnapshot, IntersectionId } from "../data/graphTypes";
import type { ScenarioOverlay, StressOverlay } from "../scenario/scenarioTypes";
import type { ActiveComponents } from "./connectedComponents";
import { discoverChokepoints } from "./chokepointDiscovery";
import type { ChokepointCandidate, ChokepointResult, StateFreshnessKey } from "./chokepointDiscovery";
import { isNoRouteResult } from "./analysisTypes";
import type { RouteOutcome, RouteResult } from "./analysisTypes";
import type { RoutingEngine } from "./routingEngine";

/** Minimum flood-safe distance increase (meters) that makes a closure a `detour` (Requirement 14.7). */
export const DETOUR_THRESHOLD_M = 500;

export type RouteAwareImpactLabel =
  | "hard_cut"
  | "detour"
  | "network_bridge"
  | "no-significant-route-impact"
  | "unavailable";

export interface RouteAwareImpact {
  readonly candidateId: IntersectionId;
  readonly label: RouteAwareImpactLabel;
  readonly currentDistanceM: number | null;
  readonly replacementDistanceM: number | null;
  readonly distanceDeltaM: number | null;
  readonly detachedCount: number;
  readonly detachedPercentage: number;
  readonly reason: "no-current-flood-safe-route" | "candidate-closure" | "analysis-failed" | null;
  readonly key: StateFreshnessKey;
}

export interface RouteAwareImpactResult {
  readonly key: StateFreshnessKey;
  /** Articulation candidates in discovery order, then route-intermediate extras in ascending ID. */
  readonly impacts: readonly RouteAwareImpact[];
  /** False when route-aware status is unavailable (no current flood-safe route); true once every member was probed. */
  readonly complete: boolean;
}

/** Durations of the route-impact phases of one run, in milliseconds. */
export interface RouteImpactTimings {
  /** Union construction (route-intermediate extraction, dedupe, ordering). */
  readonly unionMs: number;
  /** All candidate probes. */
  readonly probesMs: number;
}

export interface RouteAwareImpactComputation extends RouteAwareImpactResult {
  /** Intersection IDs of the probe union, ascending; empty when unavailable. */
  readonly probedIds: readonly IntersectionId[];
  /** Members that actually ran a routing search (on-route members; see the off-route shortcut). */
  readonly searchCount: number;
  readonly timings: RouteImpactTimings;
}

/** A candidate probe could not be classified; the current-key analysis must fail. */
export class RouteImpactProbeError extends Error {
  readonly candidateId: IntersectionId;
  override readonly cause: unknown;

  constructor(candidateId: IntersectionId, detail: string, cause?: unknown) {
    super(`Route-impact probe failed for intersection ${String(candidateId)}: ${detail}`);
    this.name = "RouteImpactProbeError";
    this.candidateId = candidateId;
    this.cause = cause;
  }
}

export interface RouteAwareImpactInput {
  /** Only `computeRoute` is used. */
  readonly routing: Pick<RoutingEngine, "computeRoute">;
  readonly scenario: ScenarioOverlay;
  readonly stress: StressOverlay;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  readonly chokepoints: ChokepointResult;
  /**
   * The current flood-safe outcome for the same scenario, stress, and endpoints
   * (computed once by the caller). `null` means endpoints are not both set.
   * Omit to have it computed here.
   */
  readonly currentRoute?: RouteOutcome | null;
  /** Clock in ms; defaults to `performance.now()` / `Date.now()`. */
  readonly now?: () => number;
}

const defaultNow = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

/**
 * Intermediate intersections of a route (everything except its first and last
 * entry), deduplicated, in ascending ID. Endpoints are excluded.
 */
export function routeIntermediateIds(route: RouteResult): readonly IntersectionId[] {
  const ids = new Set<IntersectionId>();
  const last = route.intersectionIds.length - 1;
  for (let i = 1; i < last; i += 1) ids.add(route.intersectionIds[i]!);
  // A route never revisits an endpoint, but keep the endpoint exclusion explicit.
  ids.delete(route.originId);
  ids.delete(route.destinationId);
  return [...ids].sort((a, b) => a - b);
}

/**
 * Deduplicated union of emitted articulation candidate IDs and route
 * intermediates, in ascending Intersection ID order.
 */
export function buildProbeUnion(
  candidates: readonly Pick<ChokepointCandidate, "intersectionId">[],
  route: RouteResult,
): readonly IntersectionId[] {
  const union = new Set<IntersectionId>(routeIntermediateIds(route));
  for (const candidate of candidates) union.add(candidate.intersectionId);
  return [...union].sort((a, b) => a - b);
}

/** Classification of one probe outcome against the current route distance (precedence in the file header). */
export function classifyProbe(
  currentDistanceM: number,
  replacementDistanceM: number | null,
  detachedCount: number,
): { readonly label: Exclude<RouteAwareImpactLabel, "unavailable">; readonly distanceDeltaM: number | null } {
  if (replacementDistanceM === null) return { label: "hard_cut", distanceDeltaM: null };
  const distanceDeltaM = replacementDistanceM - currentDistanceM;
  if (distanceDeltaM >= DETOUR_THRESHOLD_M) return { label: "detour", distanceDeltaM };
  if (detachedCount > 0) return { label: "network_bridge", distanceDeltaM };
  return { label: "no-significant-route-impact", distanceDeltaM };
}

/** Route-aware impacts for the probe union; see the file header for the contract. */
export function computeRouteAwareImpacts(input: RouteAwareImpactInput): RouteAwareImpactComputation {
  const { routing, scenario, stress, originId, destinationId, chokepoints } = input;
  const now = input.now ?? defaultNow;
  const key: StateFreshnessKey = Object.freeze({
    scenarioRevision: scenario.revision,
    stressRevision: stress.revision,
    originId,
    destinationId,
  });
  const candidates = chokepoints.candidates;

  let currentRoute: RouteOutcome | null;
  if (input.currentRoute !== undefined) {
    currentRoute = input.currentRoute;
  } else if (originId === null || destinationId === null) {
    currentRoute = null;
  } else {
    currentRoute = routing.computeRoute({ originId, destinationId, scenario, stress }, "flood-safe");
  }

  if (currentRoute === null || isNoRouteResult(currentRoute)) {
    const impacts = candidates.map((candidate) =>
      Object.freeze<RouteAwareImpact>({
        candidateId: candidate.intersectionId,
        label: "unavailable",
        currentDistanceM: null,
        replacementDistanceM: null,
        distanceDeltaM: null,
        detachedCount: candidate.detachedCount,
        detachedPercentage: candidate.detachedPercentage,
        reason: "no-current-flood-safe-route",
        key,
      }),
    );
    return Object.freeze({
      key,
      impacts: Object.freeze(impacts),
      complete: false,
      probedIds: Object.freeze([]) as readonly IntersectionId[],
      searchCount: 0,
      timings: Object.freeze({ unionMs: 0, probesMs: 0 }),
    });
  }

  const route = currentRoute;
  const currentDistanceM = route.totalDistanceM;
  const candidateById = new Map<IntersectionId, ChokepointCandidate>();
  for (const candidate of candidates) candidateById.set(candidate.intersectionId, candidate);

  const unionStart = now();
  const probeIds = buildProbeUnion(candidates, route);
  const unionMs = now() - unionStart;

  const probesStart = now();
  const onRoute = new Set<IntersectionId>(route.intersectionIds);
  let searchCount = 0;
  const byId = new Map<IntersectionId, RouteAwareImpact>();
  for (const candidateId of probeIds) {
    let outcome: RouteOutcome | null = null;
    if (onRoute.has(candidateId)) {
      searchCount += 1;
      try {
        outcome = routing.computeRoute(
          { originId: route.originId, destinationId: route.destinationId, scenario, stress, blockedIntersectionId: candidateId },
          "flood-safe",
        );
      } catch (error) {
        throw new RouteImpactProbeError(candidateId, error instanceof Error ? error.message : String(error), error);
      }
    }

    let replacementDistanceM: number | null;
    if (outcome === null) {
      replacementDistanceM = currentDistanceM; // off-route closure leaves the route unchanged
    } else if (isNoRouteResult(outcome)) {
      // Only a plain "no path" is a hard cut; an endpoint-validation failure here would be inconsistent state.
      if (outcome.reason !== "no-route") {
        throw new RouteImpactProbeError(candidateId, `unexpected probe outcome "${outcome.reason}"`);
      }
      replacementDistanceM = null;
    } else {
      replacementDistanceM = outcome.totalDistanceM;
    }

    const candidate = candidateById.get(candidateId);
    const detachedCount = candidate?.detachedCount ?? 0;
    const { label, distanceDeltaM } = classifyProbe(currentDistanceM, replacementDistanceM, detachedCount);
    byId.set(
      candidateId,
      Object.freeze<RouteAwareImpact>({
        candidateId,
        label,
        currentDistanceM,
        replacementDistanceM,
        distanceDeltaM,
        detachedCount,
        detachedPercentage: candidate?.detachedPercentage ?? 0,
        reason: label === "hard_cut" ? "candidate-closure" : null,
        key,
      }),
    );
  }
  const probesMs = now() - probesStart;

  // Candidate order first (discovery ranking), then non-articulation route intermediates in ascending ID.
  const impacts: RouteAwareImpact[] = [];
  for (const candidate of candidates) impacts.push(byId.get(candidate.intersectionId)!);
  for (const candidateId of probeIds) {
    if (!candidateById.has(candidateId)) impacts.push(byId.get(candidateId)!);
  }

  return Object.freeze({
    key,
    impacts: Object.freeze(impacts),
    complete: true,
    probedIds: Object.freeze([...probeIds]),
    searchCount,
    timings: Object.freeze({ unionMs, probesMs }),
  });
}

// ---------------------------------------------------------------------------
// Executor entry point
// ---------------------------------------------------------------------------

export interface ChokepointsAndImpactsInput {
  readonly snapshot: Pick<GraphSnapshot, "intersections" | "roads">;
  readonly routing: Pick<RoutingEngine, "computeRoute">;
  readonly scenario: ScenarioOverlay;
  readonly stress: StressOverlay;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  /** Current flood-safe outcome computed with the same scenario, stress, and endpoints; see `RouteAwareImpactInput`. */
  readonly currentRoute?: RouteOutcome | null;
  /** Composite components already computed for this snapshot, scenario, and stress. */
  readonly components?: ActiveComponents;
  readonly now?: () => number;
}

export interface ChokepointsAndImpactsTimings extends RouteImpactTimings {
  /** Articulation discovery (components, Tarjan). */
  readonly discoveryMs: number;
  /** The single current flood-safe route search, 0 when the caller supplied it. */
  readonly baseRoutingMs: number;
  readonly totalMs: number;
}

export interface ChokepointsAndImpacts {
  readonly chokepoints: ChokepointResult;
  readonly impacts: RouteAwareImpactResult;
  readonly timings: ChokepointsAndImpactsTimings;
}

/**
 * Discovery plus route-aware probing for one freshness key. Throws
 * `RouteImpactProbeError` (or the underlying error) on failure; the analysis
 * coordinator turns that into a current-key analysis error. The snapshot and
 * both overlays are only read.
 */
export function computeChokepointsAndImpacts(input: ChokepointsAndImpactsInput): ChokepointsAndImpacts {
  const { snapshot, routing, scenario, stress, originId, destinationId } = input;
  const now = input.now ?? defaultNow;
  const start = now();

  const d0 = now();
  const chokepoints = discoverChokepoints(
    snapshot,
    { scenario, stress },
    { originId, destinationId, ...(input.components === undefined ? {} : { components: input.components }) },
  );
  const discoveryMs = now() - d0;

  let currentRoute = input.currentRoute;
  let baseRoutingMs = 0;
  if (currentRoute === undefined) {
    if (originId === null || destinationId === null) {
      currentRoute = null;
    } else {
      const r0 = now();
      currentRoute = routing.computeRoute({ originId, destinationId, scenario, stress }, "flood-safe");
      baseRoutingMs = now() - r0;
    }
  }

  const computed = computeRouteAwareImpacts({
    routing,
    scenario,
    stress,
    originId,
    destinationId,
    chokepoints,
    currentRoute,
    now,
  });
  const impacts: RouteAwareImpactResult = Object.freeze({
    key: computed.key,
    impacts: computed.impacts,
    complete: computed.complete,
  });

  return Object.freeze({
    chokepoints,
    impacts,
    timings: Object.freeze({
      discoveryMs,
      baseRoutingMs,
      unionMs: computed.timings.unionMs,
      probesMs: computed.timings.probesMs,
      totalMs: now() - start,
    }),
  });
}
