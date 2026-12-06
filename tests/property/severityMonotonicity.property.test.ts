/**
 * Property 2: Severity monotonicity.
 *
 * For two otherwise identical scenario inputs with severity A <= severity B,
 * every intersection flooded at A is also flooded at B and every road
 * submerged at A is also submerged at B. The road status never moves back
 * from `submerged` to `frontier` to `dry` as severity rises.
 *
 * **Validates: Requirements 4.6**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { RoadStatus } from "../../src/data/graphTypes";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import { graphSnapshotArbitrary } from "../../src/testFixtures/graphGenerators";
import {
  PRESET_IDS,
  FIXTURE_PRESET_PARAMETERS,
  severityPairArbitrary,
  validSeverityArbitrary,
} from "../../src/testFixtures/scenarioGenerators";
import { propertyConfig } from "./propertyTestHelpers";

const STATUS_RANK: Readonly<Record<RoadStatus, number>> = { dry: 0, frontier: 1, submerged: 2 };

describe("Property 2: Severity monotonicity", () => {
  // Feature: flood-resilience-routing, Property 2: Severity monotonicity
  it("flooded intersections and submerged roads only grow as severity rises", () => {
    fc.assert(
      fc.property(graphSnapshotArbitrary(), severityPairArbitrary, (graph, { lower, higher }) => {
        expect(lower.severity).toBeLessThanOrEqual(higher.severity);
        const atLower = classifyScenario(graph, lower, 1);
        const atHigher = classifyScenario(graph, higher, 1);

        const floodedHigher = new Set(atHigher.floodedIntersectionIds);
        for (const id of atLower.floodedIntersectionIds) expect(floodedHigher.has(id)).toBe(true);

        const submergedHigher = new Set(atHigher.submergedRoadOrdinals);
        for (const ordinal of atLower.submergedRoadOrdinals) expect(submergedHigher.has(ordinal)).toBe(true);

        // The same statement through the per-entity maps.
        for (const [id, state] of atLower.nodeState) {
          if (state === "flooded") expect(atHigher.nodeState.get(id)).toBe("flooded");
        }
        for (const [ordinal, status] of atLower.roadState) {
          expect(STATUS_RANK[atHigher.roadState.get(ordinal) as RoadStatus]).toBeGreaterThanOrEqual(
            STATUS_RANK[status],
          );
        }
      }),
      propertyConfig(2),
    );
  });

  // Feature: flood-resilience-routing, Property 2: Severity monotonicity
  it("holds for each catalog preset's intensities across any two valid severities", () => {
    fc.assert(
      fc.property(
        graphSnapshotArbitrary(),
        fc.constantFrom(...PRESET_IDS),
        validSeverityArbitrary,
        validSeverityArbitrary,
        (graph, presetId, a, b) => {
          const { nodeIntensity, roadIntensity } = FIXTURE_PRESET_PARAMETERS[presetId];
          const make = (severity: number) =>
            classifyScenario(graph, { severity, presetId, nodeIntensity, roadIntensity }, 1);
          const low = make(Math.min(a, b));
          const high = make(Math.max(a, b));
          const floodedHigh = new Set(high.floodedIntersectionIds);
          const submergedHigh = new Set(high.submergedRoadOrdinals);
          for (const id of low.floodedIntersectionIds) expect(floodedHigh.has(id)).toBe(true);
          for (const ordinal of low.submergedRoadOrdinals) expect(submergedHigh.has(ordinal)).toBe(true);
        },
      ),
      propertyConfig(2),
    );
  });
});
