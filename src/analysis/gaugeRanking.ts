/**
 * Flood-gauge chokepoint ranking (Requirement 9; design.md, "KPI and gauge
 * ranking models").
 *
 * For every audited FloodGauge the ranking looks at the gauge's single
 * `FLOODS`-linked Intersection and its incident `ROAD` relationships (one
 * hop, either direction), counts only roads the scenario overlay marks
 * `submerged`, and builds the Gauge_Impact_Key:
 *
 *   (flooded road length in meters, flooded road count, linked hwm_count)
 *
 * sorted descending, with ascending `hwm_id` as the final tie-breaker.
 *
 * Documented choices:
 * - Every gauge in `gaugeByHwmId` yields exactly one row, including gauges
 *   with zero impact. A gauge with no `FLOODS` link, or a link to an
 *   intersection that is not indexed, throws `GaugeRankingError`: the graph
 *   contract guarantees one link per gauge, so this means the indexes are
 *   corrupt, and a silent zero row would hide that.
 * - A self-loop is one incident road and counts once; parallel roads
 *   between the same two intersections have distinct ordinals and count
 *   separately. Incident lists are de-duplicated by road ordinal, so
 *   hand-built indexes that list a self-loop twice still count it once.
 * - Lengths are summed in ascending road-ordinal order. Floating-point
 *   addition is not associative, so a fixed summation order makes the sum a
 *   pure function of the set of submerged incident roads, independent of
 *   input or index order. Lengths are then compared exactly: two lengths are
 *   "equal" only when those ordinal-ordered sums are exactly equal. There is
 *   no tolerance, which keeps the comparator a strict total preorder
 *   (transitive) and the ranking deterministic.
 * - `affected_count` is copied through as audited source data. It never
 *   feeds the impact key.
 * - `impactKey` is `[floodedRoadLengthM, floodedRoadCount,
 *   linkedIntersectionHwmCount, -hwm_id]`. The fourth entry encodes the
 *   ascending `hwm_id` tie-breaker so that one descending lexicographic
 *   comparison orders the whole key. `-hwm_id` is computed as `0 - hwm_id`
 *   so `hwm_id = 0` gives `+0`, never `-0`.
 * - `rank` starts at 1 and is assigned by sorted position. Gauges with equal
 *   first-three key fields still get distinct ranks, ordered by `hwm_id`.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type {
  GraphIndexes,
  HwmId,
  IntersectionId,
  RoadRecord,
} from "../data/graphTypes";
import type { ScenarioOverlay, StressOverlay } from "../scenario/scenarioTypes";

/** `[floodedRoadLengthM, floodedRoadCount, linkedIntersectionHwmCount, -hwm_id]`. Sorted descending. */
export type GaugeImpactKey = readonly [number, number, number, number];

export interface GaugeRankingRow {
  /** 1-based position in the sorted ranking. */
  readonly rank: number;
  readonly hwm_id: HwmId;
  readonly intersectionId: IntersectionId;
  /** Audited source value, shown as-is; never used as an impact score. */
  readonly affected_count: number;
  /** Sum of `length_m` over incident submerged roads, in meters. */
  readonly floodedRoadLengthM: number;
  /** Incident submerged road count (self-loop once, parallel roads separately). */
  readonly floodedRoadCount: number;
  /** Audited `hwm_count` of the linked Intersection. */
  readonly linkedIntersectionHwmCount: number;
  readonly impactKey: GaugeImpactKey;
}

/** The index parts the ranking reads. A full `GraphIndexes` satisfies this. */
export type GaugeRankingIndexes = Pick<
  GraphIndexes,
  "gaugeByHwmId" | "floodIntersectionByHwmId" | "intersectionById" | "incidentRoadsByIntersection"
>;

/** The overlay part the ranking reads. A full `ScenarioOverlay` satisfies this. */
export type GaugeRankingOverlay = Pick<ScenarioOverlay, "roadState">;

/**
 * A ranking stamped with the revisions it was computed for (FloodLine). The
 * stamp is identity only: ranking values and order come from the flood
 * scenario alone and do not change when a stress closure leaves them equal.
 */
export interface GaugeRankingResult {
  readonly scenarioRevision: number;
  /** Stress revision of the state the ranking was accepted for; 0 for a fresh session or when no stress overlay is supplied. */
  readonly stressRevision: number;
  readonly rows: readonly GaugeRankingRow[];
}

