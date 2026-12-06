/**
 * Build-time export of the audited graph (`graph-compact.rl`) into the
 * same-origin browser asset consumed by the Graph_Data_Loader.
 *
 * Emits:
 *   public/graph-compact.records.json   typed Intersection / FloodGauge / ROAD / FLOODS records
 *   public/graph-compact.manifest.json  provenance, audited counts, bounds, record counts
 *
 * The source file is only ever opened with `relate --read-only`, and its
 * SHA-256 is re-checked after the export to prove it was not modified.
 * Every query is a fixed, audited statement; the one query that carries a
 * value (the allowed ROAD statuses) binds it with `--param`. Any deviation
 * from the audited contract fails the export instead of adapting to it.
 *
 * Run: `npx tsx scripts/exportVerifiedGraph.ts`
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { GraphAssetRecords, GraphManifest } from "../src/data/graphAssetTypes.ts";
import {
  AUDITED_RELATE_VERSION,
  AUDITED_RELATE_WASM_PACKAGE_VERSION,
  GRAPH_ASSET_SCHEMA_VERSION,
  GRAPH_CONTRACT,
} from "../src/data/graphContract.ts";
import type {
  CoordinateBounds,
  FloodGaugeRecord,
  FloodLinkRecord,
  IntersectionRecord,
  RoadRecord,
  RoadStatus,
} from "../src/data/graphTypes.ts";

// ---------------------------------------------------------------------------
// Asset shapes: the records file is a `GraphAssetRecords`; the manifest is a
// `GraphManifest` plus extra provenance fields (record file hash, status counts).
// ---------------------------------------------------------------------------

export type ExportedGraphRecords = GraphAssetRecords;

export interface ExportedGraphManifest extends GraphManifest {
  readonly contractVersion: string;
  readonly source: { readonly file: string; readonly sha256: string; readonly bytes: number };
  readonly componentSummary: {
    readonly verifiedComponentCount: number;
    readonly componentIdRange: { readonly min: number; readonly max: number };
  };
  readonly roadStatusCounts: Readonly<Record<RoadStatus, number>>;
  readonly records: { readonly file: string; readonly sha256: string; readonly bytes: number };
}

export interface ExportOptions {
  readonly rootDir: string;
  readonly sourceFile: string;
  readonly outDir: string;
  readonly relateBin: string;
}

export class GraphExportError extends Error {
  readonly check: string;
  constructor(check: string, message: string) {
    super(`[${check}] ${message}`);
    this.name = "GraphExportError";
    this.check = check;
  }
}

// ---------------------------------------------------------------------------
// Relate CLI access (read-only, argv array, no shell)
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

const MAX_BUFFER_BYTES = 512 * 1024 * 1024;
const QUERY_TIMEOUT = "120s";

function runRelate(opts: ExportOptions, args: readonly string[], check: string) {
  const result = spawnSync(opts.relateBin, [...args], {
    encoding: "utf8",
    maxBuffer: MAX_BUFFER_BYTES,
    windowsHide: true,
    shell: false,
  });
  if (result.error) {
    throw new GraphExportError(check, `could not run relate: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim().slice(0, 500);
    throw new GraphExportError(check, `relate exited with status ${String(result.status)}: ${detail}`);
  }
  return result.stdout;
}

function relateVersion(opts: ExportOptions): string {
  const out = runRelate(opts, ["--version", "--json"], "relate-version");
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new GraphExportError("relate-version", "`relate --version --json` did not print JSON");
  }
  const version = isRecord(parsed) ? parsed["version"] : undefined;
  if (typeof version !== "string") {
    throw new GraphExportError("relate-version", "version field missing from `relate --version --json`");
  }
  if (version !== AUDITED_RELATE_VERSION) {
    throw new GraphExportError(
      "relate-version",
      `expected Relate ${AUDITED_RELATE_VERSION}, found ${version}`,
    );
  }
  return version;
}

function query(
  opts: ExportOptions,
  check: string,
  statement: string,
  params: Readonly<Record<string, unknown>> = {},
): Row[] {
  const args = [
    "query",
    statement,
    "--database",
    opts.sourceFile,
    "--read-only",
    "--mode",
    "jsonl",
    "--max-rows",
    "0",
    "--timeout",
    QUERY_TIMEOUT,
  ];
  for (const [name, value] of Object.entries(params)) {
    args.push("--param", `${name}=${JSON.stringify(value)}`);
  }
  const stdout = runRelate(opts, args, check);
  const rows: Row[] = [];
  for (const line of stdout.split("\n")) {
    const text = line.trim();
    if (text === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new GraphExportError(check, `non-JSON output line: ${text.slice(0, 120)}`);
    }
    if (!isRecord(parsed)) {
      throw new GraphExportError(check, "result row is not an object");
    }
    if ("error" in parsed) {
      throw new GraphExportError(check, `relate reported an error: ${JSON.stringify(parsed["error"]).slice(0, 300)}`);
    }
    if ("rowCap" in parsed) {
      throw new GraphExportError(check, "result was truncated by a row cap");
    }
    rows.push(parsed);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Small validation helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(check: string, message: string): never {
  throw new GraphExportError(check, message);
}

function expectKeys(row: Row, keys: readonly string[], check: string, index: number): void {
  const actual = Object.keys(row).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) {
    fail(check, `row ${index} has columns [${actual.join(", ")}], expected [${expected.join(", ")}]`);
  }
}

function safeInt(value: unknown, field: string, check: string, index: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    fail(check, `row ${index} field ${field} is not a safe integer`);
  }
  return value;
}

function finiteNumber(value: unknown, field: string, check: string, index: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(check, `row ${index} field ${field} is not a finite number`);
  }
  return value;
}

function bool(value: unknown, field: string, check: string, index: number): boolean {
  if (typeof value !== "boolean") {
    fail(check, `row ${index} field ${field} is not a boolean`);
  }
  return value;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

function asStringArray(value: unknown, check: string, what: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    fail(check, `${what} is not a list of strings`);
  }
  return value as string[];
}

const CYPHER_TYPE_NAMES = {
  Integer: "INTEGER NOT NULL",
  Float: "FLOAT NOT NULL",
  Boolean: "BOOLEAN NOT NULL",
  String: "STRING NOT NULL",
} as const;

// ---------------------------------------------------------------------------
// Audit queries: labels, relationship types, property names and scalar types
// ---------------------------------------------------------------------------

function auditLabelsAndRelationships(opts: ExportOptions): void {
  const check = "audit-labels";
  const labelRows = query(opts, check, "MATCH (n) RETURN labels(n) AS labels, count(*) AS c");
  const labelCounts = new Map<string, number>();
  for (const [i, row] of labelRows.entries()) {
    expectKeys(row, ["labels", "c"], check, i);
    const labels = asStringArray(row["labels"], check, "labels");
    if (labels.length !== 1) fail(check, `a node carries labels [${labels.join(", ")}]; expected exactly one`);
    labelCounts.set(labels[0] as string, safeInt(row["c"], "c", check, i));
  }
  if (!sameStringSet([...labelCounts.keys()], GRAPH_CONTRACT.labels)) {
    fail(check, `labels [${[...labelCounts.keys()].join(", ")}] differ from audited [${GRAPH_CONTRACT.labels.join(", ")}]`);
  }
  if (labelCounts.get("Intersection") !== GRAPH_CONTRACT.counts.intersections) {
    fail(check, `Intersection count ${String(labelCounts.get("Intersection"))} != ${GRAPH_CONTRACT.counts.intersections}`);
  }
  if (labelCounts.get("FloodGauge") !== GRAPH_CONTRACT.counts.gauges) {
    fail(check, `FloodGauge count ${String(labelCounts.get("FloodGauge"))} != ${GRAPH_CONTRACT.counts.gauges}`);
  }

  const relCheck = "audit-relationship-types";
  const relRows = query(
    opts,
    relCheck,
    "MATCH (a)-[r]->(b) RETURN type(r) AS type, labels(a) AS fromLabels, labels(b) AS toLabels, keys(r) AS keys, count(*) AS c",
  );
  const seen = new Map<string, number>();
  for (const [i, row] of relRows.entries()) {
    expectKeys(row, ["type", "fromLabels", "toLabels", "keys", "c"], relCheck, i);
    const type = row["type"];
    if (type !== "ROAD" && type !== "FLOODS") fail(relCheck, `unexpected relationship type ${JSON.stringify(type)}`);
    const from = asStringArray(row["fromLabels"], relCheck, "fromLabels");
    const to = asStringArray(row["toLabels"], relCheck, "toLabels");
    const keys = asStringArray(row["keys"], relCheck, "keys");
    const expectedFrom = type === "ROAD" ? "Intersection" : "FloodGauge";
    if (!sameStringSet(from, [expectedFrom]) || !sameStringSet(to, ["Intersection"])) {
      fail(relCheck, `${type} endpoints are [${from.join(",")}]->[${to.join(",")}], expected ${expectedFrom}->Intersection`);
    }
    const expectedKeys = Object.keys(type === "ROAD" ? GRAPH_CONTRACT.roadProperties : GRAPH_CONTRACT.floodProperties);
    if (!sameStringSet(keys, expectedKeys)) {
      fail(relCheck, `${type} properties [${keys.join(", ")}] differ from audited [${expectedKeys.join(", ")}]`);
    }
    seen.set(type, (seen.get(type) ?? 0) + safeInt(row["c"], "c", relCheck, i));
  }
  if (seen.get("ROAD") !== GRAPH_CONTRACT.counts.roads) {
    fail(relCheck, `ROAD count ${String(seen.get("ROAD"))} != ${GRAPH_CONTRACT.counts.roads}`);
  }
  if (seen.get("FLOODS") !== GRAPH_CONTRACT.counts.floods) {
    fail(relCheck, `FLOODS count ${String(seen.get("FLOODS"))} != ${GRAPH_CONTRACT.counts.floods}`);
  }
}

/** Builds a fixed property-type audit statement from the audited contract. */
function propertyAuditStatement(
  alias: string,
  pattern: string,
  props: Readonly<Record<string, keyof typeof CYPHER_TYPE_NAMES>>,
): string {
  const columns = Object.keys(props).map((name) => `valueType(${alias}.${name}) AS ${name}`);
  return `MATCH ${pattern} RETURN keys(${alias}) AS keys, ${columns.join(", ")}, count(*) AS c`;
}

