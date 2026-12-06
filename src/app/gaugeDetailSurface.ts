/**
 * Shared Gauge_Detail_Surface builder (design, "Grounded metrics and GaugeRankingPanel actions").
 *
 * Map selection and ranking-row selection both resolve a `GaugeId` and call the one reducer action
 * (`FLOODLINE_SELECT_GAUGE`); the reducer builds the detail once, here, from the current ranking row,
 * graph indexes, scenario overlay, and stress overlay. Coordinates that are not renderable yield
 * `null` plus `coordinatesAvailable: false` so every surface can say `coordinates unavailable`.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GaugeRankingRow } from "../analysis/gaugeRanking";
import type { GraphIndexes } from "../data/graphTypes";
import { isRenderableCoordinate } from "../data/spatialGrid";
import type { ScenarioOverlay, StressOverlay } from "../scenario/scenarioTypes";
import type { GaugeDetailSurface } from "./appState";

export interface GaugeDetailInput {
  readonly row: GaugeRankingRow;
  readonly indexes: Pick<GraphIndexes, "intersectionById">;
  readonly scenario: Pick<ScenarioOverlay, "nodeState">;
  readonly stress: Pick<StressOverlay, "disabledIntersectionSet">;
  readonly selected?: boolean;
}

export function buildGaugeDetailSurface(input: GaugeDetailInput): GaugeDetailSurface {
  const { row, indexes, scenario, stress } = input;
  const node = indexes.intersectionById.get(row.intersectionId);
  const renderable = node !== undefined ? isRenderableCoordinate(node.lat, node.lon) : false;
  const available = node !== undefined && renderable;
  return Object.freeze({
    gaugeId: row.hwm_id,
    linkedIntersectionId: row.intersectionId,
    latitude: node !== undefined && renderable ? node.lat : null,
    longitude: node !== undefined && renderable ? node.lon : null,
    rank: row.rank,
    simulatedImpact: row.floodedRoadLengthM,
    scenarioStatus: scenario.nodeState.get(row.intersectionId) ?? "unknown",
    disabled: stress.disabledIntersectionSet.has(row.intersectionId),
    selected: input.selected ?? true,
    coordinatesAvailable: available,
  });
}
