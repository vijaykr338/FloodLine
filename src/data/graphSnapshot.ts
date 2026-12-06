/**
 * Builds an immutable, validated `GraphSnapshot` from the generated graph
 * asset records, and computes the map-projection omissions for any snapshot.
 *
 * Validation separates two kinds of problems:
 *
 * - Structural problems (unsafe ids, negative or non-finite lengths, unknown
 *   statuses, dangling relationship endpoints, duplicate ids or ROAD
 *   ordinals, missing or repeated FLOODS links) make the build fail with a
 *   report. Nothing is silently repaired or dropped.
 * - Unrenderable coordinates are not structural. The intersection stays in
 *   the snapshot for analysis, and `computeMapDataWarnings` reports what the
 *   map must omit (Requirement 3.5).
 *
 * Parallel roads (same endpoints, different `ordinal`) are valid. Output
 * arrays are sorted by id, ordinal, or `hwm_id`, so equal input sets give
 * equal snapshots regardless of input order.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphAssetRecords, GraphManifest } from "./graphAssetTypes";
import { GRAPH_CONTRACT, isRoadStatus } from "./graphContract";
import { isRenderableCoordinate } from "./spatialGrid";
import type {
  CoordinateBounds,
  GraphCounts,
  GraphInventory,
  GraphSnapshot,
  HwmId,
  IntersectionId,
  IntersectionRecord,
  MapDataWarnings,
} from "./graphTypes";

/** At most this many issues are kept in a report; the total is always exact. */
export const MAX_REPORTED_SNAPSHOT_ISSUES = 50;

export type GraphSnapshotIssueCode =
  | "INVALID_RECORD"
  | "INVALID_ID"
  | "INVALID_PROPERTY"
  | "DUPLICATE_ID"
  | "DUPLICATE_ORDINAL"
  | "INVALID_LENGTH"
  | "UNKNOWN_STATUS"
  | "UNKNOWN_ENDPOINT"
  | "UNKNOWN_GAUGE"
  | "UNKNOWN_INTERSECTION"
  | "DUPLICATE_FLOOD_LINK"
  | "MISSING_FLOOD_LINK"
  | "MANIFEST_RECORD_COUNT_MISMATCH";

export type GraphSnapshotIssueEntity = "Intersection" | "FloodGauge" | "ROAD" | "FLOODS" | "manifest";

export interface GraphSnapshotIssue {
  readonly code: GraphSnapshotIssueCode;
  readonly entity: GraphSnapshotIssueEntity;
  /** Intersection id, ROAD ordinal, `hwm_id`, or null when no single record is at fault. */
  readonly key: number | null;
  readonly field: string | null;
  /** Safe to show to users: contains record keys and field names only. */
  readonly message: string;
}

export interface GraphSnapshotValidationReport {
  /** Exact number of issues found, which can exceed `issues.length`. */
  readonly totalIssueCount: number;
  /** The first `MAX_REPORTED_SNAPSHOT_ISSUES` issues in discovery order. */
  readonly issues: readonly GraphSnapshotIssue[];
  readonly countsByCode: Readonly<Partial<Record<GraphSnapshotIssueCode, number>>>;
}

export type GraphSnapshotBuildResult =
  | {
      readonly ok: true;
      readonly snapshot: GraphSnapshot;
      readonly mapWarnings: MapDataWarnings;
    }
  | { readonly ok: false; readonly report: GraphSnapshotValidationReport };

class IssueCollector {
  private total = 0;
  private readonly kept: GraphSnapshotIssue[] = [];
  private readonly byCode: Partial<Record<GraphSnapshotIssueCode, number>> = {};

  add(
    code: GraphSnapshotIssueCode,
    entity: GraphSnapshotIssueEntity,
    key: number | null,
    field: string | null,
    message: string,
  ): void {
    this.total += 1;
    this.byCode[code] = (this.byCode[code] ?? 0) + 1;
    if (this.kept.length < MAX_REPORTED_SNAPSHOT_ISSUES) this.kept.push({ code, entity, key, field, message });
  }

