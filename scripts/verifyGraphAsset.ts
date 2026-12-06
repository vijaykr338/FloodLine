/**
 * Build-time verification of the generated browser graph asset.
 *
 * Validates `public/graph-compact.manifest.json` and
 * `public/graph-compact.records.json` against the complete audited contract
 * (`GRAPH_CONTRACT`). Nothing is generated or repaired here: a missing file or
 * any deviation from the audit fails the run with the failing check name and
 * bounded, safe diagnostics (counts, ids, ordinals; never record dumps).
 *
 * Run: `npm run verify:graph` (also the first step of `npm run build`).
 * Import `verifyGraphAsset` to get structured per-check results.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  AUDITED_RELATE_VERSION,
  AUDITED_RELATE_WASM_PACKAGE_VERSION,
  GRAPH_ASSET_SCHEMA_VERSION,
  GRAPH_CONTRACT,
  type GraphScalarType,
} from "../src/data/graphContract.ts";
import type { FloodGaugeRecord, FloodLinkRecord, IntersectionRecord, RoadRecord } from "../src/data/graphTypes.ts";

export const MANIFEST_FILE_NAME = "graph-compact.manifest.json";
export const RECORDS_FILE_NAME = "graph-compact.records.json";
export const EXPORT_COMMAND = "npm run export:graph";

/** Maximum number of individual offenders reported per check. */
const MAX_SAMPLES = 5;
const NUMERIC_TOLERANCE = 1e-9;

export interface VerifyGraphAssetOptions {
  /** Project root; defaults to the parent of `scripts/`. */
  readonly rootDir?: string;
  /** Directory holding both asset files; defaults to `<rootDir>/public`. */
  readonly publicDir?: string;
}

export interface GraphAssetCheckResult {
  /** Stable check name, e.g. `road-endpoints`. */
  readonly name: string;
  readonly ok: boolean;
  /** Safe diagnostic text; present only when `ok` is false. */
  readonly detail?: string;
  /** Total number of problems found (detail lists at most a few). */
  readonly problemCount: number;
}

export interface GraphAssetVerification {
  readonly ok: boolean;
  readonly checks: readonly GraphAssetCheckResult[];
  readonly failed: readonly GraphAssetCheckResult[];
  readonly manifestPath: string;
  readonly recordsPath: string;
}

// ---------------------------------------------------------------------------
// Check runner
// ---------------------------------------------------------------------------

class Problems {
  count = 0;
  readonly samples: string[] = [];

  add(message: string): void {
    this.count += 1;
    if (this.samples.length < MAX_SAMPLES) this.samples.push(message);
  }

  detail(): string {
    const more = this.count - this.samples.length;
    return `${this.samples.join("; ")}${more > 0 ? `; ... and ${more} more` : ""}`;
  }
}

class Runner {
  readonly results: GraphAssetCheckResult[] = [];

  run(name: string, fn: (p: Problems) => void): boolean {
    const problems = new Problems();
    try {
      fn(problems);
    } catch (error) {
      problems.add(`check could not complete: ${(error as Error).message.slice(0, 200)}`);
    }
    const ok = problems.count === 0;
    this.results.push(
      ok ? { name, ok, problemCount: 0 } : { name, ok, detail: problems.detail(), problemCount: problems.count },
    );
    return ok;
  }

  get failed(): boolean {
    return this.results.some((r) => !r.ok);
  }
}

// ---------------------------------------------------------------------------
// Value helpers (inputs are untrusted JSON)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Short, safe rendering of an arbitrary value for diagnostics. */
function show(value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value.length > 24 ? `${value.slice(0, 24)}...` : value);
  return Array.isArray(value) ? "array" : typeof value;
}

function close(a: number, b: number): boolean {
  return Math.abs(a - b) <= NUMERIC_TOLERANCE;
}

function isSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function typeProblem(value: unknown, type: GraphScalarType): string | null {
  switch (type) {
    case "Integer":
      return isSafeInt(value) ? null : "is not a safe integer";
    case "Float":
      return isFiniteNum(value) ? null : "is not a finite number";
    case "Boolean":
      return typeof value === "boolean" ? null : "is not a boolean";
    case "String":
      return typeof value === "string" ? null : "is not a string";
  }
}