function auditPropertyTypes(
  opts: ExportOptions,
  check: string,
  alias: string,
  pattern: string,
  props: Readonly<Record<string, keyof typeof CYPHER_TYPE_NAMES>>,
  expectedCount: number,
): void {
  const rows = query(opts, check, propertyAuditStatement(alias, pattern, props));
  if (rows.length !== 1) {
    fail(check, `property names/types are not uniform: ${rows.length} distinct shapes found`);
  }
  const row = rows[0] as Row;
  const names = Object.keys(props);
  expectKeys(row, ["keys", ...names, "c"], check, 0);
  const keys = asStringArray(row["keys"], check, "keys");
  if (!sameStringSet(keys, names)) {
    fail(check, `property names [${keys.join(", ")}] differ from audited [${names.join(", ")}]`);
  }
  for (const name of names) {
    const expected = CYPHER_TYPE_NAMES[props[name] as keyof typeof CYPHER_TYPE_NAMES];
    if (row[name] !== expected) {
      fail(check, `property ${name} has type ${JSON.stringify(row[name])}, expected ${expected}`);
    }
  }
  if (row["c"] !== expectedCount) {
    fail(check, `entity count ${JSON.stringify(row["c"])} != ${expectedCount}`);
  }
}

function auditStatuses(opts: ExportOptions): void {
  const check = "audit-road-statuses";
  const rows = query(
    opts,
    check,
    "MATCH ()-[r:ROAD]->() WHERE NOT r.status IN $allowed RETURN count(*) AS unexpected",
    { allowed: GRAPH_CONTRACT.roadStatuses },
  );
  const unexpected = rows[0]?.["unexpected"];
  if (rows.length !== 1 || unexpected !== 0) {
    fail(check, `${JSON.stringify(unexpected)} ROAD relationships have a status outside [${GRAPH_CONTRACT.roadStatuses.join(", ")}]`);
  }
}