  get count(): number {
    return this.total;
  }

  report(): GraphSnapshotValidationReport {
    return { totalIssueCount: this.total, issues: this.kept, countsByCode: this.byCode };
  }
}

const isSafeInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const byNumber = <T>(pick: (item: T) => number) => (a: T, b: T): number => pick(a) - pick(b);

function sortedCopy<T>(items: readonly T[], pick: (item: T) => number): readonly T[] {
  return Object.freeze(items.slice().sort(byNumber(pick)));
}

function describe(entity: string, key: unknown): string {
  return `${entity} ${String(key)}`;
}

/**
 * Validates `records` and builds the snapshot. When `manifest` is given, its
 * `recordCounts` must equal the number of records actually received.
 */
export function buildGraphSnapshot(
  records: GraphAssetRecords,
  manifest?: Pick<GraphManifest, "recordCounts">,
): GraphSnapshotBuildResult {
  const issues = new IssueCollector();

  // --- Intersections -------------------------------------------------------
  const intersectionIds = new Set<IntersectionId>();
  records.intersections.forEach((record, index) => {
    if (!isObject(record)) {
      issues.add("INVALID_RECORD", "Intersection", null, null, `Intersection record at index ${index} is not an object`);
      return;
    }
    const { id } = record;
    if (!isSafeInt(id)) {
      issues.add("INVALID_ID", "Intersection", null, "id", `Intersection record at index ${index} has an id that is not a safe integer`);
      return;
    }
    const label = describe("Intersection", id);
    if (intersectionIds.has(id)) issues.add("DUPLICATE_ID", "Intersection", id, "id", `${label} appears more than once`);
    intersectionIds.add(id);
    if (!isSafeInt(record.component_id)) {
      issues.add("INVALID_PROPERTY", "Intersection", id, "component_id", `${label} component_id is not a safe integer`);
    }
    if (!isSafeInt(record.hwm_count) || record.hwm_count < 0) {
      issues.add("INVALID_PROPERTY", "Intersection", id, "hwm_count", `${label} hwm_count is not a non-negative safe integer`);
    }
    if (typeof record.is_flooded !== "boolean") {
      issues.add("INVALID_PROPERTY", "Intersection", id, "is_flooded", `${label} is_flooded is not a boolean`);
    }
    if (typeof record.is_lcc !== "boolean") {
      issues.add("INVALID_PROPERTY", "Intersection", id, "is_lcc", `${label} is_lcc is not a boolean`);
    }
    // lat/lon are deliberately not checked here: unrenderable coordinates are map warnings, not graph errors.
  });

  // --- Gauges --------------------------------------------------------------
  const gaugeIds = new Set<HwmId>();
  records.gauges.forEach((record, index) => {
    if (!isObject(record)) {
      issues.add("INVALID_RECORD", "FloodGauge", null, null, `FloodGauge record at index ${index} is not an object`);
      return;
    }
    const hwmId = record.hwm_id;
    if (!isSafeInt(hwmId)) {
      issues.add("INVALID_ID", "FloodGauge", null, "hwm_id", `FloodGauge record at index ${index} has an hwm_id that is not a safe integer`);
      return;
    }
    const label = describe("FloodGauge", hwmId);
    if (gaugeIds.has(hwmId)) issues.add("DUPLICATE_ID", "FloodGauge", hwmId, "hwm_id", `${label} appears more than once`);
    gaugeIds.add(hwmId);
    if (!isSafeInt(record.affected_count) || record.affected_count < 0) {
      issues.add("INVALID_PROPERTY", "FloodGauge", hwmId, "affected_count", `${label} affected_count is not a non-negative safe integer`);
    }
  });

  // --- Roads ---------------------------------------------------------------
  const ordinals = new Set<number>();
  records.roads.forEach((record, index) => {
    if (!isObject(record)) {
      issues.add("INVALID_RECORD", "ROAD", null, null, `ROAD record at index ${index} is not an object`);
      return;
    }
    const { ordinal } = record;
    if (!isSafeInt(ordinal) || ordinal < 0) {
      issues.add("INVALID_ID", "ROAD", null, "ordinal", `ROAD record at index ${index} has an ordinal that is not a non-negative safe integer`);
      return;
    }
    const label = describe("ROAD", ordinal);
    if (ordinals.has(ordinal)) {
      issues.add("DUPLICATE_ORDINAL", "ROAD", ordinal, "ordinal", `${label} ordinal is used by more than one road`);
    }
    ordinals.add(ordinal);
    for (const field of ["fromId", "toId"] as const) {
      const endpoint = record[field];
      if (!isSafeInt(endpoint)) {
        issues.add("INVALID_ID", "ROAD", ordinal, field, `${label} ${field} is not a safe integer`);
      } else if (!intersectionIds.has(endpoint)) {
        issues.add("UNKNOWN_ENDPOINT", "ROAD", ordinal, field, `${label} ${field} ${endpoint} is not an Intersection in the graph`);
      }
    }
    const length = record.length_m;
    if (typeof length !== "number" || !Number.isFinite(length) || length < 0) {
      issues.add("INVALID_LENGTH", "ROAD", ordinal, "length_m", `${label} length_m is not a finite, non-negative number`);
    }
    if (!isRoadStatus(record.status)) {
      issues.add("UNKNOWN_STATUS", "ROAD", ordinal, "status", `${label} status is not one of ${GRAPH_CONTRACT.roadStatuses.join(", ")}`);
    }
  });

  // --- Flood links ---------------------------------------------------------
  const linkedGauges = new Set<HwmId>();
  records.floods.forEach((record, index) => {
    if (!isObject(record)) {
      issues.add("INVALID_RECORD", "FLOODS", null, null, `FLOODS record at index ${index} is not an object`);
      return;
    }
    const hwmId = record.hwm_id;
    if (!isSafeInt(hwmId)) {
      issues.add("INVALID_ID", "FLOODS", null, "hwm_id", `FLOODS record at index ${index} has an hwm_id that is not a safe integer`);
      return;
    }
    const label = describe("FLOODS link from FloodGauge", hwmId);
    if (!gaugeIds.has(hwmId)) issues.add("UNKNOWN_GAUGE", "FLOODS", hwmId, "hwm_id", `${label} references a gauge that is not in the graph`);
    if (linkedGauges.has(hwmId)) {
      issues.add("DUPLICATE_FLOOD_LINK", "FLOODS", hwmId, "hwm_id", `${label} appears more than once; each gauge has exactly one link`);
    }
    linkedGauges.add(hwmId);
    const target = record.intersectionId;
    if (!isSafeInt(target)) {
      issues.add("INVALID_ID", "FLOODS", hwmId, "intersectionId", `${label} has an intersectionId that is not a safe integer`);
    } else if (!intersectionIds.has(target)) {
      issues.add("UNKNOWN_INTERSECTION", "FLOODS", hwmId, "intersectionId", `${label} references Intersection ${target}, which is not in the graph`);
    }
  });
  for (const hwmId of gaugeIds) {
    if (!linkedGauges.has(hwmId)) {
      issues.add("MISSING_FLOOD_LINK", "FloodGauge", hwmId, null, `${describe("FloodGauge", hwmId)} has no FLOODS link`);
    }
  }

  // --- Manifest ------------------------------------------------------------
  if (manifest !== undefined) {
    const actual: GraphCounts = {
      intersections: records.intersections.length,
      gauges: records.gauges.length,
      roads: records.roads.length,
      floods: records.floods.length,
    };
    for (const field of ["intersections", "gauges", "roads", "floods"] as const) {
      if (manifest.recordCounts[field] !== actual[field]) {
        issues.add(
          "MANIFEST_RECORD_COUNT_MISMATCH",
          "manifest",
          null,
          `recordCounts.${field}`,
          `Manifest lists ${manifest.recordCounts[field]} ${field} records but ${actual[field]} were loaded`,
        );
      }
    }
  }

  if (issues.count > 0) return { ok: false, report: issues.report() };

  // --- Assemble (records are valid, so sorting keys are real numbers) -------
  const intersections = sortedCopy(records.intersections, (node) => node.id);
  const gauges = sortedCopy(records.gauges, (gauge) => gauge.hwm_id);
  const roads = sortedCopy(records.roads, (road) => road.ordinal);
  const floods = sortedCopy(records.floods, (link) => link.hwm_id);

  const snapshot: GraphSnapshot = Object.freeze({
    intersections,
    gauges,
    roads,
    floods,
    inventory: computeGraphInventory(intersections, gauges.length, roads.length, floods.length),
  });
  return { ok: true, snapshot, mapWarnings: computeMapDataWarnings(snapshot) };
}

