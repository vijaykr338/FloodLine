/**
 * Graph contract validation (Requirements 1.2, 1.3, 2.2, 11.4).
 *
 * Two layers:
 *
 * 1. {@link compareInventoryToContract}: a pure function that compares what a
 *    graph reports about itself (an {@link ObservedGraphInventory}) with the
 *    audited `GRAPH_CONTRACT` and returns one {@link ContractMismatch} per
 *    difference. Property tests mutate inventories and call this directly.
 * 2. {@link createContractValidator}: the `GraphContractValidator` seam used by
 *    `relateDbAdapter.ts`. It runs a fixed set of bounded, read-only,
 *    aggregating Cypher queries (a few dozen result rows in total, never a
 *    per-entity result set), assembles an inventory, and compares it to the
 *    contract and to the asset manifest.
 *
 * Mismatch paths are dotted contract locations:
 *
 * | Path | Meaning |
 * |---|---|
 * | `labels.<Label>` | a required label is absent (`actual: null`) or an unexpected one is present (`expected: "absent"`) |
 * | `relationshipTypes.<Type>` | same, for relationship types |
 * | `counts.<intersections\|gauges\|roads\|floods>` | audited entity count |
 * | `<group>.<property>` | property missing (`expected` is the name, `actual` null), wrong type (`expected`/`actual` are type names), or unexpected (`expected: "absent"`); `group` is `intersectionProperties`, `gaugeProperties`, `roadProperties`, or `floodProperties` |
 * | `<group>.<property>.presentOn` | property present on fewer entities than exist |
 * | `roadStatuses.<value>` | a `ROAD.status` value that is not audited |
 * | `labelSets.<Labels>` | nodes carrying no label or a label combination other than one contract label |
 * | `endpoints.ROAD`, `endpoints.FLOODS` | relationships whose endpoints have the wrong labels |
 * | `coordinateBounds.<minLat\|maxLat\|minLon\|maxLon>` | observed coordinate extent |
 * | `componentSummary.*`, `audited.*` | other audited measurements |
 * | `manifest.*` | the asset manifest disagrees with the contract |
 * | `checks.<name>` | a measurement query failed in the engine (for example, wrong value types) |
 *
 * Pure of React and Leaflet. Messages are short, user-safe sentences; strings
 * that originate in the graph (labels, property names, status values) are
 * sanitized and truncated before they reach a path or message.
 */
import type { EnvelopeCypherExecutor, GraphContractValidator } from "./relateDbAdapter";
import type { ContractMismatch, ContractValidationResult, GraphManifest } from "./graphAssetTypes";
import {
  AUDITED_RELATE_VERSION,
  AUDITED_RELATE_WASM_PACKAGE_VERSION,
  GRAPH_ASSET_SCHEMA_VERSION,
  GRAPH_CONTRACT,
  type GraphContract,
  type GraphScalarType,
} from "./graphContract";
import { isGraphQueryError } from "./graphQueryError";
import type { CoordinateBounds, GraphInventory } from "./graphTypes";
import type { WireRow } from "./wireEnvelope";

// ---------------------------------------------------------------------------
// Observed inventory (input of the pure comparison)
// ---------------------------------------------------------------------------

export interface ObservedRange {
  readonly min: number | null;
  readonly max: number | null;
}

/** Optional audited measurements; omitted by schema-only mutation fixtures. */
export interface ObservedMeasurements {
  readonly coordinateBounds: Readonly<Record<keyof CoordinateBounds, number | null>>;
  readonly componentCount: number | null;
  readonly componentIdRange: ObservedRange;
  readonly intersectionIdRange: ObservedRange;
  readonly hwmIdRange: ObservedRange;
  readonly gaugeAffectedCountRange: ObservedRange;
  readonly roadLengthRangeM: ObservedRange;
  readonly floodedIntersections: number | null;
  readonly lccIntersections: number | null;
  readonly intersectionsLinkedByFloods: number | null;
  /** Number of ROAD relationships per distinct `status` value (null statuses excluded). */
  readonly roadStatusCounts: Readonly<Record<string, number>>;
  /** `ROAD` relationships whose endpoints are not both `Intersection`. */
  readonly invalidRoadEndpoints: number | null;
  /** `FLOODS` relationships that do not run `FloodGauge` to `Intersection`. */
  readonly invalidFloodEndpoints: number | null;
}

