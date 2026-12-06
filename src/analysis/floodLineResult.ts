/**
 * FloodLine analysis result bundle (floodline-stress-testing design,
 * "Freshness and result bundle").
 *
 * `FloodLineAnalysisResult` is the atomic payload the reducer accepts for one
 * `StateFreshnessKey`: KPIs, ranking, routes, diagnosis, chokepoints, and
 * route-aware impacts are replaced together or not at all. The request token is
 * NOT part of the payload; it travels with the `ANALYSIS_COMPLETED` action, so
 * the reducer can compare the token and every key field against current state.
 *
 * The type lives in the analysis layer (and is re-exported by
 * `src/app/appState.ts`) so the coordinator can produce it without importing the
 * app layer.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { IsolationDiagnosis, RouteOutcome } from "./analysisTypes";
import type { ChokepointResult } from "./chokepointDiscovery";
import type { StateFreshnessKey } from "./freshnessKey";
import type { KpiResult, LiveKpis } from "./fragmentationKpis";
import type { GaugeRankingResult } from "./gaugeRanking";
import type { RouteAwareImpactResult } from "./routeImpact";

export type AnalysisExecutorKind = "synchronous" | "worker";

/** Phase durations in milliseconds (design: map warm render through cleanup). */
export interface FloodLineAnalysisTimings {
  readonly executor: AnalysisExecutorKind;
  readonly mapWarmRenderMs: number;
  readonly kpiPaintMs: number;
  readonly componentsMs: number;
  readonly discoveryMs: number;
  readonly baseRoutingMs: number;
  readonly unionConstructionMs: number;
  readonly probesMs: number;
  readonly totalAnalysisMs: number;
  readonly executorMs: number;
  readonly cleanupMs: number;
}

export interface FloodLineAnalysisResult {
  readonly key: StateFreshnessKey;
  readonly kpis: KpiResult<LiveKpis>;
  readonly ranking: GaugeRankingResult;
  readonly baselineRoute: RouteOutcome | null;
  readonly floodSafeRoute: RouteOutcome | null;
  readonly diagnosis: IsolationDiagnosis | null;
  readonly chokepoints: ChokepointResult;
  readonly impacts: RouteAwareImpactResult;
  readonly durationMs: number;
  readonly timings: FloodLineAnalysisTimings;
}
