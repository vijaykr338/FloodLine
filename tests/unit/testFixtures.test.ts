import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { GRAPH_CONTRACT } from "../../src/data/graphContract";
import {
  FIXTURE_LIMITS,
  computeInventory,
  contractForSnapshot,
  contractMutationArbitrary,
  coordinateMutationArbitrary,
  describeContract,
  gaugeImpactPermutationArbitrary,
  graphSnapshotArbitrary,
  isRenderableCoordinate,
} from "../../src/testFixtures/graphGenerators";
import {
  invalidSeverityArbitrary,
  isValidSeverity,
  severityPairArbitrary,
  validSeverityArbitrary,
} from "../../src/testFixtures/scenarioGenerators";

describe("graph fixture generators", () => {
  it("produces bounded, internally consistent snapshots", () => {
    fc.assert(
      fc.property(graphSnapshotArbitrary(), (graph) => {
        const ids = new Set(graph.intersections.map((n) => n.id));
        expect(graph.intersections.length).toBeLessThanOrEqual(FIXTURE_LIMITS.maxIntersections);
        expect(graph.roads.length).toBeLessThanOrEqual(FIXTURE_LIMITS.maxRoads);
        expect(ids.size).toBe(graph.intersections.length);
        expect(graph.roads.map((r) => r.ordinal)).toEqual(graph.roads.map((_, i) => i));
        for (const road of graph.roads) {
          expect(ids.has(road.fromId) && ids.has(road.toId)).toBe(true);
          expect(Number.isFinite(road.length_m) && road.length_m >= 0).toBe(true);
        }
        expect(graph.floods.length).toBe(graph.gauges.length);
        expect(new Set(graph.gauges.map((g) => g.hwm_id)).size).toBe(graph.gauges.length);
        for (const link of graph.floods) expect(ids.has(link.intersectionId)).toBe(true);
        expect(graph.inventory).toEqual(
          computeInventory(graph.intersections, graph.gauges, graph.roads, graph.floods),
        );
        expect(contractForSnapshot(graph).counts.roads).toBe(graph.roads.length);
      }),
      { numRuns: 100 },
    );
  });

  it("covers parallel roads, zero-length roads, and isolated intersections", () => {
    const seen = { parallel: false, zero: false, isolated: false };
    fc.assert(
      fc.property(graphSnapshotArbitrary(), (graph) => {
        const pairs = new Set<string>();
        const touched = new Set<number>();
        for (const road of graph.roads) {
          const key = `${road.fromId}>${road.toId}`;
          if (pairs.has(key)) seen.parallel = true;
          pairs.add(key);
          if (road.length_m === 0) seen.zero = true;
          touched.add(road.fromId).add(road.toId);
        }
        if (graph.intersections.some((n) => !touched.has(n.id))) seen.isolated = true;
      }),
      { numRuns: 300 },
    );
    expect(seen).toEqual({ parallel: true, zero: true, isolated: true });
  });

  it("mutates coordinates and reports the exact invalid set", () => {
    fc.assert(
      fc.property(coordinateMutationArbitrary(), (result) => {
        const invalid = new Set(result.invalidIntersectionIds);
        for (const node of result.snapshot.intersections) {
          expect(isRenderableCoordinate(node.lat, node.lon)).toBe(!invalid.has(node.id));
        }
        expect(result.validIntersectionIds.length + invalid.size).toBe(
          result.snapshot.intersections.length,
        );
      }),
      { numRuns: 100 },
    );
  });

  it("mutates exactly one contract detail", () => {
    const base = describeContract();
    expect(base.counts).toEqual(GRAPH_CONTRACT.counts);
    fc.assert(
      fc.property(contractMutationArbitrary(), ({ observed, mutation }) => {
        expect(observed).not.toEqual(base);
        expect(mutation.expectedPath.length).toBeGreaterThan(0);
        expect(Object.values(observed.counts).every((c) => c >= 0)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it("permutes gauge-impact records without losing any", () => {
    fc.assert(
      fc.property(gaugeImpactPermutationArbitrary(), ({ records, permuted }) => {
        const key = (r: { hwm_id: number }) => r.hwm_id;
        expect(permuted.map(key).sort((a, b) => a - b)).toEqual(records.map(key).sort((a, b) => a - b));
      }),
      { numRuns: 100 },
    );
  });
});

describe("scenario generators", () => {
  it("separates valid and invalid severities", () => {
    fc.assert(fc.property(validSeverityArbitrary, (s) => isValidSeverity(s) && !Object.is(s, -0)), {
      numRuns: 200,
    });
    fc.assert(fc.property(invalidSeverityArbitrary, (s) => !isValidSeverity(s)), { numRuns: 200 });
  });

  it("orders severity pairs and keeps other fields identical", () => {
    fc.assert(
      fc.property(severityPairArbitrary, ({ lower, higher }) => {
        expect(lower.severity).toBeLessThanOrEqual(higher.severity);
        expect({ ...lower, severity: 0 }).toEqual({ ...higher, severity: 0 });
      }),
      { numRuns: 100 },
    );
  });
});