/**
 * Inventory of a validated record set. The bounds cover only intersections
 * with renderable coordinates; with none, the audited bounds are used.
 */
function computeGraphInventory(
  intersections: readonly IntersectionRecord[],
  gaugeCount: number,
  roadCount: number,
  floodCount: number,
): GraphInventory {
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  const componentIds = new Set<number>();
  for (const node of intersections) {
    componentIds.add(node.component_id);
    if (!isRenderableCoordinate(node.lat, node.lon)) continue;
    if (node.lat < minLat) minLat = node.lat;
    if (node.lat > maxLat) maxLat = node.lat;
    if (node.lon < minLon) minLon = node.lon;
    if (node.lon > maxLon) maxLon = node.lon;
  }
  const coordinateBounds: CoordinateBounds = Object.freeze(
    minLat === Infinity ? { ...GRAPH_CONTRACT.coordinateBounds } : { minLat, maxLat, minLon, maxLon },
  );
  return Object.freeze({
    intersections: intersections.length,
    gauges: gaugeCount,
    roads: roadCount,
    floods: floodCount,
    coordinateBounds,
    componentCount: componentIds.size,
  });
}

/**
 * Entities the map cannot draw because a required coordinate is not
 * renderable: intersections with their own bad coordinate, roads with a bad
 * or unknown endpoint, and gauges whose linked intersection is missing or bad.
 * Works on any snapshot, including ones not produced by `buildGraphSnapshot`.
 * Lists are ascending by id, ordinal, or `hwm_id`.
 */
