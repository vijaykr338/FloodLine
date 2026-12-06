/**
 * UI-independent preflight seam (floodline-stress-testing design,
 * "Deterministic fixture and preflight seams"; Requirements 17.7-17.9,
 * 18.7-18.8, 18.12).
 *
 * `runPreflightAnalysis` takes a validated graph session, a scenario preset, a
 * stress overlay, endpoints, and an optional analysis executor. It builds the
 * scenario overlay, runs the same freshness-keyed `AnalysisExecutor` contract
 * the application uses (the default is the synchronous executor), and returns
 * one bounded, plain-data `PreflightDiagnostic`:
 *
 * - graph counts and map omission counts,
 * - scenario and stress revisions with the request token and executor kind,
 * - the active-network component / LCC summary,
 * - the complete candidate count and the first ten candidate facts,
 * - route-aware labels and distance deltas, including a bounded list of the
 *   route-impacting closures (`hard_cut` and `detour`) wherever they rank,
 * - omission counts for everything that was cut to stay bounded,
 * - phase timings (the only non-deterministic part, kept in `timings`).
 *
 * Explicit states: `no-active-lcc`, `no-current-route`,
 * `no-articulation-candidates`, `probe-failure`, and `analysis-failure`.
 * A failure carries the failing phase, revisions, request token, and candidate
 * context, and never any route, impact, or candidate data: nothing is
 * fabricated or guessed.
 *
 * Boundary: this module imports only graph/session, scenario, and analysis
 * modules. It must not import React, DOM, Leaflet, `MapView`, `App`, or any UI
 * component, and it touches no `window`, `document`, or file system.
 */
import { isRenderableCoordinate } from "../data/spatialGrid";
import type { GraphIndexes, GraphSnapshot, IntersectionId } from "../data/graphTypes";
import { classifyScenario } from "../scenario/classifyScenario";
import { getPreset, scenarioInputForPreset } from "../scenario/presetCatalog";
import type { PresetId, ScenarioOverlay, StressOverlay } from "../scenario/scenarioTypes";
import { createInitialStressOverlay } from "../scenario/stressController";
import { createSynchronousExecutor, type AnalysisExecutor, type AnalysisRequest } from "./analysisCoordinator";
import { isNoRouteResult, type RouteOutcome } from "./analysisTypes";
import type { ChokepointCandidate } from "./chokepointDiscovery";
import type { AnalysisExecutorKind, FloodLineAnalysisResult } from "./floodLineResult";
import { freshnessKeyOf, sameFreshnessKey } from "./freshnessKey";
import { RouteImpactProbeError, type RouteAwareImpact, type RouteAwareImpactLabel } from "./routeImpact";

/** Candidate facts and route-impact highlights are each cut to this many entries. */
export const PREFLIGHT_FACT_LIMIT = 10;

/** Longest failure message kept in a diagnostic. */
const MAX_FAILURE_MESSAGE_LENGTH = 240;

// ---------------------------------------------------------------------------
// DTO
// ---------------------------------------------------------------------------

export type PreflightStatus =
  | "ok"
  | "no-active-lcc"
  | "no-current-route"
  | "no-articulation-candidates"
  | "probe-failure"
  | "analysis-failure";

/** Phase that failed. Failures from the executor are classified by error type. */
export type PreflightFailurePhase = "request" | "analysis" | "route-impact-probes" | "freshness" | "result";

export interface PreflightFailure {
  readonly phase: PreflightFailurePhase;
  /** Bounded, single-line technical message. */
  readonly message: string;
  /** Intersection whose probe failed, when the failure names one. */
  readonly candidateId: IntersectionId | null;
}

export interface PreflightRequestContext {
  readonly presetId: PresetId;
  readonly severity: number | null;
  readonly scenarioRevision: number;
  readonly stressRevision: number;
  readonly disabledIntersectionCount: number;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  readonly requestToken: number;
  readonly executor: AnalysisExecutorKind;
}

export interface PreflightGraphSummary {
  readonly intersections: number;
  readonly roads: number;
  readonly gauges: number;
  readonly floods: number;
  /** Distinct audited `Intersection.component_id` values. */
  readonly sourceComponentCount: number;
}

