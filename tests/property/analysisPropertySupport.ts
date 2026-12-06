/**
 * Small shared setup for the property tests that run the production analysis
 * pipeline on a bounded generated fixture (no hydration of the production
 * bundle). Kept separate from `propertyTestHelpers.ts`, which holds the
 * independent reference implementations.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import * as fc from "fast-check";
import { createRoutingEngine } from "../../src/analysis/routingEngine";
import type { RoutePair } from "../../src/analysis/routingEngine";
import { computeLiveKpis } from "../../src/analysis/fragmentationKpis";
import type { KpiResult, LiveKpis } from "../../src/analysis/fragmentationKpis";
import { rankGauges } from "../../src/analysis/gaugeRanking";
import type { GaugeRankingRow } from "../../src/analysis/gaugeRanking";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { GraphIndexes, GraphSnapshot, IntersectionId } from "../../src/data/graphTypes";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import type { ScenarioInput, ScenarioOverlay } from "../../src/scenario/scenarioTypes";
import { scenarioCaseArbitrary } from "../../src/testFixtures/scenarioGenerators";
import type { ScenarioCase } from "../../src/testFixtures/scenarioGenerators";

export interface PreparedScenario {
  readonly indexes: GraphIndexes;
  readonly overlay: ScenarioOverlay;
}

/** Builds fresh indexes and classifies `input`. Nothing is shared between calls. */
export function prepareScenario(graph: GraphSnapshot, input: ScenarioInput, revision = 1): PreparedScenario {
  return { indexes: buildGraphIndexes(graph), overlay: classifyScenario(graph, input, revision) };
}

export interface DerivedResults {
  readonly kpis: KpiResult<LiveKpis>;
  readonly ranking: readonly GaugeRankingRow[];
  readonly routes: RoutePair;
}

/** Every scenario-derived result the UI shows: KPIs, gauge ranking, and both routes. */
export function deriveResults(
  graph: GraphSnapshot,
  prepared: PreparedScenario,
  originId: IntersectionId,
  destinationId: IntersectionId,
): DerivedResults {
  const { indexes, overlay } = prepared;
  return {
    kpis: computeLiveKpis(graph, overlay),
    ranking: rankGauges(indexes, overlay),
    routes: createRoutingEngine(indexes).computeRoutes({ originId, destinationId, scenario: overlay }),
  };
}

/**
 * Bounded graph, endpoints, and valid scenario drawn from two fixture families:
 * the default mix (about half the intersections are exposed, so active networks
 * are small) and sparse exposure (few exposed intersections, so active networks
 * and routes are larger). Both are valid; together they exercise empty, tiny,
 * and large active networks.
 */
export const mixedScenarioCaseArbitrary: fc.Arbitrary<ScenarioCase> = fc.oneof(
  scenarioCaseArbitrary(),
  scenarioCaseArbitrary({ sparseExposure: true, minIntersections: 4 }),
);