export type PropertyGroup =
  | "intersectionProperties"
  | "gaugeProperties"
  | "roadProperties"
  | "floodProperties";

/**
 * What a graph reports about itself. The schema part is required and is
 * structurally compatible with `ObservedGraphDescription` from
 * `src/testFixtures/graphGenerators.ts`; everything else is optional so a
 * schema-only mutation fixture can be compared without live measurements.
 */
export interface ObservedGraphInventory {
  readonly labels: readonly string[];
  readonly relationshipTypes: readonly string[];
  readonly counts: {
    readonly intersections: number;
    readonly gauges: number;
    readonly roads: number;
    readonly floods: number;
  };
  /** Property name to scalar type name (`Integer`, `Float`, `Boolean`, `String`, or `A|B` when mixed). */
  readonly intersectionProperties: Readonly<Record<string, string>>;
  readonly gaugeProperties: Readonly<Record<string, string>>;
  readonly roadProperties: Readonly<Record<string, string>>;
  readonly floodProperties: Readonly<Record<string, string>>;
  /** Property name to the number of entities carrying it, per group. */
  readonly propertyPresence?: Readonly<Partial<Record<PropertyGroup, Readonly<Record<string, number>>>>>;
  /** Node label combinations (labels sorted, joined with `:`; `""` for none) to node count. */
  readonly labelSets?: Readonly<Record<string, number>>;
  readonly measurements?: ObservedMeasurements;
  /** Names of measurement queries the engine rejected. */
  readonly failedChecks?: readonly string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Absolute tolerance for comparing floats that were round-tripped through JSON/the engine. */
export const CONTRACT_NUMERIC_TOLERANCE = 1e-9;

/** Upper bound on rows returned by every aggregated listing query. */
export const CONTRACT_QUERY_ROW_LIMIT = 50;

const MAX_TEXT_LENGTH = 48;

/** Makes graph-derived text safe for paths and messages: printable ASCII only, truncated. */
function safeText(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_:.|\- ]/g, "?");
  return cleaned.length > MAX_TEXT_LENGTH ? `${cleaned.slice(0, MAX_TEXT_LENGTH)}...` : cleaned;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? value.toLocaleString("en-US") : String(value);
}

