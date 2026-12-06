/**
 * Coverage accounting and gate for the road geometry import (Requirements 7.1, 7.2, 7.3).
 *
 * `buildCoverageReport(joinResult, roads)` is pure. It turns a `joinRoads` result and the audited
 * ROAD list into:
 *   - `totals`: the `RoadGeometryManifestTotals` the manifest records (pass it to
 *     `buildRoadGeometry` as `options.totals`). `totalRoads` is the number of audited ROADs,
 *     `coveragePercent` is `entryCount / totalRoads * 100`, `byHighwayClass` counts only entries
 *     with a known highway (sorted keys), and the shape-length figures are informational.
 *   - `failures`: one record per failure kind with the full count and up to 20 offending ordinals
 *     or keys. Join failure kinds come from `joinRoads`; `coverage-gap` is added only when the join
 *     reported nothing but the entries still do not cover each ROAD ordinal exactly once.
 *   - `passed`: true only when there are no failures and coverage is exactly 100 percent, which is
 *     `entryCount === totalRoads`, so no floating point comparison decides the gate.
 *
 * `formatCoverageFailure(report)` renders the text the CLI prints before it exits non-zero.
 */
import type { RoadGeometryManifestTotals } from "../../src/geometry/presentationTypes.ts";
import { ROAD_JOIN_FAILURE_KINDS, type RoadJoinFailureKind, type RoadJoinResult } from "./roadJoin.ts";
import { MAX_OFFENDERS_PER_KIND, type RoadGraphOffender } from "./roadGraphSource.ts";

export const COVERAGE_GAP_KIND = "coverage-gap" as const;

export type CoverageFailureKind = RoadJoinFailureKind | typeof COVERAGE_GAP_KIND;

/** Report order: the join kinds in their fixed order, then the coverage gap. */
export const COVERAGE_FAILURE_KINDS: readonly CoverageFailureKind[] = [...ROAD_JOIN_FAILURE_KINDS, COVERAGE_GAP_KIND];

/** Plain-language names used in the printed report. */
export const COVERAGE_FAILURE_LABELS: Readonly<Record<CoverageFailureKind, string>> = {
  "road-without-edge": "ROADs with no joined edge",
  "duplicate-road-key": "duplicate ROAD (fromId, toId) keys",
  "duplicate-edge-key": "duplicate edge (source, target) keys",
  "edge-without-road": "unused edges (no ROAD)",
  "orientation-mismatch": "orientation failures",
  "node-mismatch": "node mismatches",
  "coverage-gap": "ROAD ordinals not covered exactly once",
};

/** Order in which the printed report lists the kinds (the order Requirement 7.3 names them). */
const REPORT_ORDER: readonly CoverageFailureKind[] = [
  "road-without-edge",
  "duplicate-road-key",
  "duplicate-edge-key",
  "edge-without-road",
  "orientation-mismatch",
  "node-mismatch",
  "coverage-gap",
];

export interface CoverageFailure {
  readonly kind: CoverageFailureKind;
  readonly label: string;
  /** Total occurrences, including those beyond the offender cap. */
  readonly count: number;
  /** At most `MAX_OFFENDERS_PER_KIND` offending ordinals or keys. */
  readonly offenders: readonly RoadGraphOffender[];
}

export interface CoverageReport {
  readonly totals: RoadGeometryManifestTotals;
  /** Failures in report order; only kinds with a non-zero count. */
  readonly failures: readonly CoverageFailure[];
  /** True only with no failures and exactly 100 percent coverage. */
  readonly passed: boolean;
}

/** The ROAD field the report reads. */
export interface CoverageRoad {
  readonly ordinal: number;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function buildTotals(joinResult: RoadJoinResult, totalRoads: number): RoadGeometryManifestTotals {
  const { entries } = joinResult;
  let named = 0;
  let twoPoint = 0;
  const classCounts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.name !== null) named++;
    if (entry.points.length === 2) twoPoint++;
    if (entry.highway !== null) classCounts.set(entry.highway, (classCounts.get(entry.highway) ?? 0) + 1);
  }
  const byHighwayClass: Record<string, number> = {};
  for (const key of [...classCounts.keys()].sort(compareStrings)) byHighwayClass[key] = classCounts.get(key)!;
  return {
    totalRoads,
    entryCount: entries.length,
    coveragePercent: totalRoads === 0 ? 100 : (entries.length / totalRoads) * 100,
    namedRoads: named,
    unnamedRoads: entries.length - named,
    twoPointRoads: twoPoint,
    byHighwayClass,
    shapeLengthDiffersCount: joinResult.diagnostics.shapeLengthDiffersCount,
    maxShapeToLengthRatio: joinResult.diagnostics.maxShapeToLengthRatio,
  };
}