export interface PreflightMapOmissions {
  readonly intersections: number;
  readonly roads: number;
  readonly gauges: number;
  readonly total: number;
}

export interface PreflightScenarioSummary {
  readonly floodedIntersections: number;
  readonly frontierRoads: number;
  readonly submergedRoads: number;
}

export interface PreflightActiveNetwork {
  readonly activeIntersections: number;
  readonly disabledIntersections: number;
  readonly componentCount: number;
  /** Size of the largest active component (the LCC); 0 when nothing is active. */
  readonly lccSize: number;
  /** `String(minimum member id)` of the LCC; null when there is none. */
  readonly lccId: string | null;
  readonly fragmentationIndex: number;
}

export type PreflightRouteSummary =
  | {
      readonly available: true;
      readonly totalDistanceM: number;
      readonly roadCount: number;
      readonly intersectionCount: number;
      readonly frontierRoads: number;
      readonly submergedRoads: number;
    }
  | { readonly available: false; readonly reason: string };

export interface PreflightRoutes {
  readonly baseline: PreflightRouteSummary;
  readonly floodSafe: PreflightRouteSummary;
}

/** One closure candidate or route-intermediate closure with its route-aware result. */
export interface PreflightImpactFact {
  /** 1-based position in the discovery ranking; null for a route intermediate that is not an articulation candidate. */
  readonly rank: number | null;
  readonly intersectionId: IntersectionId;
  readonly articulation: boolean;
  readonly label: RouteAwareImpactLabel;
  readonly detachedCount: number;
  readonly detachedPercentage: number;
  readonly currentDistanceM: number | null;
  readonly replacementDistanceM: number | null;
  readonly distanceDeltaM: number | null;
  readonly reason: RouteAwareImpact["reason"];
  /** Both null when the intersection has no renderable coordinates. */
  readonly lat: number | null;
  readonly lon: number | null;
}

export type PreflightLabelCounts = Readonly<Record<RouteAwareImpactLabel, number>>;

/** Phase timings in milliseconds. Non-deterministic: never compare these across runs. */
export interface PreflightTimings {
  readonly componentsMs: number;
  readonly discoveryMs: number;
  readonly baseRoutingMs: number;
  readonly unionConstructionMs: number;
  readonly probesMs: number;
  readonly totalAnalysisMs: number;
  readonly executorMs: number;
  /** Wall time of the whole preflight call. */
  readonly preflightMs: number;
}

