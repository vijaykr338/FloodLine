/**
 * Property 7: Gauge ranking ordering and tie-breaking.
 *
 * Generated gauge-impact records (many partial and complete ties) are realised
 * as graph indexes: each gauge gets its own linked intersection, `floodedRoadCount`
 * submerged incident roads whose lengths sum to `floodedRoadLengthM`, and some
 * distractor incident roads that are not submerged. The same records are fed to
 * `rankGauges` in two different insertion orders. Both runs must return the
 * identical ranking, ordered by descending flooded-road length, descending
 * flooded-road count, descending linked `hwm_count`, then ascending `hwm_id`,
 * and equal to an independent sort.
 *
 * **Validates: Requirements 9.2, 9.4**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { rankGauges } from "../../src/analysis/gaugeRanking";
import type { GaugeRankingIndexes } from "../../src/analysis/gaugeRanking";
import type { IntersectionRecord, RoadRecord, RoadStatus } from "../../src/data/graphTypes";
import { gaugeImpactPermutationArbitrary, makeGauge, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";
import type { GaugeImpactRecord } from "../../src/testFixtures/graphGenerators";
import { firstRankingViolation, propertyConfig, referenceRankGauges } from "./propertyTestHelpers";

/** Impact a record can really have: no flooded length without a flooded road. */
interface RealisedImpact extends GaugeImpactRecord {
  readonly intersectionId: number;
}

function realise(record: GaugeImpactRecord): RealisedImpact {
  return {
    ...record,
    // One private linked intersection per gauge, derived from the unique hwm_id.
    intersectionId: 10_000_000_000 + record.hwm_id,
    floodedRoadLengthM: record.floodedRoadCount === 0 ? 0 : record.floodedRoadLengthM,
  };
}

const SINK_ID = 1;

/**
 * Indexes whose maps are filled in `records` order, so a different record order
 * is a different iteration order for the ranking code. Road ordinals are
 * assigned per gauge hwm_id, never by insertion order.
 */
function buildFixture(records: readonly RealisedImpact[]): {
  indexes: GaugeRankingIndexes;
  overlay: { roadState: ReadonlyMap<number, RoadStatus> };
} {
  const intersectionById = new Map<number, IntersectionRecord>();
  const gaugeByHwmId = new Map<number, ReturnType<typeof makeGauge>>();
  const floodIntersectionByHwmId = new Map<number, number>();
  const incident = new Map<number, readonly RoadRecord[]>();
  const roadState = new Map<number, RoadStatus>();
  intersectionById.set(SINK_ID, makeIntersection(SINK_ID));

  for (const record of records) {
    intersectionById.set(record.intersectionId, makeIntersection(record.intersectionId, { hwm_count: record.linkedIntersectionHwmCount }));
    gaugeByHwmId.set(record.hwm_id, makeGauge(record.hwm_id, record.affected_count));
    floodIntersectionByHwmId.set(record.hwm_id, record.intersectionId);

    const base = record.hwm_id * 100;
    const roads: RoadRecord[] = [];
    for (let k = 0; k < record.floodedRoadCount; k += 1) {
      // The first submerged road carries the whole length; the others are zero-length.
      const road = makeRoad(base + k, record.intersectionId, SINK_ID, k === 0 ? record.floodedRoadLengthM : 0, "dry");
      roads.push(road);
      roadState.set(road.ordinal, "submerged");
    }
    // Distractors: incident but not submerged, so they must not count.
    const frontier = makeRoad(base + 90, SINK_ID, record.intersectionId, 777, "dry");
    const dry = makeRoad(base + 91, record.intersectionId, SINK_ID, 333, "dry");
    roads.push(frontier, dry);
    roadState.set(frontier.ordinal, "frontier");
    roadState.set(dry.ordinal, "dry");
    incident.set(record.intersectionId, Object.freeze(roads.sort((a, b) => a.ordinal - b.ordinal)));
  }

  return {
    indexes: {
      intersectionById,
      gaugeByHwmId,
      floodIntersectionByHwmId,
      incidentRoadsByIntersection: incident,
    },
    overlay: { roadState },
  };
}

describe("Property 7: Gauge ranking ordering and tie-breaking", () => {
  // Feature: flood-resilience-routing, Property 7: Gauge ranking ordering and tie-breaking
  it("any permutation of the same impact records gives the same ordered ranking", () => {
    fc.assert(
      fc.property(gaugeImpactPermutationArbitrary(), ({ records, permuted }) => {
        const original = records.map(realise);
        const shuffled = permuted.map(realise);
        const a = buildFixture(original);
        const b = buildFixture(shuffled);

        const rankedA = rankGauges(a.indexes, a.overlay);
        const rankedB = rankGauges(b.indexes, b.overlay);

        // Same rows, same order, same ranks, whatever the input order.
        expect(rankedB).toEqual(rankedA);
        expect(rankedA.length).toBe(records.length);
        expect(rankedA.map((row) => row.rank)).toEqual(rankedA.map((_, index) => index + 1));

        // Ordered by (length desc, count desc, hwm_count desc, hwm_id asc).
        expect(firstRankingViolation(rankedA)).toBeNull();

        // Equal to an independent sort of the impact records.
        const expected = referenceRankGauges(original).map((record) => record.hwm_id);
        expect(rankedA.map((row) => row.hwm_id)).toEqual(expected);

        // The realised impact is what the rows report (distractors ignored).
        for (const row of rankedA) {
          const record = original.find((candidate) => candidate.hwm_id === row.hwm_id) as RealisedImpact;
          expect(row.floodedRoadCount).toBe(record.floodedRoadCount);
          expect(row.floodedRoadLengthM).toBe(record.floodedRoadLengthM);
          expect(row.linkedIntersectionHwmCount).toBe(record.linkedIntersectionHwmCount);
        }
      }),
      propertyConfig(7),
    );
  });

  // Feature: flood-resilience-routing, Property 7: Gauge ranking ordering and tie-breaking
  it("gauges with identical impact are ordered by ascending hwm_id", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 5000 }), { minLength: 2, maxLength: 12 }),
        fc.record({
          floodedRoadLengthM: fc.constantFrom(0, 5, 12.5),
          floodedRoadCount: fc.constantFrom(0, 1, 2),
          linkedIntersectionHwmCount: fc.constantFrom(0, 3),
        }),
        (hwmIds, impact) => {
          const records = hwmIds.map((hwm_id) =>
            realise({ hwm_id, intersectionId: 0, affected_count: 1, ...impact }),
          );
          const { indexes, overlay } = buildFixture(records);
          const ranked = rankGauges(indexes, overlay);
          expect(ranked.map((row) => row.hwm_id)).toEqual([...hwmIds].sort((x, y) => x - y));
        },
      ),
      propertyConfig(7),
    );
  });
});