/** Thrown when a gauge has no usable linked Intersection in the indexes. */
export class GaugeRankingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GaugeRankingError";
  }
}

/**
 * Compares two impact keys so the sort puts the highest impact first and, for
 * complete ties, the smallest `hwm_id` first. Comparison is exact (no
 * tolerance). Returns a negative number when `a` ranks before `b`.
 */
export function compareGaugeImpactKeys(a: GaugeImpactKey, b: GaugeImpactKey): number {
  for (let i = 0; i < 4; i += 1) {
    const left = a[i] as number;
    const right = b[i] as number;
    if (left > right) return -1;
    if (left < right) return 1;
  }
  return 0;
}

/** Row comparator for `Array.prototype.sort`; ignores `rank`. */
export function compareGaugeRankingRows(
  a: Pick<GaugeRankingRow, "impactKey">,
  b: Pick<GaugeRankingRow, "impactKey">,
): number {
  return compareGaugeImpactKeys(a.impactKey, b.impactKey);
}

type UnrankedRow = Omit<GaugeRankingRow, "rank">;

/** Incident roads in ascending ordinal order with duplicate ordinals removed. */
function distinctByOrdinal(roads: readonly RoadRecord[]): readonly RoadRecord[] {
  let ordered = true;
  for (let i = 1; i < roads.length; i += 1) {
    if ((roads[i - 1] as RoadRecord).ordinal >= (roads[i] as RoadRecord).ordinal) {
      ordered = false;
      break;
    }
  }
  if (ordered) return roads;
  const sorted = roads.slice().sort((a, b) => a.ordinal - b.ordinal);
  return sorted.filter((road, i) => i === 0 || road.ordinal !== (sorted[i - 1] as RoadRecord).ordinal);
}

/**
 * Ranks every gauge by simulated one-hop ROAD impact under `overlay`.
 * Output order does not depend on the iteration order of the indexes.
 */
export function rankGauges(
  indexes: GaugeRankingIndexes,
  overlay: GaugeRankingOverlay,
): GaugeRankingRow[] {
  const rows: UnrankedRow[] = [];

  for (const gauge of indexes.gaugeByHwmId.values()) {
    const hwmId = gauge.hwm_id;
    const intersectionId = indexes.floodIntersectionByHwmId.get(hwmId);
    if (intersectionId === undefined) {
      throw new GaugeRankingError(`FloodGauge ${hwmId} has no FLOODS link`);
    }
    const intersection = indexes.intersectionById.get(intersectionId);
    if (intersection === undefined) {
      throw new GaugeRankingError(
        `FloodGauge ${hwmId} is linked to Intersection ${intersectionId}, which is not indexed`,
      );
    }

    let lengthM = 0;
    let count = 0;
    const incident = indexes.incidentRoadsByIntersection.get(intersectionId);
    if (incident !== undefined) {
      for (const road of distinctByOrdinal(incident)) {
        if (overlay.roadState.get(road.ordinal) !== "submerged") continue;
        lengthM += road.length_m;
        count += 1;
      }
    }

    const hwmCount = intersection.hwm_count;
    rows.push({
      hwm_id: hwmId,
      intersectionId,
      affected_count: gauge.affected_count,
      floodedRoadLengthM: lengthM,
      floodedRoadCount: count,
      linkedIntersectionHwmCount: hwmCount,
      impactKey: Object.freeze([lengthM, count, hwmCount, 0 - hwmId] as const),
    });
  }

  rows.sort(compareGaugeRankingRows);
  return rows.map((row, i) => Object.freeze({ rank: i + 1, ...row }));
}

/**
 * `rankGauges` wrapped with the current scenario and stress revisions. Rows
 * are exactly `rankGauges(indexes, overlay)`: stress never alters ranking
 * values, ranks, or order, and the audited `affected_count` stays source data.
 */
export function rankGaugesWithRevisions(
  indexes: GaugeRankingIndexes,
  overlay: GaugeRankingOverlay & Pick<ScenarioOverlay, "revision">,
  stress?: Pick<StressOverlay, "revision">,
): GaugeRankingResult {
  return Object.freeze({
    scenarioRevision: overlay.revision,
    stressRevision: stress === undefined ? 0 : stress.revision,
    rows: Object.freeze(rankGauges(indexes, overlay)),
  });
}