export function computeMapDataWarnings(snapshot: GraphSnapshot): MapDataWarnings {
  const renderable = new Set<IntersectionId>();
  const omittedIntersectionIds: IntersectionId[] = [];
  for (const node of snapshot.intersections) {
    if (isRenderableCoordinate(node.lat, node.lon)) renderable.add(node.id);
    else omittedIntersectionIds.push(node.id);
  }

  const omittedRoadOrdinals: number[] = [];
  for (const road of snapshot.roads) {
    if (!renderable.has(road.fromId) || !renderable.has(road.toId)) omittedRoadOrdinals.push(road.ordinal);
  }

  const linkedIntersection = new Map<HwmId, IntersectionId>();
  for (const link of snapshot.floods) linkedIntersection.set(link.hwm_id, link.intersectionId);
  const omittedGaugeHwmIds: HwmId[] = [];
  for (const gauge of snapshot.gauges) {
    const target = linkedIntersection.get(gauge.hwm_id);
    if (target === undefined || !renderable.has(target)) omittedGaugeHwmIds.push(gauge.hwm_id);
  }

  const ascending = (a: number, b: number): number => a - b;
  omittedIntersectionIds.sort(ascending);
  omittedRoadOrdinals.sort(ascending);
  omittedGaugeHwmIds.sort(ascending);

  return Object.freeze({
    omittedIntersectionIds: Object.freeze(omittedIntersectionIds),
    omittedRoadOrdinals: Object.freeze(omittedRoadOrdinals),
    omittedGaugeHwmIds: Object.freeze(omittedGaugeHwmIds),
    omittedIntersections: omittedIntersectionIds.length,
    omittedRoads: omittedRoadOrdinals.length,
    omittedGauges: omittedGaugeHwmIds.length,
    totalOmitted: omittedIntersectionIds.length + omittedRoadOrdinals.length + omittedGaugeHwmIds.length,
  });
}