// ---------------------------------------------------------------------------
// Record export and validation
// ---------------------------------------------------------------------------

function exportIntersections(opts: ExportOptions): IntersectionRecord[] {
  const check = "export-intersections";
  const rows = query(
    opts,
    check,
    "MATCH (n:Intersection) RETURN n.id AS id, n.lat AS lat, n.lon AS lon, n.component_id AS component_id, n.is_flooded AS is_flooded, n.is_lcc AS is_lcc, n.hwm_count AS hwm_count ORDER BY id",
  );
  const out: IntersectionRecord[] = [];
  let previousId = Number.NEGATIVE_INFINITY;
  for (const [i, row] of rows.entries()) {
    expectKeys(row, ["id", "lat", "lon", "component_id", "is_flooded", "is_lcc", "hwm_count"], check, i);
    const id = safeInt(row["id"], "id", check, i);
    if (id <= previousId) fail(check, `row ${i} duplicate or unordered Intersection id`);
    previousId = id;
    const lat = finiteNumber(row["lat"], "lat", check, i);
    const lon = finiteNumber(row["lon"], "lon", check, i);
    const hwmCount = safeInt(row["hwm_count"], "hwm_count", check, i);
    if (hwmCount < 0) fail(check, `row ${i} hwm_count is negative`);
    out.push({
      kind: "Intersection",
      id,
      lat,
      lon,
      component_id: safeInt(row["component_id"], "component_id", check, i),
      is_flooded: bool(row["is_flooded"], "is_flooded", check, i),
      is_lcc: bool(row["is_lcc"], "is_lcc", check, i),
      hwm_count: hwmCount,
    });
  }
  return out;
}