export interface PreflightDiagnostic {
  readonly status: PreflightStatus;
  /** True only for `status === "ok"`. */
  readonly ok: boolean;
  readonly request: PreflightRequestContext;
  readonly graph: PreflightGraphSummary;
  readonly mapOmissions: PreflightMapOmissions;
  /** Null when the request failed before a scenario overlay existed. */
  readonly scenario: PreflightScenarioSummary | null;
  /** Null on failure or when the KPI result is unavailable. */
  readonly activeNetwork: PreflightActiveNetwork | null;
  /** Null on failure. */
  readonly routes: PreflightRoutes | null;
  /** Complete number of emitted articulation candidates; null on failure (no count is guessed). */
  readonly candidateCount: number | null;
  /** The first `PREFLIGHT_FACT_LIMIT` candidates in discovery order. */
  readonly candidates: readonly PreflightImpactFact[];
  readonly omittedCandidateCount: number;
  /** `hard_cut` first (by ascending id), then `detour` by descending delta; at most `PREFLIGHT_FACT_LIMIT`. */
  readonly routeImpacts: readonly PreflightImpactFact[];
  /** Complete number of `hard_cut` and `detour` closures, shown or not. */
  readonly routeImpactCount: number;
  readonly omittedRouteImpactCount: number;
  /** Per-label counts over every evaluated closure (candidates and route intermediates). */
  readonly labelCounts: PreflightLabelCounts;
  /** True when route-aware probing ran for every closure. */
  readonly routeAwareComplete: boolean;
  readonly failure: PreflightFailure | null;
  /** Null on failure. */
  readonly timings: PreflightTimings | null;
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export interface PreflightInput {
  /**
   * Validated graph. Only the typed snapshot and indexes are read, so a `ValidatedGraphSession` satisfies it
   * structurally (importing that type would pull loader and WASM-asset modules into the script program).
   */
  readonly session: { readonly snapshot: GraphSnapshot; readonly indexes: GraphIndexes };
  readonly presetId: PresetId;
  /** Defaults to a fresh stress overlay (revision 0, nothing disabled). */
  readonly stress?: StressOverlay;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  /** Scenario revision stamped on the overlay. Defaults to 1 (the first preset selection of a session). */
  readonly scenarioRevision?: number;
  /** Request token passed to the executor. Defaults to 1. */
  readonly requestToken?: number;
  /** Replaces the default synchronous executor, for example with a deterministic fixture executor. */
  readonly executor?: AnalysisExecutor;
  /** Clock in ms for the wall-time timing. Defaults to `performance.now()` / `Date.now()`. */
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const defaultNow = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

const EMPTY_LABEL_COUNTS: PreflightLabelCounts = Object.freeze({
  hard_cut: 0,
  detour: 0,
  network_bridge: 0,
  "no-significant-route-impact": 0,
  unavailable: 0,
});

function boundedMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const singleLine = raw.replace(/\s+/g, " ").trim();
  return singleLine.length > MAX_FAILURE_MESSAGE_LENGTH
    ? `${singleLine.slice(0, MAX_FAILURE_MESSAGE_LENGTH - 3)}...`
    : singleLine;
}

function summarizeRoute(outcome: RouteOutcome | null): PreflightRouteSummary {
  if (outcome === null) return Object.freeze({ available: false as const, reason: "endpoints-not-set" });
  if (isNoRouteResult(outcome)) return Object.freeze({ available: false as const, reason: outcome.reason });
  return Object.freeze({
    available: true as const,
    totalDistanceM: outcome.totalDistanceM,
    roadCount: outcome.roadCount,
    intersectionCount: outcome.intersectionIds.length,
    frontierRoads: outcome.statusCounts.frontier,
    submergedRoads: outcome.statusCounts.submerged,
  });
}

function countRoadStatus(overlay: ScenarioOverlay): PreflightScenarioSummary {
  let frontierRoads = 0;
  for (const status of overlay.roadState.values()) {
    if (status === "frontier") frontierRoads += 1;
  }
  return Object.freeze({
    floodedIntersections: overlay.floodedIntersectionIds.length,
    frontierRoads,
    submergedRoads: overlay.submergedRoadOrdinals.length,
  });
}

/** Failure state of the executor, classified by error type. */
function classifyFailure(error: unknown): PreflightFailure {
  if (error instanceof RouteImpactProbeError) {
    return Object.freeze({
      phase: "route-impact-probes" as const,
      message: boundedMessage(error),
      candidateId: error.candidateId,
    });
  }
  return Object.freeze({ phase: "analysis" as const, message: boundedMessage(error), candidateId: null });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Runs the preflight for one preset, stress overlay, and endpoint pair.
 * Never rejects: every failure is reported as a state of the returned
 * diagnostic. The graph snapshot, indexes, and overlays are only read.
 */
export async function runPreflightAnalysis(input: PreflightInput): Promise<PreflightDiagnostic> {
  const now = input.now ?? defaultNow;
  const startedAt = now();
  const { snapshot, indexes } = input.session;
  const stress = input.stress ?? createInitialStressOverlay();
  const scenarioRevision = input.scenarioRevision ?? 1;
  const requestToken = input.requestToken ?? 1;
  const executor =
    input.executor ?? createSynchronousExecutor({ snapshot, indexes, ...(input.now === undefined ? {} : { now: input.now }) });

  const inventory = snapshot.inventory;
  const graph: PreflightGraphSummary = Object.freeze({
    intersections: inventory.intersections,
    roads: inventory.roads,
    gauges: inventory.gauges,
    floods: inventory.floods,
    sourceComponentCount: inventory.componentCount,
  });
  const warnings = indexes.mapWarnings;
  const mapOmissions: PreflightMapOmissions = Object.freeze({
    intersections: warnings.omittedIntersections,
    roads: warnings.omittedRoads,
    gauges: warnings.omittedGauges,
    total: warnings.totalOmitted,
  });

  const baseRequest = {
    presetId: input.presetId,
    scenarioRevision,
    stressRevision: stress.revision,
    disabledIntersectionCount: stress.disabledIntersectionIds.length,
    originId: input.originId,
    destinationId: input.destinationId,
    requestToken,
    executor: executor.kind,
  } as const;

  const failed = (
    status: "probe-failure" | "analysis-failure",
    failure: PreflightFailure,
    severity: number | null,
    scenario: PreflightScenarioSummary | null,
  ): PreflightDiagnostic =>
    Object.freeze({
      status,
      ok: false,
      request: Object.freeze({ ...baseRequest, severity }),
      graph,
      mapOmissions,
      scenario,
      activeNetwork: null,
      routes: null,
      candidateCount: null,
      candidates: Object.freeze([]) as readonly PreflightImpactFact[],
      omittedCandidateCount: 0,
      routeImpacts: Object.freeze([]) as readonly PreflightImpactFact[],
      routeImpactCount: 0,
      omittedRouteImpactCount: 0,
      labelCounts: EMPTY_LABEL_COUNTS,
      routeAwareComplete: false,
      failure,
      timings: null,
    });

  // Scenario overlay for the preset.
  let overlay: ScenarioOverlay;
  try {
    getPreset(input.presetId); // throws for an id outside the catalog
    overlay = classifyScenario(snapshot, scenarioInputForPreset(input.presetId), scenarioRevision);
  } catch (error) {
    return failed(
      "analysis-failure",
      Object.freeze({ phase: "request" as const, message: boundedMessage(error), candidateId: null }),
      null,
      null,
    );
  }
  const severity = overlay.input.severity;
  const scenario = countRoadStatus(overlay);

  // Analysis through the executor seam.
  const request: AnalysisRequest = { overlay, stress, originId: input.originId, destinationId: input.destinationId };
  let result: FloodLineAnalysisResult;
  try {
    result = await executor.run(request, requestToken);
  } catch (error) {
    const failure = classifyFailure(error);
    return failed(
      failure.phase === "route-impact-probes" ? "probe-failure" : "analysis-failure",
      failure,
      severity,
      scenario,
    );
  }

  if (!sameFreshnessKey(result.key, freshnessKeyOf(request))) {
    return failed(
      "analysis-failure",
      Object.freeze({
        phase: "freshness" as const,
        message: `Executor returned a result for scenario revision ${String(result.key?.scenarioRevision)} / stress revision ${String(result.key?.stressRevision)}.`,
        candidateId: null,
      }),
      severity,
      scenario,
    );
  }

  const { chokepoints, impacts } = result;
  const impactById = new Map<IntersectionId, RouteAwareImpact>();
  for (const impact of impacts.impacts) impactById.set(impact.candidateId, impact);
  const candidateById = new Map<IntersectionId, ChokepointCandidate>();
  chokepoints.candidates.forEach((candidate) => candidateById.set(candidate.intersectionId, candidate));
  const rankById = new Map<IntersectionId, number>();
  chokepoints.candidates.forEach((candidate, position) => rankById.set(candidate.intersectionId, position + 1));

  const factFor = (impact: RouteAwareImpact): PreflightImpactFact => {
    const node = indexes.intersectionById.get(impact.candidateId);
    const renderable = node !== undefined && isRenderableCoordinate(node.lat, node.lon);
    return Object.freeze({
      rank: rankById.get(impact.candidateId) ?? null,
      intersectionId: impact.candidateId,
      articulation: candidateById.has(impact.candidateId),
      label: impact.label,
      detachedCount: impact.detachedCount,
      detachedPercentage: impact.detachedPercentage,
      currentDistanceM: impact.currentDistanceM,
      replacementDistanceM: impact.replacementDistanceM,
      distanceDeltaM: impact.distanceDeltaM,
      reason: impact.reason,
      lat: renderable ? node.lat : null,
      lon: renderable ? node.lon : null,
    });
  };

  // First ten candidates, in discovery order. An impact is always present for a candidate; if the executor
  // dropped one, say so rather than inventing a label.
  const candidateCount = chokepoints.candidates.length;
  const shownCandidates = chokepoints.candidates.slice(0, PREFLIGHT_FACT_LIMIT);
  const candidateFacts: PreflightImpactFact[] = [];
  for (const candidate of shownCandidates) {
    const impact = impactById.get(candidate.intersectionId);
    if (impact === undefined) {
      return failed(
        "analysis-failure",
        Object.freeze({
          phase: "result" as const,
          message: `Executor result has no route-aware impact for candidate ${String(candidate.intersectionId)}.`,
          candidateId: candidate.intersectionId,
        }),
        severity,
        scenario,
      );
    }
    candidateFacts.push(factFor(impact));
  }

  // Route-impacting closures wherever they rank (candidates and route intermediates), deterministic order.
  const labelCounts: Record<RouteAwareImpactLabel, number> = { ...EMPTY_LABEL_COUNTS };
  const routeImpacting: RouteAwareImpact[] = [];
  for (const impact of impacts.impacts) {
    labelCounts[impact.label] += 1;
    if (impact.label === "hard_cut" || impact.label === "detour") routeImpacting.push(impact);
  }
  routeImpacting.sort((a, b) => {
    if (a.label !== b.label) return a.label === "hard_cut" ? -1 : 1;
    if (a.label === "detour") {
      const delta = (b.distanceDeltaM ?? 0) - (a.distanceDeltaM ?? 0);
      if (delta !== 0) return delta;
    }
    return a.candidateId - b.candidateId;
  });
  const routeImpactFacts = routeImpacting.slice(0, PREFLIGHT_FACT_LIMIT).map(factFor);

  const kpis = result.kpis.status === "available" ? result.kpis.value : null;
  const activeNetwork: PreflightActiveNetwork | null =
    kpis === null
      ? null
      : Object.freeze({
          activeIntersections: kpis.activeIntersections,
          disabledIntersections: kpis.disabledIntersections,
          componentCount: kpis.activeComponentCount,
          lccSize: kpis.largestActiveComponentSize,
          lccId: chokepoints.lccId,
          fragmentationIndex: kpis.fragmentationIndex,
        });

  const route = result.floodSafeRoute;
  const hasCurrentRoute = route !== null && !isNoRouteResult(route);
  let status: PreflightStatus;
  if (chokepoints.status === "empty" && chokepoints.reason === "no-active-lcc") status = "no-active-lcc";
  else if (!hasCurrentRoute) status = "no-current-route";
  else if (candidateCount === 0) status = "no-articulation-candidates";
  else if (!impacts.complete) {
    return failed(
      "analysis-failure",
      Object.freeze({
        phase: "result" as const,
        message: "Executor returned incomplete route-aware impacts for an available route.",
        candidateId: null,
      }),
      severity,
      scenario,
    );
  } else status = "ok";

  const timings = result.timings;
  return Object.freeze({
    status,
    ok: status === "ok",
    request: Object.freeze({ ...baseRequest, severity }),
    graph,
    mapOmissions,
    scenario,
    activeNetwork,
    routes: Object.freeze({
      baseline: summarizeRoute(result.baselineRoute),
      floodSafe: summarizeRoute(result.floodSafeRoute),
    }),
    candidateCount,
    candidates: Object.freeze(candidateFacts),
    omittedCandidateCount: candidateCount - candidateFacts.length,
    routeImpacts: Object.freeze(routeImpactFacts),
    routeImpactCount: routeImpacting.length,
    omittedRouteImpactCount: routeImpacting.length - routeImpactFacts.length,
    labelCounts: Object.freeze(labelCounts),
    routeAwareComplete: impacts.complete,
    failure: null,
    timings: Object.freeze({
      componentsMs: timings.componentsMs,
      discoveryMs: timings.discoveryMs,
      baseRoutingMs: timings.baseRoutingMs,
      unionConstructionMs: timings.unionConstructionMs,
      probesMs: timings.probesMs,
      totalAnalysisMs: timings.totalAnalysisMs,
      executorMs: timings.executorMs,
      preflightMs: now() - startedAt,
    }),
  });
}
