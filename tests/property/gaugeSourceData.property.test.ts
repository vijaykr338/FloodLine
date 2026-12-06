/**
 * Property 12: Gauge source-data separation.
 *
 * Gauge `affected_count` is audited source data. For generated graphs whose
 * `affected_count` values differ from the simulated one-hop impact, the
 * ranking orders gauges by the simulated impact key only, while every ranking
 * row preserves the audited `affected_count` unchanged. Replacing all
 * `affected_count` values with unrelated numbers leaves the order, ranks, and
 * impact fields identical and changes only the preserved source value.
 *
 * **Validates: Requirements 9.5**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { rankGauges } from "../../src/analysis/gaugeRanking";
import type { GaugeRankingRow } from "../../src/analysis/gaugeRanking";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { GraphSnapshot, IntersectionId } from "../../src/data/graphTypes";
import { buildGraphSnapshot } from "../../src/testFixtures/graphGenerators";
import { scenarioCaseArbitrary } from "../../src/testFixtures/scenarioGenerators";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import { firstRankingViolation, propertyConfig, referenceRankGauges } from "./propertyTestHelpers";

/** Simulated one-hop impact of every gauge, computed directly from the records. */
function referenceImpacts(graph: GraphSnapshot, submerged: ReadonlySet<number>) {
  const hwmCountById = new Map<IntersectionId, number>(graph.intersections.map((node) => [node.id, node.hwm_count]));
  const linked = new Map(graph.floods.map((link) => [link.hwm_id, link.intersectionId] as const));
  return graph.gauges.map((gauge) => {
    const at = linked.get(gauge.hwm_id) as IntersectionId;
    const roads = graph.roads.filter(
      (road) => (road.fromId === at || road.toId === at) && submerged.has(road.ordinal),
    );
    return {
      hwm_id: gauge.hwm_id,
      affected_count: gauge.affected_count,
      floodedRoadLengthM: roads.reduce((total, road) => total + road.length_m, 0),
      floodedRoadCount: roads.length,
      linkedIntersectionHwmCount: hwmCountById.get(at) as number,
    };
  });
}

/** The fixture with every gauge's audited `affected_count` replaced. */
function withAffectedCounts(graph: GraphSnapshot, counts: readonly number[]): GraphSnapshot {
  return buildGraphSnapshot({
    intersections: graph.intersections,
    gauges: graph.gauges.map((gauge, i) => ({ ...gauge, affected_count: counts[i % counts.length]! })),
    roads: graph.roads,
    floods: graph.floods,
  });
}

const byHwm = (rows: readonly GaugeRankingRow[]) => new Map(rows.map((row) => [row.hwm_id, row] as const));

describe("Property 12: Gauge source-data separation", () => {
  // Feature: flood-resilience-routing, Property 12: Gauge source-data separation
  it("ranking uses simulated impact and preserves affected_count unchanged", () => {
    let rowsWithDifferingSource = 0;
    fc.assert(
      fc.property(
        fc.oneof(
          scenarioCaseArbitrary({ affectedCount: "varied" }),
          scenarioCaseArbitrary({ affectedCount: "varied", sparseExposure: true }),
        ),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 1, maxLength: 12 }),
        ({ graph, scenario }, replacement) => {
          const overlay = classifyScenario(graph, scenario, 1);
          const submerged = new Set(overlay.submergedRoadOrdinals);
          const rows = rankGauges(buildGraphIndexes(graph), overlay);

          // Order is the order of the simulated impact keys, from an independent computation.
          const impacts = referenceImpacts(graph, submerged);
          expect(rows.map((row) => row.hwm_id)).toEqual(referenceRankGauges(impacts).map((impact) => impact.hwm_id));
          expect(firstRankingViolation(rows)).toBeNull();
          expect(rows.length).toBe(graph.gauges.length);

          // The audited affected_count is carried through untouched.
          const source = new Map(graph.gauges.map((gauge) => [gauge.hwm_id, gauge.affected_count] as const));
          for (const row of rows) {
            expect(row.affected_count).toBe(source.get(row.hwm_id));
            if (row.affected_count !== row.floodedRoadCount) rowsWithDifferingSource += 1;
          }

          // Replace the source data with unrelated values: order and impact stay, source follows the data.
          const altered = withAffectedCounts(graph, replacement);
          const alteredRows = rankGauges(buildGraphIndexes(altered), overlay);
          expect(alteredRows.map((row) => row.hwm_id)).toEqual(rows.map((row) => row.hwm_id));
          const originalByHwm = byHwm(rows);
          for (const row of alteredRows) {
            const before = originalByHwm.get(row.hwm_id)!;
            expect(row.impactKey).toEqual(before.impactKey);
            expect(row.rank).toBe(before.rank);
            expect(row.floodedRoadLengthM).toBe(before.floodedRoadLengthM);
            expect(row.floodedRoadCount).toBe(before.floodedRoadCount);
            expect(row.linkedIntersectionHwmCount).toBe(before.linkedIntersectionHwmCount);
            const gauge = altered.gauges.find((candidate) => candidate.hwm_id === row.hwm_id)!;
            expect(row.affected_count).toBe(gauge.affected_count);
          }
        },
      ),
      propertyConfig(12),
    );
    // The generator must actually produce rows whose source count differs from the simulated impact.
    expect(rowsWithDifferingSource).toBeGreaterThan(0);
  });

  // Feature: flood-resilience-routing, Property 12: Gauge source-data separation
  it("very large affected_count values never change the simulated-impact order", () => {
    fc.assert(
      fc.property(scenarioCaseArbitrary({ affectedCount: "varied", minIntersections: 2 }), ({ graph, scenario }) => {
        const overlay = classifyScenario(graph, scenario, 1);
        const inflated = buildGraphSnapshot({
          intersections: graph.intersections,
          gauges: graph.gauges.map((gauge) => ({ ...gauge, affected_count: 1_000_000 - gauge.hwm_id % 1000 })),
          roads: graph.roads,
          floods: graph.floods,
        });
        const ranked = rankGauges(buildGraphIndexes(inflated), overlay);
        expect(firstRankingViolation(ranked)).toBeNull();
        const submerged = new Set(overlay.submergedRoadOrdinals);
        expect(ranked.map((row) => row.hwm_id)).toEqual(
          referenceRankGauges(referenceImpacts(inflated, submerged)).map((impact) => impact.hwm_id),
        );
      }),
      propertyConfig(12),
    );
  });
});