function plural(count: number, noun: string): string {
  return `${formatNumber(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function formatActual(value: number | null): string {
  return value === null ? "no value" : formatNumber(value);
}

function sameNumber(expected: number, actual: number | null): boolean {
  return actual !== null && Math.abs(expected - actual) <= CONTRACT_NUMERIC_TOLERANCE;
}

const ENTITY_DESCRIPTIONS: Readonly<Record<PropertyGroup, string>> = {
  intersectionProperties: "Intersection nodes",
  gaugeProperties: "FloodGauge nodes",
  roadProperties: "ROAD relationships",
  floodProperties: "FLOODS relationships",
};

const PROPERTY_GROUPS: readonly PropertyGroup[] = [
  "intersectionProperties",
  "gaugeProperties",
  "roadProperties",
  "floodProperties",
];

/** Entity count (from `counts`) that every entity of a group is measured against. */
const GROUP_COUNT_KEY = {
  intersectionProperties: "intersections",
  gaugeProperties: "gauges",
  roadProperties: "roads",
  floodProperties: "floods",
} as const satisfies Record<PropertyGroup, keyof ObservedGraphInventory["counts"]>;

const COUNT_DESCRIPTIONS = {
  intersections: "Intersection nodes",
  gauges: "FloodGauge nodes",
  roads: "ROAD relationships",
  floods: "FLOODS relationships",
} as const satisfies Record<keyof ObservedGraphInventory["counts"], string>;

// ---------------------------------------------------------------------------
// Pure comparison
// ---------------------------------------------------------------------------

function compareNames(
  kind: "labels" | "relationshipTypes",
  noun: string,
  expected: readonly string[],
  actual: readonly string[],
  out: ContractMismatch[],
): void {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  for (const name of expected) {
    if (!actualSet.has(name)) {
      out.push({
        path: `${kind}.${safeText(name)}`,
        expected: name,
        actual: null,
        message: `Required ${noun} "${safeText(name)}" was not found in the loaded graph.`,
      });
    }
  }
  for (const name of actualSet) {
    if (!expectedSet.has(name)) {
      out.push({
        path: `${kind}.${safeText(name)}`,
        expected: "absent",
        actual: safeText(name),
        message: `The loaded graph has an unexpected ${noun} "${safeText(name)}".`,
      });
    }
  }
}

function compareProperties(
  group: PropertyGroup,
  expected: Readonly<Record<string, GraphScalarType>>,
  actual: Readonly<Record<string, string>>,
  inventory: ObservedGraphInventory,
  out: ContractMismatch[],
): void {
  const entities = ENTITY_DESCRIPTIONS[group];
  for (const [name, type] of Object.entries(expected)) {
    const observed = Object.prototype.hasOwnProperty.call(actual, name) ? actual[name] : undefined;
    if (observed === undefined) {
      out.push({
        path: `${group}.${name}`,
        expected: name,
        actual: null,
        message: `${entities} are missing required property "${name}" (${type}).`,
      });
      continue;
    }
    if (observed !== type) {
      out.push({
        path: `${group}.${name}`,
        expected: type,
        actual: safeText(observed),
        message: `Property "${name}" on ${entities} should be ${type} but is ${safeText(observed)}.`,
      });
      continue;
    }
    const presence = inventory.propertyPresence?.[group]?.[name];
    const total = inventory.counts[GROUP_COUNT_KEY[group]];
    if (presence !== undefined && presence !== total) {
      out.push({
        path: `${group}.${name}.presentOn`,
        expected: total,
        actual: presence,
        message: `Property "${name}" is set on ${formatNumber(presence)} of ${formatNumber(total)} ${entities}.`,
      });
    }
  }
  for (const [name, type] of Object.entries(actual)) {
    if (!Object.prototype.hasOwnProperty.call(expected, name)) {
      out.push({
        path: `${group}.${safeText(name)}`,
        expected: "absent",
        actual: safeText(type),
        message: `${entities} have an unexpected property "${safeText(name)}".`,
      });
    }
  }
}

function compareNumber(
  path: string,
  description: string,
  expected: number,
  actual: number | null,
  out: ContractMismatch[],
): void {
  if (sameNumber(expected, actual)) return;
  out.push({
    path,
    expected,
    actual,
    message: `${description}: expected ${formatNumber(expected)} but found ${formatActual(actual)}.`,
  });
}

function compareRange(
  path: string,
  description: string,
  expected: { readonly min: number; readonly max: number },
  actual: ObservedRange,
  out: ContractMismatch[],
): void {
  compareNumber(`${path}.min`, `${description} (minimum)`, expected.min, actual.min, out);
  compareNumber(`${path}.max`, `${description} (maximum)`, expected.max, actual.max, out);
}

function compareMeasurements(
  measured: ObservedMeasurements,
  contract: GraphContract,
  out: ContractMismatch[],
): void {
  const { coordinateBounds: expectedBounds, audited, componentSummary } = contract;
  for (const key of ["minLat", "maxLat", "minLon", "maxLon"] as const) {
    compareNumber(
      `coordinateBounds.${key}`,
      `Coordinate bound ${key}`,
      expectedBounds[key],
      measured.coordinateBounds[key],
      out,
    );
  }
  compareNumber(
    "componentSummary.verifiedComponentCount",
    "Verified component count",
    componentSummary.verifiedComponentCount,
    measured.componentCount,
    out,
  );
  compareRange(
    "componentSummary.componentIdRange",
    "Intersection component_id range",
    componentSummary.componentIdRange,
    measured.componentIdRange,
    out,
  );
  compareRange("audited.intersectionIdRange", "Intersection id range", audited.intersectionIdRange, measured.intersectionIdRange, out);
  compareRange("audited.hwmIdRange", "FloodGauge hwm_id range", audited.hwmIdRange, measured.hwmIdRange, out);
  compareRange(
    "audited.gaugeAffectedCount",
    "FloodGauge affected_count",
    { min: audited.gaugeAffectedCount, max: audited.gaugeAffectedCount },
    measured.gaugeAffectedCountRange,
    out,
  );
  compareRange("audited.roadLengthRangeM", "ROAD length_m range", audited.roadLengthRangeM, measured.roadLengthRangeM, out);
  compareNumber("audited.floodedIntersections", "Flooded intersections", audited.floodedIntersections, measured.floodedIntersections, out);
  compareNumber("audited.lccIntersections", "Largest-connected-component intersections", audited.lccIntersections, measured.lccIntersections, out);
  compareNumber(
    "audited.intersectionsLinkedByFloods",
    "Intersections linked by FLOODS",
    audited.intersectionsLinkedByFloods,
    measured.intersectionsLinkedByFloods,
    out,
  );

  const knownStatuses = new Set<string>(contract.roadStatuses);
  for (const status of contract.roadStatuses) {
    compareNumber(
      `audited.roadStatusCounts.${status}`,
      `ROAD relationships with status "${status}"`,
      audited.roadStatusCounts[status],
      Object.prototype.hasOwnProperty.call(measured.roadStatusCounts, status) ? (measured.roadStatusCounts[status] ?? 0) : 0,
      out,
    );
  }
  for (const [status, count] of Object.entries(measured.roadStatusCounts)) {
    if (!knownStatuses.has(status)) {
      out.push({
        path: `roadStatuses.${safeText(status)}`,
        expected: contract.roadStatuses.join("|"),
        actual: safeText(status),
        message: `${plural(count, "ROAD relationship")} ${count === 1 ? "has" : "have"} the unknown status "${safeText(status)}".`,
      });
    }
  }

  compareNumber("endpoints.ROAD", "ROAD relationships not joining two Intersections", 0, measured.invalidRoadEndpoints, out);
  compareNumber("endpoints.FLOODS", "FLOODS relationships not joining a FloodGauge to an Intersection", 0, measured.invalidFloodEndpoints, out);
}

/**
 * Compares an observed graph inventory with the contract. Returns one mismatch
 * per difference, in a stable order (labels, relationship types, counts,
 * property groups, then optional checks). Never throws.
 */
export function compareInventoryToContract(
  actual: ObservedGraphInventory,
  contract: GraphContract = GRAPH_CONTRACT,
): ContractMismatch[] {
  const out: ContractMismatch[] = [];

  compareNames("labels", "node label", contract.labels, actual.labels, out);
  compareNames("relationshipTypes", "relationship type", contract.relationshipTypes, actual.relationshipTypes, out);

  for (const key of Object.keys(COUNT_DESCRIPTIONS) as (keyof typeof COUNT_DESCRIPTIONS)[]) {
    const expected = contract.counts[key];
    const observed = actual.counts[key];
    if (observed !== expected) {
      out.push({
        path: `counts.${key}`,
        expected,
        actual: observed,
        message: `Expected ${formatNumber(expected)} ${COUNT_DESCRIPTIONS[key]} but found ${formatNumber(observed)}.`,
      });
    }
  }

  for (const group of PROPERTY_GROUPS) {
    compareProperties(group, contract[group], actual[group], actual, out);
  }

  if (actual.labelSets !== undefined) {
    const allowed = new Set(contract.labels);
    for (const [labelSet, count] of Object.entries(actual.labelSets)) {
      if (!allowed.has(labelSet)) {
        const shown = labelSet === "" ? "(none)" : safeText(labelSet);
        out.push({
          path: `labelSets.${shown}`,
          expected: 0,
          actual: count,
          message: `${plural(count, "node")} ${count === 1 ? "carries" : "carry"} ${labelSet === "" ? "no label" : `the label combination "${shown}"`} instead of exactly one audited label.`,
        });
      }
    }
  }

  if (actual.measurements !== undefined) compareMeasurements(actual.measurements, contract, out);

  for (const name of actual.failedChecks ?? []) {
    out.push({
      path: `checks.${safeText(name)}`,
      expected: "query succeeds",
      actual: "query failed",
      message: `The graph check "${safeText(name)}" could not run; the stored values probably have the wrong types.`,
    });
  }

  return out;
}

/** Compares the asset manifest with the contract (`manifest.*` paths). */
export function compareManifestToContract(
  manifest: GraphManifest,
  contract: GraphContract = GRAPH_CONTRACT,
): ContractMismatch[] {
  const out: ContractMismatch[] = [];
  const text = (path: string, description: string, expected: string, actual: string | undefined): void => {
    if (actual === expected) return;
    out.push({
      path,
      expected,
      actual: actual === undefined ? null : safeText(String(actual)),
      message: `${description}: expected ${expected} but the graph bundle declares ${actual === undefined ? "nothing" : safeText(String(actual))}.`,
    });
  };

  text("manifest.relateVersion", "Relate version", AUDITED_RELATE_VERSION, manifest.relateVersion);
  text("manifest.packageVersion", "Relate WASM package version", AUDITED_RELATE_WASM_PACKAGE_VERSION, manifest.packageVersion);
  compareNumber("manifest.schemaVersion", "Graph bundle schema version", GRAPH_ASSET_SCHEMA_VERSION, finiteOrNull(manifest.schemaVersion), out);

  for (const group of ["counts", "recordCounts"] as const) {
    for (const key of Object.keys(COUNT_DESCRIPTIONS) as (keyof typeof COUNT_DESCRIPTIONS)[]) {
      compareNumber(
        `manifest.${group}.${key}`,
        `Bundle ${group === "counts" ? "source" : "record"} count of ${COUNT_DESCRIPTIONS[key]}`,
        contract.counts[key],
        finiteOrNull(manifest[group]?.[key]),
        out,
      );
    }
  }
  for (const key of ["minLat", "maxLat", "minLon", "maxLon"] as const) {
    compareNumber(
      `manifest.coordinateBounds.${key}`,
      `Bundle coordinate bound ${key}`,
      contract.coordinateBounds[key],
      finiteOrNull(manifest.coordinateBounds?.[key]),
      out,
    );
  }
  compareNumber(
    "manifest.componentCount",
    "Bundle component count",
    contract.componentSummary.verifiedComponentCount,
    finiteOrNull(manifest.componentCount),
    out,
  );
  return out;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// ---------------------------------------------------------------------------
// Queries. Fixed text; the only parameter is the row limit.
// ---------------------------------------------------------------------------

const LABEL_SETS_QUERY =
  "MATCH (n) RETURN labels(n) AS labelSet, count(*) AS c ORDER BY c DESC LIMIT $limit";

const RELATIONSHIP_TYPES_QUERY =
  "MATCH ()-[r]->() RETURN type(r) AS relType, count(*) AS c ORDER BY relType LIMIT $limit";

/** Property names, value types and presence counts, aggregated per (name, type). */
const PROPERTY_QUERIES: Readonly<Record<PropertyGroup, string>> = {
  intersectionProperties:
    "MATCH (n:Intersection) UNWIND keys(n) AS k RETURN k, valueType(n[k]) AS t, count(*) AS c ORDER BY k, t LIMIT $limit",
  gaugeProperties:
    "MATCH (n:FloodGauge) UNWIND keys(n) AS k RETURN k, valueType(n[k]) AS t, count(*) AS c ORDER BY k, t LIMIT $limit",
  roadProperties:
    "MATCH ()-[r:ROAD]->() UNWIND keys(r) AS k RETURN k, valueType(r[k]) AS t, count(*) AS c ORDER BY k, t LIMIT $limit",
  floodProperties:
    "MATCH ()-[r:FLOODS]->() UNWIND keys(r) AS k RETURN k, valueType(r[k]) AS t, count(*) AS c ORDER BY k, t LIMIT $limit",
};

const MEASUREMENT_QUERIES = {
  intersectionStats: `MATCH (n:Intersection)
RETURN min(n.lat) AS minLat, max(n.lat) AS maxLat, min(n.lon) AS minLon, max(n.lon) AS maxLon,
  count(DISTINCT n.component_id) AS componentCount,
  min(n.component_id) AS minComponentId, max(n.component_id) AS maxComponentId,
  min(n.id) AS minId, max(n.id) AS maxId,
  sum(CASE WHEN n.is_flooded = true THEN 1 ELSE 0 END) AS flooded,
  sum(CASE WHEN n.is_lcc = true THEN 1 ELSE 0 END) AS lcc`,
  gaugeStats:
    "MATCH (g:FloodGauge) RETURN min(g.hwm_id) AS minHwm, max(g.hwm_id) AS maxHwm, min(g.affected_count) AS minAffected, max(g.affected_count) AS maxAffected",
  roadLengths: "MATCH ()-[r:ROAD]->() RETURN min(r.length_m) AS minLength, max(r.length_m) AS maxLength",
  roadStatuses:
    "MATCH ()-[r:ROAD]->() WHERE r.status IS NOT NULL RETURN r.status AS status, count(*) AS c ORDER BY status LIMIT $limit",
  linkedIntersections:
    "MATCH (:FloodGauge)-[:FLOODS]->(n:Intersection) RETURN count(DISTINCT n) AS c",
  invalidRoadEndpoints:
    "MATCH (a)-[r:ROAD]->(b) WHERE NOT (a:Intersection AND b:Intersection) RETURN count(r) AS c",
  invalidFloodEndpoints:
    "MATCH (a)-[r:FLOODS]->(b) WHERE NOT (a:FloodGauge AND b:Intersection) RETURN count(r) AS c",
} as const;

type MeasurementName = keyof typeof MEASUREMENT_QUERIES;

const LIMIT_PARAMS = { limit: CONTRACT_QUERY_ROW_LIMIT } as const;

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asCount(value: unknown): number {
  return asNumber(value) ?? 0;
}

/** `"INTEGER NOT NULL"` to `"Integer"`; unknown engine types are kept (capitalized). */
export function normalizeEngineType(engineType: unknown): string {
  if (typeof engineType !== "string") return "Unknown";
  const base = engineType.replace(/\s+NOT\s+NULL$/i, "").trim().toUpperCase();
  switch (base) {
    case "INTEGER":
      return "Integer";
    case "FLOAT":
      return "Float";
    case "BOOLEAN":
      return "Boolean";
    case "STRING":
      return "String";
    default:
      return base.length === 0 ? "Unknown" : base.charAt(0) + base.slice(1).toLowerCase();
  }
}

interface PropertyScan {
  readonly types: Record<string, string>;
  readonly presence: Record<string, number>;
}

function scanProperties(rows: readonly WireRow[]): PropertyScan {
  const typeSets = new Map<string, Set<string>>();
  const presence: Record<string, number> = {};
  for (const row of rows) {
    if (typeof row.k !== "string") continue;
    const set = typeSets.get(row.k) ?? new Set<string>();
    set.add(normalizeEngineType(row.t));
    typeSets.set(row.k, set);
    presence[row.k] = (presence[row.k] ?? 0) + asCount(row.c);
  }
  const types: Record<string, string> = {};
  for (const [name, set] of typeSets) types[name] = [...set].sort().join("|");
  return { types, presence };
}

function range(row: WireRow | undefined, min: string, max: string): ObservedRange {
  return { min: asNumber(row?.[min]), max: asNumber(row?.[max]) };
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

/**
 * Runs the bounded validation queries and assembles the observed inventory.
 *
 * Engine errors in the measurement queries (for example `min()` over mixed
 * value types) are recorded as `failedChecks`; engine errors in the schema
 * queries, traps, and a disposed adapter propagate as `GraphQueryError`.
 */
export async function collectObservedInventory(executor: EnvelopeCypherExecutor): Promise<ObservedGraphInventory> {
  const rowsOf = async (query: string, params?: Record<string, unknown>): Promise<readonly WireRow[]> =>
    (await executor.executeEnvelope<WireRow>(query, params)).rows;

  // Schema: node label sets and relationship types.
  const labelSetRows = await rowsOf(LABEL_SETS_QUERY, LIMIT_PARAMS);
  const labelSets: Record<string, number> = {};
  const labelNames = new Set<string>();
  const labelCounts = new Map<string, number>();
  for (const row of labelSetRows) {
    const names = Array.isArray(row.labelSet) ? row.labelSet.filter((v): v is string => typeof v === "string") : [];
    const key = [...names].sort().join(":");
    const count = asCount(row.c);
    labelSets[key] = (labelSets[key] ?? 0) + count;
    for (const name of names) {
      labelNames.add(name);
      labelCounts.set(name, (labelCounts.get(name) ?? 0) + count);
    }
  }

  const relationshipTypeRows = await rowsOf(RELATIONSHIP_TYPES_QUERY, LIMIT_PARAMS);
  const relationshipCounts = new Map<string, number>();
  for (const row of relationshipTypeRows) {
    if (typeof row.relType === "string") {
      relationshipCounts.set(row.relType, (relationshipCounts.get(row.relType) ?? 0) + asCount(row.c));
    }
  }

  // Schema: property names, types and presence per entity group.
  const scans = {} as Record<PropertyGroup, PropertyScan>;
  for (const group of PROPERTY_GROUPS) {
    scans[group] = scanProperties(await rowsOf(PROPERTY_QUERIES[group], LIMIT_PARAMS));
  }

  // Measurements.
  const failedChecks: string[] = [];
  const measure = async (name: MeasurementName): Promise<readonly WireRow[]> => {
    const query = MEASUREMENT_QUERIES[name];
    try {
      return await rowsOf(query, query.includes("$limit") ? LIMIT_PARAMS : undefined);
    } catch (error) {
      if (isGraphQueryError(error) && error.code === "GRAPH_QUERY_FAILED") {
        failedChecks.push(name);
        return [];
      }
      throw error;
    }
  };

  const intersectionStats = (await measure("intersectionStats"))[0];
  const gaugeStats = (await measure("gaugeStats"))[0];
  const roadLengths = (await measure("roadLengths"))[0];
  const statusRows = await measure("roadStatuses");
  const linked = (await measure("linkedIntersections"))[0];
  const invalidRoad = (await measure("invalidRoadEndpoints"))[0];
  const invalidFlood = (await measure("invalidFloodEndpoints"))[0];

  const roadStatusCounts: Record<string, number> = {};
  for (const row of statusRows) {
    if (typeof row.status === "string") {
      roadStatusCounts[row.status] = (roadStatusCounts[row.status] ?? 0) + asCount(row.c);
    }
  }

  const measurements: ObservedMeasurements = {
    coordinateBounds: {
      minLat: asNumber(intersectionStats?.minLat),
      maxLat: asNumber(intersectionStats?.maxLat),
      minLon: asNumber(intersectionStats?.minLon),
      maxLon: asNumber(intersectionStats?.maxLon),
    },
    componentCount: asNumber(intersectionStats?.componentCount),
    componentIdRange: range(intersectionStats, "minComponentId", "maxComponentId"),
    intersectionIdRange: range(intersectionStats, "minId", "maxId"),
    hwmIdRange: range(gaugeStats, "minHwm", "maxHwm"),
    gaugeAffectedCountRange: range(gaugeStats, "minAffected", "maxAffected"),
    roadLengthRangeM: range(roadLengths, "minLength", "maxLength"),
    floodedIntersections: asNumber(intersectionStats?.flooded),
    lccIntersections: asNumber(intersectionStats?.lcc),
    intersectionsLinkedByFloods: asNumber(linked?.c),
    roadStatusCounts,
    invalidRoadEndpoints: asNumber(invalidRoad?.c),
    invalidFloodEndpoints: asNumber(invalidFlood?.c),
  };

  return {
    labels: sortedUnique(labelNames),
    relationshipTypes: sortedUnique(relationshipCounts.keys()),
    counts: {
      intersections: labelCounts.get("Intersection") ?? 0,
      gauges: labelCounts.get("FloodGauge") ?? 0,
      roads: relationshipCounts.get("ROAD") ?? 0,
      floods: relationshipCounts.get("FLOODS") ?? 0,
    },
    intersectionProperties: scans.intersectionProperties.types,
    gaugeProperties: scans.gaugeProperties.types,
    roadProperties: scans.roadProperties.types,
    floodProperties: scans.floodProperties.types,
    propertyPresence: {
      intersectionProperties: scans.intersectionProperties.presence,
      gaugeProperties: scans.gaugeProperties.presence,
      roadProperties: scans.roadProperties.presence,
      floodProperties: scans.floodProperties.presence,
    },
    labelSets,
    measurements,
    failedChecks,
  };
}

/** The subset of an observed inventory that maps onto `GraphInventory`. */
function toActualInventory(inventory: ObservedGraphInventory): Partial<GraphInventory> {
  const actual: { -readonly [K in keyof GraphInventory]?: GraphInventory[K] } = { ...inventory.counts };
  const measured = inventory.measurements;
  if (measured !== undefined) {
    const { minLat, maxLat, minLon, maxLon } = measured.coordinateBounds;
    if (minLat !== null && maxLat !== null && minLon !== null && maxLon !== null) {
      actual.coordinateBounds = { minLat, maxLat, minLon, maxLon };
    }
    if (measured.componentCount !== null) actual.componentCount = measured.componentCount;
  }
  return actual;
}

export interface ContractValidatorOptions {
  /** Contract to validate against. Defaults to the audited `GRAPH_CONTRACT`. */
  readonly contract?: GraphContract;
}

/**
 * Creates the validator used by `createRelateDbAdapter({ contractValidator })`.
 * Issues only read-only, parameterized, aggregating queries and compares the
 * result (plus the asset manifest) with the contract. A non-empty
 * `mismatches` list means `ok` is false; the loader must then keep routing and
 * simulation disabled and must not report a ready session.
 */
export function createContractValidator(options: ContractValidatorOptions = {}): GraphContractValidator {
  const contract = options.contract ?? GRAPH_CONTRACT;
  return {
    async validate(executor, { manifest }): Promise<ContractValidationResult> {
      const inventory = await collectObservedInventory(executor);
      const mismatches = [
        ...compareManifestToContract(manifest, contract),
        ...compareInventoryToContract(inventory, contract),
      ];
      return {
        ok: mismatches.length === 0,
        expected: contract,
        actual: toActualInventory(inventory),
        mismatches,
      };
    },
  };
}

/** Validator for the audited production contract. */
export const graphContractValidator: GraphContractValidator = createContractValidator();