function exportGauges(opts: ExportOptions): FloodGaugeRecord[] {
  const check = "export-gauges";
  const rows = query(
    opts,
    check,
    "MATCH (g:FloodGauge) RETURN g.hwm_id AS hwm_id, g.affected_count AS affected_count ORDER BY hwm_id",
  );
  const out: FloodGaugeRecord[] = [];
  let previous = Number.NEGATIVE_INFINITY;
  for (const [i, row] of rows.entries()) {
    expectKeys(row, ["hwm_id", "affected_count"], check, i);
    const hwmId = safeInt(row["hwm_id"], "hwm_id", check, i);
    if (hwmId <= previous) fail(check, `row ${i} duplicate or unordered FloodGauge hwm_id`);
    previous = hwmId;
    const affected = safeInt(row["affected_count"], "affected_count", check, i);
    if (affected < 0) fail(check, `row ${i} affected_count is negative`);
    out.push({ kind: "FloodGauge", hwm_id: hwmId, affected_count: affected });
  }
  return out;
}

function exportRoads(opts: ExportOptions): RoadRecord[] {
  const check = "export-roads";
  const rows = query(
    opts,
    check,
    "MATCH (a:Intersection)-[r:ROAD]->(b:Intersection) RETURN a.id AS fromId, b.id AS toId, r.length_m AS length_m, r.status AS status ORDER BY fromId, toId, length_m, status",
  );
  const allowed = GRAPH_CONTRACT.roadStatuses as readonly string[];
  const out: RoadRecord[] = [];
  for (const [i, row] of rows.entries()) {
    expectKeys(row, ["fromId", "toId", "length_m", "status"], check, i);
    const length = finiteNumber(row["length_m"], "length_m", check, i);
    if (length < 0) fail(check, `row ${i} length_m is negative`);
    const status = row["status"];
    if (typeof status !== "string" || !allowed.includes(status)) {
      fail(check, `row ${i} has unexpected status ${JSON.stringify(status)}`);
    }
    out.push({
      kind: "ROAD",
      ordinal: i,
      fromId: safeInt(row["fromId"], "fromId", check, i),
      toId: safeInt(row["toId"], "toId", check, i),
      length_m: length,
      status: status as RoadStatus,
    });
  }
  return out;
}