/** Ordinal problems when the join reported no failure: each ROAD ordinal needs exactly one entry. */
function coverageGap(joinResult: RoadJoinResult, roads: readonly CoverageRoad[]): CoverageFailure | null {
  const roadCounts = new Map<number, number>();
  for (const road of roads) roadCounts.set(road.ordinal, (roadCounts.get(road.ordinal) ?? 0) + 1);
  const entryCounts = new Map<number, number>();
  for (const entry of joinResult.entries) entryCounts.set(entry.ordinal, (entryCounts.get(entry.ordinal) ?? 0) + 1);

  const problems: RoadGraphOffender[] = [];
  let count = 0;
  const note = (ref: string, detail: string): void => {
    count++;
    if (problems.length < MAX_OFFENDERS_PER_KIND) problems.push({ ref, detail });
  };

  const ordinals = [...new Set([...roadCounts.keys(), ...entryCounts.keys()])].sort((a, b) => a - b);
  for (const ordinal of ordinals) {
    const roadCount = roadCounts.get(ordinal) ?? 0;
    const entryCount = entryCounts.get(ordinal) ?? 0;
    if (roadCount === 0) note(`ordinal=${ordinal}`, "entry has no ROAD with this ordinal");
    else if (roadCount > 1) note(`ordinal=${ordinal}`, `${roadCount} ROADs share this ordinal`);
    else if (entryCount === 0) note(`ordinal=${ordinal}`, "ROAD has no entry");
    else if (entryCount > 1) note(`ordinal=${ordinal}`, `${entryCount} entries share this ordinal`);
  }
  if (count === 0) return null;
  return { kind: COVERAGE_GAP_KIND, label: COVERAGE_FAILURE_LABELS[COVERAGE_GAP_KIND], count, offenders: problems };
}

/** Computes the manifest totals, the failure records and the pass/fail gate. Pure. */
export function buildCoverageReport(joinResult: RoadJoinResult, roads: readonly CoverageRoad[]): CoverageReport {
  const totals = buildTotals(joinResult, roads.length);

  const byKind = new Map<CoverageFailureKind, CoverageFailure>();
  for (const failure of joinResult.failures) {
    byKind.set(failure.kind, {
      kind: failure.kind,
      label: COVERAGE_FAILURE_LABELS[failure.kind],
      count: failure.count,
      offenders: failure.offenders.slice(0, MAX_OFFENDERS_PER_KIND),
    });
  }
  if (byKind.size === 0) {
    const gap = coverageGap(joinResult, roads);
    if (gap) byKind.set(COVERAGE_GAP_KIND, gap);
  }

  const failures = REPORT_ORDER.flatMap((kind) => {
    const failure = byKind.get(kind);
    return failure ? [failure] : [];
  });
  const fullCoverage = totals.entryCount === totals.totalRoads;
  return { totals, failures, passed: failures.length === 0 && fullCoverage };
}

/** Text for a failed gate: coverage line, then each failure kind with its offenders. Empty when passed. */
export function formatCoverageFailure(report: CoverageReport): string {
  if (report.passed) return "";
  const { totals } = report;
  const lines = [
    `Road geometry coverage check failed: ${totals.entryCount} of ${totals.totalRoads} ROADs joined (${totals.coveragePercent}% coverage, 100% required).`,
  ];
  for (const failure of report.failures) {
    lines.push(`${failure.label}: ${failure.count}`);
    for (const offender of failure.offenders) lines.push(`  ${offender.ref}: ${offender.detail}`);
    // Counts can exceed the listed offenders (cap of 20, or one listed key per duplicate edge group).
    if (failure.count > failure.offenders.length) {
      lines.push(`  (${failure.offenders.length} listed of ${failure.count})`);
    }
  }
  return lines.join("\n");
}