function sameKeySet(actual: readonly string[], expected: readonly string[]): boolean {
  const a = [...actual].sort();
  const e = [...expected].sort();
  return a.length === e.length && a.every((k, i) => k === e[i]);
}

function expectExact(p: Problems, what: string, actual: unknown, expected: unknown): void {
  if (actual !== expected) p.add(`${what} is ${show(actual)}, expected ${show(expected)}`);
}

function expectNear(p: Problems, what: string, actual: unknown, expected: number): void {
  if (!isFiniteNum(actual) || !close(actual, expected)) p.add(`${what} is ${show(actual)}, expected ${expected}`);
}

/** Compare a flat object of numbers to the audited values; exact key set required. */
function expectNumberMap(
  p: Problems,
  what: string,
  actual: unknown,
  expected: Readonly<Record<string, number>>,
  tolerant: boolean,
): void {
  if (!isObj(actual)) {
    p.add(`${what} is ${show(actual)}, expected an object`);
    return;
  }
  const keys = Object.keys(expected);
  if (!sameKeySet(Object.keys(actual), keys)) {
    p.add(`${what} has keys [${Object.keys(actual).slice(0, 10).join(", ")}], expected [${keys.join(", ")}]`);
    return;
  }
  for (const key of keys) {
    const value = actual[key];
    const want = expected[key] as number;
    const ok = tolerant ? isFiniteNum(value) && close(value, want) : value === want;
    if (!ok) p.add(`${what}.${key} is ${show(value)}, expected ${want}`);
  }
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------
// Contract-derived expectations
// ---------------------------------------------------------------------------

const C = GRAPH_CONTRACT;
const INTERSECTION_KEYS = ["kind", ...Object.keys(C.intersectionProperties)];
const GAUGE_KEYS = ["kind", ...Object.keys(C.gaugeProperties)];
const ROAD_KEYS = ["kind", "ordinal", "fromId", "toId", ...Object.keys(C.roadProperties)];
const FLOOD_KEYS = ["kind", "hwm_id", "intersectionId", ...Object.keys(C.floodProperties)];
const RECORD_STREAMS = ["intersections", "gauges", "roads", "floods"] as const;
const ALLOWED_STATUSES: readonly string[] = C.roadStatuses;

/** Validate one record's exact key set and contract-driven field types. */
function recordProblem(
  record: unknown,
  kind: string,
  keys: readonly string[],
  types: Readonly<Record<string, GraphScalarType>>,
): string | null {
  if (!isObj(record)) return `is ${show(record)}, expected an object`;
  const actualKeys = Object.keys(record);
  if (!sameKeySet(actualKeys, keys)) {
    const extra = actualKeys.filter((k) => !keys.includes(k));
    const missing = keys.filter((k) => !actualKeys.includes(k));
    return `has wrong property set (extra [${extra.slice(0, 5).join(", ")}], missing [${missing.join(", ")}])`;
  }
  if (record["kind"] !== kind) return `has kind ${show(record["kind"])}, expected ${show(kind)}`;
  for (const [name, type] of Object.entries(types)) {
    const problem = typeProblem(record[name], type);
    if (problem !== null) return `field ${name} ${problem}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export function verifyGraphAsset(options: VerifyGraphAssetOptions = {}): GraphAssetVerification {
  const rootDir = options.rootDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const publicDir = options.publicDir ?? path.join(rootDir, "public");
  const manifestPath = path.join(publicDir, MANIFEST_FILE_NAME);
  const recordsPath = path.join(publicDir, RECORDS_FILE_NAME);

  const runner = new Runner();
  const finish = (): GraphAssetVerification => {
    const failed = runner.results.filter((r) => !r.ok);
    return { ok: failed.length === 0, checks: runner.results, failed, manifestPath, recordsPath };
  };

  // --- files present and parseable -----------------------------------------
  let manifestBytes: Buffer | undefined;
  let recordsBytes: Buffer | undefined;
  runner.run("assets-present", (p) => {
    for (const file of [manifestPath, recordsPath]) {
      if (!existsSync(file)) {
        p.add(`missing ${path.basename(file)} in ${publicDir}; run \`${EXPORT_COMMAND}\` to generate it`);
      }
    }
    if (p.count > 0) return;
    manifestBytes = readFileSync(manifestPath);
    recordsBytes = readFileSync(recordsPath);
  });
  if (manifestBytes === undefined || recordsBytes === undefined) return finish();

  let manifest: Obj | undefined;
  runner.run("manifest-json", (p) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse((manifestBytes as Buffer).toString("utf8"));
    } catch (error) {
      p.add(`manifest is not valid JSON (${(error as Error).message.slice(0, 120)})`);
      return;
    }
    if (!isObj(parsed)) p.add("manifest is not a JSON object");
    else manifest = parsed;
  });
  let records: Obj | undefined;
  runner.run("records-json", (p) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse((recordsBytes as Buffer).toString("utf8"));
    } catch (error) {
      p.add(`records file is not valid JSON (${(error as Error).message.slice(0, 120)})`);
      return;
    }
    if (!isObj(parsed)) p.add("records file is not a JSON object");
    else records = parsed;
  });
  if (manifest === undefined || records === undefined) return finish();
  const m: Obj = manifest;
  const r: Obj = records;

  // --- manifest ------------------------------------------------------------
  // Extra manifest fields beyond `GraphManifest` are allowed, but the
  // provenance fields the export always writes are required.
  const manifestShapeOk = runner.run("manifest-shape", (p) => {
    const strings = ["sourceSha256", "relateVersion", "packageVersion", "contractVersion"];
    const numbers = ["schemaVersion", "componentCount"];
    const objects = ["counts", "recordCounts", "coordinateBounds", "source", "componentSummary", "roadStatusCounts", "records"];
    for (const k of strings) if (typeof m[k] !== "string") p.add(`manifest.${k} is ${show(m[k])}, expected a string`);
    for (const k of numbers) if (!isSafeInt(m[k])) p.add(`manifest.${k} is ${show(m[k])}, expected a safe integer`);
    for (const k of objects) if (!isObj(m[k])) p.add(`manifest.${k} is ${show(m[k])}, expected an object`);
  });

  runner.run("manifest-versions", (p) => {
    expectExact(p, "manifest.relateVersion", m["relateVersion"], AUDITED_RELATE_VERSION);
    expectExact(p, "manifest.packageVersion", m["packageVersion"], AUDITED_RELATE_WASM_PACKAGE_VERSION);
    expectExact(p, "manifest.schemaVersion", m["schemaVersion"], GRAPH_ASSET_SCHEMA_VERSION);
    expectExact(p, "manifest.contractVersion", m["contractVersion"], C.version);
  });

  if (manifestShapeOk) {
    runner.run("manifest-counts", (p) => {
      expectNumberMap(p, "manifest.counts", m["counts"], C.counts, false);
      expectNumberMap(p, "manifest.recordCounts", m["recordCounts"], C.counts, false);
    });
    runner.run("manifest-coordinate-bounds", (p) => {
      expectNumberMap(p, "manifest.coordinateBounds", m["coordinateBounds"], C.coordinateBounds, true);
    });
    runner.run("manifest-component-summary", (p) => {
      expectExact(p, "manifest.componentCount", m["componentCount"], C.componentSummary.verifiedComponentCount);
      const summary = m["componentSummary"] as Obj;
      if (!sameKeySet(Object.keys(summary), ["verifiedComponentCount", "componentIdRange"])) {
        p.add("manifest.componentSummary has an unexpected property set");
        return;
      }
      expectExact(
        p,
        "manifest.componentSummary.verifiedComponentCount",
        summary["verifiedComponentCount"],
        C.componentSummary.verifiedComponentCount,
      );
      expectNumberMap(
        p,
        "manifest.componentSummary.componentIdRange",
        summary["componentIdRange"],
        C.componentSummary.componentIdRange,
        false,
      );
    });
    runner.run("manifest-road-status-counts", (p) => {
      expectNumberMap(p, "manifest.roadStatusCounts", m["roadStatusCounts"], C.audited.roadStatusCounts, false);
    });
    runner.run("manifest-source", (p) => {
      const source = m["source"] as Obj;
      if (!sameKeySet(Object.keys(source), ["file", "sha256", "bytes"])) {
        p.add("manifest.source has an unexpected property set");
        return;
      }
      if (typeof m["sourceSha256"] !== "string" || !SHA256_HEX.test(m["sourceSha256"])) {
        p.add("manifest.sourceSha256 is not a lowercase 64-character hex digest");
      }
      expectExact(p, "manifest.source.sha256", source["sha256"], m["sourceSha256"]);
      expectExact(p, "manifest.source.file", source["file"], "graph-compact.rl");
      if (!isSafeInt(source["bytes"]) || source["bytes"] <= 0) {
        p.add(`manifest.source.bytes is ${show(source["bytes"])}, expected a positive integer`);
      }
    });
    runner.run("records-integrity", (p) => {
      const info = m["records"] as Obj;
      if (!sameKeySet(Object.keys(info), ["file", "sha256", "bytes"])) {
        p.add("manifest.records has an unexpected property set");
        return;
      }
      expectExact(p, "manifest.records.file", info["file"], RECORDS_FILE_NAME);
      const actualBytes = (recordsBytes as Buffer).length;
      expectExact(p, "records file size in bytes", actualBytes, info["bytes"]);
      const actualHash = sha256(recordsBytes as Buffer);
      if (actualHash !== info["sha256"]) {
        p.add(`records file sha256 ${actualHash.slice(0, 12)}... does not match manifest.records.sha256 ${show(info["sha256"])}`);
      }
    });
  }

  // --- records: top-level shape and counts ---------------------------------
  const streamsOk = runner.run("records-shape", (p) => {
    if (!sameKeySet(Object.keys(r), RECORD_STREAMS)) {
      p.add(`records file has keys [${Object.keys(r).slice(0, 10).join(", ")}], expected [${RECORD_STREAMS.join(", ")}]`);
    }
    for (const k of RECORD_STREAMS) if (!Array.isArray(r[k])) p.add(`records.${k} is ${show(r[k])}, expected an array`);
  });
  if (!streamsOk) return finish();

  const rawIntersections = r["intersections"] as unknown[];
  const rawGauges = r["gauges"] as unknown[];
  const rawRoads = r["roads"] as unknown[];
  const rawFloods = r["floods"] as unknown[];

  runner.run("record-counts", (p) => {
    const actual = {
      intersections: rawIntersections.length,
      gauges: rawGauges.length,
      roads: rawRoads.length,
      floods: rawFloods.length,
    };
    expectNumberMap(p, "record array lengths", actual, C.counts, false);
    if (isObj(m["recordCounts"])) expectNumberMap(p, "manifest.recordCounts vs record arrays", m["recordCounts"], actual, false);
    if (isObj(m["counts"])) expectNumberMap(p, "manifest.counts vs record arrays", m["counts"], actual, false);
  });

  // --- Intersection --------------------------------------------------------
  const intersections: IntersectionRecord[] = [];
  runner.run("intersection-properties", (p) => {
    rawIntersections.forEach((rec, i) => {
      const problem = recordProblem(rec, "Intersection", INTERSECTION_KEYS, C.intersectionProperties);
      if (problem !== null) {
        p.add(`intersections[${i}] ${problem}`);
        return;
      }
      const n = rec as IntersectionRecord;
      if (n.hwm_count < 0) {
        p.add(`intersections[${i}] hwm_count is negative`);
        return;
      }
      intersections.push(n);
    });
  });

  const intersectionIds = new Set<number>();
  runner.run("intersection-ids", (p) => {
    let previous = Number.NEGATIVE_INFINITY;
    for (const n of intersections) {
      if (intersectionIds.has(n.id)) p.add(`duplicate Intersection id ${n.id}`);
      else if (n.id < previous) p.add(`Intersection id ${n.id} is out of ascending order`);
      intersectionIds.add(n.id);
      previous = Math.max(previous, n.id);
    }
    expectExact(p, "distinct Intersection ids", intersectionIds.size, C.counts.intersections);
  });

  runner.run("coordinate-bounds", (p) => {
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLon = Infinity;
    let maxLon = -Infinity;
    for (const n of intersections) {
      minLat = Math.min(minLat, n.lat);
      maxLat = Math.max(maxLat, n.lat);
      minLon = Math.min(minLon, n.lon);
      maxLon = Math.max(maxLon, n.lon);
    }
    const b = C.coordinateBounds;
    expectNear(p, "min latitude", minLat, b.minLat);
    expectNear(p, "max latitude", maxLat, b.maxLat);
    expectNear(p, "min longitude", minLon, b.minLon);
    expectNear(p, "max longitude", maxLon, b.maxLon);
    if (isObj(m["coordinateBounds"])) {
      expectNumberMap(p, "manifest.coordinateBounds vs records", m["coordinateBounds"], { minLat, maxLat, minLon, maxLon }, true);
    }
  });

  runner.run("component-summary", (p) => {
    const components = new Set<number>();
    let min = Infinity;
    let max = -Infinity;
    for (const n of intersections) {
      components.add(n.component_id);
      min = Math.min(min, n.component_id);
      max = Math.max(max, n.component_id);
    }
    expectExact(p, "distinct component_id count", components.size, C.componentSummary.verifiedComponentCount);
    expectExact(p, "min component_id", min, C.componentSummary.componentIdRange.min);
    expectExact(p, "max component_id", max, C.componentSummary.componentIdRange.max);
  });

  runner.run("intersection-audited-values", (p) => {
    let flooded = 0;
    let lcc = 0;
    let minId = Infinity;
    let maxId = -Infinity;
    for (const n of intersections) {
      if (n.is_flooded) flooded += 1;
      if (n.is_lcc) lcc += 1;
      minId = Math.min(minId, n.id);
      maxId = Math.max(maxId, n.id);
    }
    expectExact(p, "is_flooded Intersection count", flooded, C.audited.floodedIntersections);
    expectExact(p, "is_lcc Intersection count", lcc, C.audited.lccIntersections);
    expectExact(p, "min Intersection id", minId, C.audited.intersectionIdRange.min);
    expectExact(p, "max Intersection id", maxId, C.audited.intersectionIdRange.max);
  });

  // --- FloodGauge ----------------------------------------------------------
  const gauges: FloodGaugeRecord[] = [];
  runner.run("gauge-properties", (p) => {
    rawGauges.forEach((rec, i) => {
      const problem = recordProblem(rec, "FloodGauge", GAUGE_KEYS, C.gaugeProperties);
      if (problem !== null) {
        p.add(`gauges[${i}] ${problem}`);
        return;
      }
      const g = rec as FloodGaugeRecord;
      if (g.affected_count < 0) {
        p.add(`gauges[${i}] affected_count is negative`);
        return;
      }
      gauges.push(g);
    });
  });

  const hwmIds = new Set<number>();
  runner.run("gauge-ids", (p) => {
    let previous = Number.NEGATIVE_INFINITY;
    for (const g of gauges) {
      if (hwmIds.has(g.hwm_id)) p.add(`duplicate FloodGauge hwm_id ${g.hwm_id}`);
      else if (g.hwm_id < previous) p.add(`FloodGauge hwm_id ${g.hwm_id} is out of ascending order`);
      hwmIds.add(g.hwm_id);
      previous = Math.max(previous, g.hwm_id);
    }
    expectExact(p, "distinct FloodGauge hwm_ids", hwmIds.size, C.counts.gauges);
  });

  runner.run("gauge-audited-values", (p) => {
    let min = Infinity;
    let max = -Infinity;
    for (const g of gauges) {
      min = Math.min(min, g.hwm_id);
      max = Math.max(max, g.hwm_id);
      if (g.affected_count !== C.audited.gaugeAffectedCount) {
        p.add(`FloodGauge ${g.hwm_id} affected_count is ${g.affected_count}, expected ${C.audited.gaugeAffectedCount}`);
      }
    }
    expectExact(p, "min hwm_id", min, C.audited.hwmIdRange.min);
    expectExact(p, "max hwm_id", max, C.audited.hwmIdRange.max);
  });

  // --- ROAD ----------------------------------------------------------------
  const roads: RoadRecord[] = [];
  runner.run("road-properties", (p) => {
    // `ordinal`, `fromId`, `toId` are typed explicitly; contract types cover length_m and status.
    const types = { ...C.roadProperties, ordinal: "Integer", fromId: "Integer", toId: "Integer" } as const;
    rawRoads.forEach((rec, i) => {
      const problem = recordProblem(rec, "ROAD", ROAD_KEYS, types);
      if (problem !== null) {
        p.add(`roads[${i}] ${problem}`);
        return;
      }
      const road = rec as RoadRecord;
      if (road.length_m < 0) {
        p.add(`roads[${i}] length_m is negative (${road.length_m})`);
        return;
      }
      if (!ALLOWED_STATUSES.includes(road.status)) {
        p.add(`roads[${i}] has status ${show(road.status)}, allowed [${ALLOWED_STATUSES.join(", ")}]`);
        return;
      }
      roads.push(road);
    });
  });

  runner.run("road-ordinals", (p) => {
    // Ordinals are the stable road identity: unique, contiguous, equal to array position.
    const seen = new Set<number>();
    rawRoads.forEach((rec, i) => {
      if (!isObj(rec)) return;
      const ordinal = rec["ordinal"];
      if (!isSafeInt(ordinal)) return;
      if (seen.has(ordinal)) p.add(`duplicate ROAD ordinal ${ordinal}`);
      else if (ordinal !== i) p.add(`roads[${i}] has ordinal ${ordinal}, expected ${i}`);
      seen.add(ordinal);
    });
  });

  runner.run("road-endpoints", (p) => {
    for (const road of roads) {
      if (!intersectionIds.has(road.fromId) || !intersectionIds.has(road.toId)) {
        p.add(`ROAD ordinal ${road.ordinal} references an unknown Intersection (${road.fromId} -> ${road.toId})`);
      }
    }
  });

  runner.run("road-audited-values", (p) => {
    const counts: Record<string, number> = { dry: 0, frontier: 0, submerged: 0 };
    let min = Infinity;
    let max = -Infinity;
    for (const road of roads) {
      counts[road.status] = (counts[road.status] ?? 0) + 1;
      min = Math.min(min, road.length_m);
      max = Math.max(max, road.length_m);
    }
    expectNumberMap(p, "ROAD status counts", counts, C.audited.roadStatusCounts, false);
    if (isObj(m["roadStatusCounts"])) expectNumberMap(p, "manifest.roadStatusCounts vs records", m["roadStatusCounts"], counts, false);
    expectNear(p, "min ROAD length_m", min, C.audited.roadLengthRangeM.min);
    expectNear(p, "max ROAD length_m", max, C.audited.roadLengthRangeM.max);
  });

  // --- FLOODS --------------------------------------------------------------
  const floods: FloodLinkRecord[] = [];
  runner.run("flood-properties", (p) => {
    const types = { hwm_id: "Integer", intersectionId: "Integer" } as const;
    rawFloods.forEach((rec, i) => {
      const problem = recordProblem(rec, "FLOODS", FLOOD_KEYS, types);
      if (problem !== null) p.add(`floods[${i}] ${problem}`);
      else floods.push(rec as FloodLinkRecord);
    });
  });

  runner.run("flood-links", (p) => {
    const linkedGauges = new Set<number>();
    const linkedIntersections = new Set<number>();
    for (const f of floods) {
      if (!hwmIds.has(f.hwm_id)) p.add(`FLOODS references unknown FloodGauge ${f.hwm_id}`);
      if (!intersectionIds.has(f.intersectionId)) {
        p.add(`FLOODS from gauge ${f.hwm_id} references unknown Intersection ${f.intersectionId}`);
      }
      if (linkedGauges.has(f.hwm_id)) p.add(`FloodGauge ${f.hwm_id} has more than one FLOODS link`);
      linkedGauges.add(f.hwm_id);
      linkedIntersections.add(f.intersectionId);
    }
    for (const g of gauges) {
      if (!linkedGauges.has(g.hwm_id)) p.add(`FloodGauge ${g.hwm_id} has no FLOODS link`);
    }
    expectExact(p, "FloodGauges with a FLOODS link", linkedGauges.size, C.counts.gauges);
    expectExact(p, "distinct Intersections linked by FLOODS", linkedIntersections.size, C.audited.intersectionsLinkedByFloods);
  });

  return finish();
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function formatReport(result: GraphAssetVerification): string {
  if (result.ok) {
    return `verifyGraphAsset: ok - ${result.checks.length} checks passed (${path.basename(result.manifestPath)}, ${path.basename(result.recordsPath)})`;
  }
  const lines = [`verifyGraphAsset: FAILED - ${result.failed.length} of ${result.checks.length} checks failed`];
  for (const check of result.failed) lines.push(`  [${check.name}] ${check.detail ?? "failed"}`);
  return lines.join("\n");
}

function main(): void {
  let result: GraphAssetVerification;
  try {
    result = verifyGraphAsset();
  } catch (error) {
    console.error(`verifyGraphAsset: FAILED [unexpected-error] ${(error as Error).message}`);
    process.exitCode = 1;
    return;
  }
  if (result.ok) console.log(formatReport(result));
  else {
    console.error(formatReport(result));
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}