function exportFloods(opts: ExportOptions): FloodLinkRecord[] {
  const check = "export-floods";
  const rows = query(
    opts,
    check,
    "MATCH (g:FloodGauge)-[r:FLOODS]->(n:Intersection) RETURN g.hwm_id AS hwm_id, n.id AS intersectionId ORDER BY hwm_id, intersectionId",
  );
  const out: FloodLinkRecord[] = [];
  for (const [i, row] of rows.entries()) {
    expectKeys(row, ["hwm_id", "intersectionId"], check, i);
    out.push({
      kind: "FLOODS",
      hwm_id: safeInt(row["hwm_id"], "hwm_id", check, i),
      intersectionId: safeInt(row["intersectionId"], "intersectionId", check, i),
    });
  }
  return out;
}

interface ValidatedSummary {
  readonly coordinateBounds: CoordinateBounds;
  readonly roadStatusCounts: Record<RoadStatus, number>;
}

function expectEqual(check: string, what: string, actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    fail(check, `${what} is ${JSON.stringify(actual)}, audited value is ${JSON.stringify(expected)}`);
  }
}

function expectClose(check: string, what: string, actual: number, expected: number): void {
  if (Math.abs(actual - expected) > 1e-9) {
    fail(check, `${what} is ${actual}, audited value is ${expected}`);
  }
}

function validateGraph(
  intersections: readonly IntersectionRecord[],
  gauges: readonly FloodGaugeRecord[],
  roads: readonly RoadRecord[],
  floods: readonly FloodLinkRecord[],
): ValidatedSummary {
  const check = "validate-graph";
  const c = GRAPH_CONTRACT;

  expectEqual(check, "Intersection record count", intersections.length, c.counts.intersections);
  expectEqual(check, "FloodGauge record count", gauges.length, c.counts.gauges);
  expectEqual(check, "ROAD record count", roads.length, c.counts.roads);
  expectEqual(check, "FLOODS record count", floods.length, c.counts.floods);

  const intersectionIds = new Set<number>();
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let flooded = 0;
  let lcc = 0;
  let minId = Infinity;
  let maxId = -Infinity;
  let minComponent = Infinity;
  let maxComponent = -Infinity;
  const components = new Set<number>();
  for (const n of intersections) {
    intersectionIds.add(n.id);
    minLat = Math.min(minLat, n.lat);
    maxLat = Math.max(maxLat, n.lat);
    minLon = Math.min(minLon, n.lon);
    maxLon = Math.max(maxLon, n.lon);
    if (n.is_flooded) flooded += 1;
    if (n.is_lcc) lcc += 1;
    minId = Math.min(minId, n.id);
    maxId = Math.max(maxId, n.id);
    minComponent = Math.min(minComponent, n.component_id);
    maxComponent = Math.max(maxComponent, n.component_id);
    components.add(n.component_id);
  }
  expectEqual(check, "distinct Intersection ids", intersectionIds.size, c.counts.intersections);
  expectClose(check, "min latitude", minLat, c.coordinateBounds.minLat);
  expectClose(check, "max latitude", maxLat, c.coordinateBounds.maxLat);
  expectClose(check, "min longitude", minLon, c.coordinateBounds.minLon);
  expectClose(check, "max longitude", maxLon, c.coordinateBounds.maxLon);
  expectEqual(check, "flooded Intersection count", flooded, c.audited.floodedIntersections);
  expectEqual(check, "is_lcc Intersection count", lcc, c.audited.lccIntersections);
  expectEqual(check, "min Intersection id", minId, c.audited.intersectionIdRange.min);
  expectEqual(check, "max Intersection id", maxId, c.audited.intersectionIdRange.max);
  expectEqual(check, "distinct component_id count", components.size, c.componentSummary.verifiedComponentCount);
  expectEqual(check, "min component_id", minComponent, c.componentSummary.componentIdRange.min);
  expectEqual(check, "max component_id", maxComponent, c.componentSummary.componentIdRange.max);

  const hwmIds = new Set<number>();
  for (const g of gauges) {
    hwmIds.add(g.hwm_id);
    expectEqual(check, `FloodGauge ${g.hwm_id} affected_count`, g.affected_count, c.audited.gaugeAffectedCount);
  }
  expectEqual(check, "min hwm_id", gauges[0]?.hwm_id, c.audited.hwmIdRange.min);
  expectEqual(check, "max hwm_id", gauges[gauges.length - 1]?.hwm_id, c.audited.hwmIdRange.max);

  const statusCounts: Record<RoadStatus, number> = { dry: 0, frontier: 0, submerged: 0 };
  let minLength = Infinity;
  let maxLength = -Infinity;
  for (const r of roads) {
    if (!intersectionIds.has(r.fromId) || !intersectionIds.has(r.toId)) {
      fail(check, `ROAD ordinal ${r.ordinal} references an unknown Intersection (${r.fromId} -> ${r.toId})`);
    }
    statusCounts[r.status] += 1;
    minLength = Math.min(minLength, r.length_m);
    maxLength = Math.max(maxLength, r.length_m);
  }
  for (const status of c.roadStatuses) {
    expectEqual(check, `ROAD status ${status} count`, statusCounts[status], c.audited.roadStatusCounts[status]);
  }
  expectClose(check, "min ROAD length_m", minLength, c.audited.roadLengthRangeM.min);
  expectClose(check, "max ROAD length_m", maxLength, c.audited.roadLengthRangeM.max);

  // FLOODS: exactly one outgoing link per gauge, to an existing Intersection.
  const linkedGauges = new Set<number>();
  const linkedIntersections = new Set<number>();
  for (const f of floods) {
    if (!hwmIds.has(f.hwm_id)) fail(check, `FLOODS references unknown FloodGauge ${f.hwm_id}`);
    if (!intersectionIds.has(f.intersectionId)) {
      fail(check, `FLOODS from gauge ${f.hwm_id} references unknown Intersection ${f.intersectionId}`);
    }
    if (linkedGauges.has(f.hwm_id)) fail(check, `FloodGauge ${f.hwm_id} has more than one FLOODS link`);
    linkedGauges.add(f.hwm_id);
    linkedIntersections.add(f.intersectionId);
  }
  expectEqual(check, "FloodGauges with a FLOODS link", linkedGauges.size, c.counts.gauges);
  expectEqual(check, "Intersections linked by FLOODS", linkedIntersections.size, c.audited.intersectionsLinkedByFloods);

  return {
    coordinateBounds: { minLat, maxLat, minLon, maxLon },
    roadStatusCounts: statusCounts,
  };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function readWasmPackageVersion(rootDir: string): string {
  const pkgPath = path.join(rootDir, "node_modules", "@relate", "relate-wasm", "package.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (error) {
    fail("wasm-package-version", `cannot read ${pkgPath}: ${(error as Error).message}`);
  }
  const version = isRecord(parsed) ? parsed["version"] : undefined;
  if (version !== AUDITED_RELATE_WASM_PACKAGE_VERSION) {
    fail(
      "wasm-package-version",
      `@relate/relate-wasm is ${JSON.stringify(version)}, expected ${AUDITED_RELATE_WASM_PACKAGE_VERSION}`,
    );
  }
  return version;
}

export function exportVerifiedGraph(options: Partial<ExportOptions> = {}): ExportedGraphManifest {
  const rootDir = options.rootDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const opts: ExportOptions = {
    rootDir,
    sourceFile: options.sourceFile ?? path.join(rootDir, "graph-compact.rl"),
    outDir: options.outDir ?? path.join(rootDir, "public"),
    relateBin: options.relateBin ?? process.env["RELATE_BIN"] ?? "relate",
  };

  const version = relateVersion(opts);
  const wasmVersion = readWasmPackageVersion(rootDir);

  const sourceBytes = readFileSync(opts.sourceFile);
  const sourceHash = sha256(sourceBytes);

  const c = GRAPH_CONTRACT;
  auditLabelsAndRelationships(opts);
  auditPropertyTypes(opts, "audit-intersection-properties", "n", "(n:Intersection)", c.intersectionProperties, c.counts.intersections);
  auditPropertyTypes(opts, "audit-gauge-properties", "g", "(g:FloodGauge)", c.gaugeProperties, c.counts.gauges);
  auditPropertyTypes(opts, "audit-road-properties", "r", "()-[r:ROAD]->()", c.roadProperties, c.counts.roads);
  auditStatuses(opts);

  const intersections = exportIntersections(opts);
  const gauges = exportGauges(opts);
  const roads = exportRoads(opts);
  const floods = exportFloods(opts);
  const summary = validateGraph(intersections, gauges, roads, floods);

  // The source must be byte-identical after the read-only export.
  if (sha256(readFileSync(opts.sourceFile)) !== sourceHash) {
    fail("source-unmodified", `${path.basename(opts.sourceFile)} changed during the export`);
  }

  const records: ExportedGraphRecords = {
    intersections,
    gauges,
    roads,
    floods,
  };
  const recordsText = JSON.stringify(records);
  const recordsBytes = Buffer.from(recordsText, "utf8");

  const recordsFile = "graph-compact.records.json";
  const manifestFile = "graph-compact.manifest.json";
  const manifest: ExportedGraphManifest = {
    schemaVersion: GRAPH_ASSET_SCHEMA_VERSION,
    sourceSha256: sourceHash,
    relateVersion: version,
    packageVersion: wasmVersion,
    counts: { ...c.counts },
    recordCounts: {
      intersections: intersections.length,
      gauges: gauges.length,
      roads: roads.length,
      floods: floods.length,
    },
    coordinateBounds: summary.coordinateBounds,
    componentCount: c.componentSummary.verifiedComponentCount,
    contractVersion: c.version,
    source: { file: path.basename(opts.sourceFile), sha256: sourceHash, bytes: sourceBytes.length },
    componentSummary: {
      verifiedComponentCount: c.componentSummary.verifiedComponentCount,
      componentIdRange: { ...c.componentSummary.componentIdRange },
    },
    roadStatusCounts: summary.roadStatusCounts,
    records: { file: recordsFile, sha256: sha256(recordsBytes), bytes: recordsBytes.length },
  };

  // Write both files via temp names so a failure never leaves a half-written pair.
  mkdirSync(opts.outDir, { recursive: true });
  const recordsPath = path.join(opts.outDir, recordsFile);
  const manifestPath = path.join(opts.outDir, manifestFile);
  const tmpRecords = `${recordsPath}.tmp`;
  const tmpManifest = `${manifestPath}.tmp`;
  try {
    writeFileSync(tmpRecords, recordsBytes);
    writeFileSync(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    renameSync(tmpRecords, recordsPath);
    renameSync(tmpManifest, manifestPath);
  } finally {
    rmSync(tmpRecords, { force: true });
    rmSync(tmpManifest, { force: true });
  }
  return manifest;
}

function main(): void {
  try {
    const manifest = exportVerifiedGraph();
    const n = manifest.recordCounts;
    console.log(
      `exportVerifiedGraph: ok â€” ${n.intersections} Intersection, ${n.gauges} FloodGauge, ${n.roads} ROAD, ${n.floods} FLOODS (source sha256 ${manifest.source.sha256})`,
    );
  } catch (error) {
    if (error instanceof GraphExportError) {
      console.error(`exportVerifiedGraph: FAILED ${error.message}`);
    } else {
      console.error(`exportVerifiedGraph: FAILED ${(error as Error).stack ?? String(error)}`);
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}
