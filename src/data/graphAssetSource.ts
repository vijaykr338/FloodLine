/**
 * Same-origin source for the generated browser graph asset.
 *
 * Fetches `graph-compact.manifest.json`, checks its provenance against the
 * audited contract (Relate CLI 1.5.0, `@relate/relate-wasm` 1.5.0, asset
 * schema version, contract version, counts, bounds, component summary), then
 * fetches `graph-compact.records.json` and verifies its byte length and
 * SHA-256 against `manifest.records` before parsing it.
 *
 * Every failure is a `GraphAssetError` with a stable `GRAPH_ASSET_*` code.
 * `load` returns a `GraphAsset` only when every check has passed; a failed
 * load never exposes parsed records, and error messages carry only counts,
 * versions, and short hash prefixes (never record contents).
 *
 * Per-record validation (types, endpoints, ordinals) is not repeated here:
 * `scripts/verifyGraphAsset.ts` checks it at build time, and the snapshot and
 * contract validators check it again after hydration.
 *
 * Pure data module: no React, Leaflet, or RelateDb imports.
 */
import {
  AUDITED_RELATE_VERSION,
  AUDITED_RELATE_WASM_PACKAGE_VERSION,
  GRAPH_ASSET_SCHEMA_VERSION,
  GRAPH_CONTRACT,
} from "./graphContract";
import type { GraphAsset, GraphAssetRecords, GraphManifest } from "./graphAssetTypes";
import type { CoordinateBounds, GraphCounts } from "./graphTypes";

export const GRAPH_MANIFEST_FILE_NAME = "graph-compact.manifest.json";
export const GRAPH_RECORDS_FILE_NAME = "graph-compact.records.json";

export type GraphAssetErrorCode =
  /** The caller's `AbortSignal` fired. */
  | "GRAPH_ASSET_ABORTED"
  /** Network failure, non-2xx response, or unreadable body. */
  | "GRAPH_ASSET_FETCH_FAILED"
  /** A response body is not valid UTF-8 JSON. */
  | "GRAPH_ASSET_JSON_INVALID"
  /** The manifest is missing required fields or has fields of the wrong type. */
  | "GRAPH_ASSET_MANIFEST_INVALID"
  /** The manifest is well formed but its provenance differs from the audit. */
  | "GRAPH_ASSET_MANIFEST_MISMATCH"
  /** Asset schema version differs, or the records do not match the schema/counts. */
  | "GRAPH_ASSET_SCHEMA_MISMATCH"
  /** The records file size or SHA-256 differs from `manifest.records`. */
  | "GRAPH_ASSET_HASH_MISMATCH"
  /** SHA-256 could not be computed (no `crypto.subtle`, e.g. an insecure context). */
  | "GRAPH_ASSET_HASH_UNAVAILABLE";

export class GraphAssetError extends Error {
  readonly code: GraphAssetErrorCode;
  /** Short, safe diagnostics (counts, versions, hash prefixes); never record contents. */
  readonly details: readonly string[];

  constructor(code: GraphAssetErrorCode, message: string, options: { details?: readonly string[]; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "GraphAssetError";
    this.code = code;
    this.details = Object.freeze([...(options.details ?? [])]);
  }
}

export function isGraphAssetError(value: unknown): value is GraphAssetError {
  return value instanceof GraphAssetError;
}

export interface GraphSource {
  load(signal?: AbortSignal): Promise<GraphAsset>;
}

export type GraphAssetFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The slice of `SubtleCrypto` used for hashing; injectable for tests. */
export interface GraphAssetDigest {
  digest(algorithm: "SHA-256", data: ArrayBuffer): Promise<ArrayBuffer>;
}

export interface GraphAssetSourceOptions {
  /** Base URL for asset files. Defaults to `import.meta.env.BASE_URL`. Must be same-origin. */
  readonly baseUrl?: string;
  /** Defaults to the global `fetch`. */
  readonly fetch?: GraphAssetFetch;
  /** Defaults to `globalThis.crypto.subtle`. When absent, loading fails with `GRAPH_ASSET_HASH_UNAVAILABLE`. */
  readonly subtle?: GraphAssetDigest | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

const MAX_DETAILS = 8;
const NUMERIC_TOLERANCE = 1e-9;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const ABSOLUTE_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const RECORD_STREAMS = ["intersections", "gauges", "roads", "floods"] as const;
const COUNT_KEYS = ["intersections", "gauges", "roads", "floods"] as const;
const BOUND_KEYS = ["minLat", "maxLat", "minLon", "maxLon"] as const;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/** Short, safe rendering of an untrusted value for diagnostics. */
function show(value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value.length > 24 ? `${value.slice(0, 24)}...` : value);
  return Array.isArray(value) ? "array" : typeof value;
}

function sameKeySet(actual: readonly string[], expected: readonly string[]): boolean {
  const a = [...actual].sort();
  const e = [...expected].sort();
  return a.length === e.length && a.every((key, i) => key === e[i]);
}

function bounded(details: string[]): string[] {
  if (details.length <= MAX_DETAILS) return details;
  return [...details.slice(0, MAX_DETAILS), `... and ${details.length - MAX_DETAILS} more`];
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

function aborted(cause?: unknown): GraphAssetError {
  return new GraphAssetError("GRAPH_ASSET_ABORTED", "Loading the graph asset was cancelled.", { cause });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw aborted(signal.reason);
}

function defaultBaseUrl(): string {
  const base: unknown = import.meta.env?.BASE_URL;
  return typeof base === "string" && base !== "" ? base : "/";
}

/** Resolve an asset file against `baseUrl`, refusing anything that is not same-origin. */
function resolveAssetUrl(baseUrl: string, fileName: string): string {
  if (ABSOLUTE_URL.test(baseUrl)) {
    const origin = (globalThis as { location?: { origin?: string } }).location?.origin;
    let baseOrigin: string | null = null;
    try {
      baseOrigin = new URL(baseUrl).origin;
    } catch {
      baseOrigin = null;
    }
    if (origin === undefined || baseOrigin === null || baseOrigin !== origin) {
      throw new GraphAssetError(
        "GRAPH_ASSET_FETCH_FAILED",
        "The graph asset base URL is not same-origin, so the asset was not requested.",
      );
    }
  }
  return `${baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`}${fileName}`;
}

function resolveSubtle(option: GraphAssetDigest | null | undefined): GraphAssetDigest | null {
  if (option !== undefined) return option;
  const subtle = (globalThis as { crypto?: { subtle?: GraphAssetDigest } }).crypto?.subtle;
  return subtle ?? null;
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

async function fetchBytes(
  doFetch: GraphAssetFetch,
  url: string,
  label: string,
  signal: AbortSignal | undefined,
): Promise<ArrayBuffer> {
  throwIfAborted(signal);
  let response: Response;
  try {
    const init: RequestInit = { credentials: "same-origin", headers: { Accept: "application/json" } };
    if (signal !== undefined) init.signal = signal;
    response = await doFetch(url, init);
  } catch (error) {
    if (signal?.aborted === true || isAbortError(error)) throw aborted(error);
    throw new GraphAssetError("GRAPH_ASSET_FETCH_FAILED", `Could not request the graph ${label}.`, { cause: error });
  }
  if (!response.ok) {
    throw new GraphAssetError("GRAPH_ASSET_FETCH_FAILED", `The graph ${label} request failed with HTTP status ${response.status}.`, {
      details: [`status ${response.status}`],
    });
  }
  try {
    const bytes = await response.arrayBuffer();
    throwIfAborted(signal);
    return bytes;
  } catch (error) {
    if (signal?.aborted === true || isAbortError(error)) throw aborted(error);
    if (isGraphAssetError(error)) throw error;
    throw new GraphAssetError("GRAPH_ASSET_FETCH_FAILED", `Could not read the graph ${label} response.`, { cause: error });
  }
}

function parseJson(bytes: ArrayBuffer, label: string): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    throw new GraphAssetError("GRAPH_ASSET_JSON_INVALID", `The graph ${label} is not valid JSON.`, { cause: error });
  }
}

// ---------------------------------------------------------------------------
// Manifest validation
// ---------------------------------------------------------------------------

interface RecordsInfo {
  readonly file: string;
  readonly sha256: string;
  readonly bytes: number;
}

interface ValidatedManifest {
  readonly manifest: GraphManifest;
  readonly records: RecordsInfo;
}

function readCounts(value: unknown, what: string, problems: string[]): GraphCounts | null {
  if (!isObj(value) || !sameKeySet(Object.keys(value), COUNT_KEYS)) {
    problems.push(`${what} must be an object with keys [${COUNT_KEYS.join(", ")}]`);
    return null;
  }
  for (const key of COUNT_KEYS) {
    if (!isSafeInt(value[key])) {
      problems.push(`${what}.${key} is ${show(value[key])}, expected a safe integer`);
      return null;
    }
  }
  return { intersections: value["intersections"] as number, gauges: value["gauges"] as number, roads: value["roads"] as number, floods: value["floods"] as number };
}

function readBounds(value: unknown, problems: string[]): CoordinateBounds | null {
  if (!isObj(value) || !sameKeySet(Object.keys(value), BOUND_KEYS)) {
    problems.push(`coordinateBounds must be an object with keys [${BOUND_KEYS.join(", ")}]`);
    return null;
  }
  for (const key of BOUND_KEYS) {
    const v = value[key];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      problems.push(`coordinateBounds.${key} is ${show(v)}, expected a finite number`);
      return null;
    }
  }
  return {
    minLat: value["minLat"] as number,
    maxLat: value["maxLat"] as number,
    minLon: value["minLon"] as number,
    maxLon: value["maxLon"] as number,
  };
}

function readRecordsInfo(value: unknown, problems: string[]): RecordsInfo | null {
  if (!isObj(value) || !sameKeySet(Object.keys(value), ["file", "sha256", "bytes"])) {
    problems.push("records must be an object with keys [file, sha256, bytes]");
    return null;
  }
  const { file, sha256, bytes } = value;
  if (typeof file !== "string") problems.push(`records.file is ${show(file)}, expected a string`);
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) {
    problems.push("records.sha256 is not a lowercase 64-character hex digest");
  }
  if (!isSafeInt(bytes) || bytes <= 0) problems.push(`records.bytes is ${show(bytes)}, expected a positive integer`);
  if (typeof file !== "string" || typeof sha256 !== "string" || !SHA256_HEX.test(sha256) || !isSafeInt(bytes) || bytes <= 0) {
    return null;
  }
  return { file, sha256, bytes };
}

/** Shape check: required provenance fields exist with the right types. Extra fields are allowed. */
function readManifest(raw: unknown): ValidatedManifest {
  if (!isObj(raw)) {
    throw new GraphAssetError("GRAPH_ASSET_MANIFEST_INVALID", "The graph manifest is not a JSON object.");
  }
  const problems: string[] = [];
  for (const key of ["sourceSha256", "relateVersion", "packageVersion", "contractVersion"]) {
    if (typeof raw[key] !== "string") problems.push(`${key} is ${show(raw[key])}, expected a string`);
  }
  for (const key of ["schemaVersion", "componentCount"]) {
    if (!isSafeInt(raw[key])) problems.push(`${key} is ${show(raw[key])}, expected a safe integer`);
  }
  if (typeof raw["sourceSha256"] === "string" && !SHA256_HEX.test(raw["sourceSha256"])) {
    problems.push("sourceSha256 is not a lowercase 64-character hex digest");
  }
  const counts = readCounts(raw["counts"], "counts", problems);
  const recordCounts = readCounts(raw["recordCounts"], "recordCounts", problems);
  const coordinateBounds = readBounds(raw["coordinateBounds"], problems);
  const records = readRecordsInfo(raw["records"], problems);

  if (problems.length > 0 || counts === null || recordCounts === null || coordinateBounds === null || records === null) {
    throw new GraphAssetError("GRAPH_ASSET_MANIFEST_INVALID", "The graph manifest is missing required fields or has invalid values.", {
      details: bounded(problems),
    });
  }

  const manifest: GraphManifest = {
    sourceSha256: raw["sourceSha256"] as string,
    relateVersion: raw["relateVersion"] as string,
    packageVersion: raw["packageVersion"] as string,
    schemaVersion: raw["schemaVersion"] as number,
    counts,
    coordinateBounds,
    recordCounts,
    componentCount: raw["componentCount"] as number,
  };
  return { manifest, records };
}

function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= NUMERIC_TOLERANCE;
}

/** Provenance check against the audited contract; throws on the first failing group. */
function checkProvenance(raw: Obj, validated: ValidatedManifest): void {
  const { manifest, records } = validated;

  // The asset schema decides how everything else is read, so it is checked on its own.
  if (manifest.schemaVersion !== GRAPH_ASSET_SCHEMA_VERSION) {
    throw new GraphAssetError("GRAPH_ASSET_SCHEMA_MISMATCH", "The graph asset schema version is not supported by this build.", {
      details: [`schemaVersion is ${manifest.schemaVersion}, expected ${GRAPH_ASSET_SCHEMA_VERSION}`],
    });
  }

  const problems: string[] = [];
  if (manifest.relateVersion !== AUDITED_RELATE_VERSION) {
    problems.push(`relateVersion is ${show(manifest.relateVersion)}, expected ${show(AUDITED_RELATE_VERSION)}`);
  }
  if (manifest.packageVersion !== AUDITED_RELATE_WASM_PACKAGE_VERSION) {
    problems.push(`packageVersion is ${show(manifest.packageVersion)}, expected ${show(AUDITED_RELATE_WASM_PACKAGE_VERSION)}`);
  }
  if (raw["contractVersion"] !== GRAPH_CONTRACT.version) {
    problems.push(`contractVersion is ${show(raw["contractVersion"])}, expected ${show(GRAPH_CONTRACT.version)}`);
  }
  for (const key of COUNT_KEYS) {
    if (manifest.counts[key] !== GRAPH_CONTRACT.counts[key]) {
      problems.push(`counts.${key} is ${manifest.counts[key]}, expected ${GRAPH_CONTRACT.counts[key]}`);
    }
    if (manifest.recordCounts[key] !== GRAPH_CONTRACT.counts[key]) {
      problems.push(`recordCounts.${key} is ${manifest.recordCounts[key]}, expected ${GRAPH_CONTRACT.counts[key]}`);
    }
  }
  for (const key of BOUND_KEYS) {
    if (!near(manifest.coordinateBounds[key], GRAPH_CONTRACT.coordinateBounds[key])) {
      problems.push(`coordinateBounds.${key} is ${manifest.coordinateBounds[key]}, expected ${GRAPH_CONTRACT.coordinateBounds[key]}`);
    }
  }
  if (manifest.componentCount !== GRAPH_CONTRACT.componentSummary.verifiedComponentCount) {
    problems.push(
      `componentCount is ${manifest.componentCount}, expected ${GRAPH_CONTRACT.componentSummary.verifiedComponentCount}`,
    );
  }
  if (records.file !== GRAPH_RECORDS_FILE_NAME) {
    problems.push(`records.file is ${show(records.file)}, expected ${show(GRAPH_RECORDS_FILE_NAME)}`);
  }
  if (problems.length > 0) {
    throw new GraphAssetError("GRAPH_ASSET_MANIFEST_MISMATCH", "The graph manifest does not match the audited graph contract.", {
      details: bounded(problems),
    });
  }
}

// ---------------------------------------------------------------------------
// Records verification
// ---------------------------------------------------------------------------

async function sha256Hex(subtle: GraphAssetDigest, bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function readRecords(raw: unknown, manifest: GraphManifest): GraphAssetRecords {
  if (!isObj(raw) || !sameKeySet(Object.keys(raw), RECORD_STREAMS)) {
    throw new GraphAssetError("GRAPH_ASSET_SCHEMA_MISMATCH", "The graph records file does not have the expected streams.", {
      details: [
        isObj(raw)
          ? `keys are [${Object.keys(raw).slice(0, 10).join(", ")}], expected [${RECORD_STREAMS.join(", ")}]`
          : `records file is ${show(raw)}, expected an object`,
      ],
    });
  }
  const problems: string[] = [];
  for (const key of RECORD_STREAMS) {
    const stream = raw[key];
    if (!Array.isArray(stream)) problems.push(`${key} is ${show(stream)}, expected an array`);
    else if (stream.length !== manifest.recordCounts[key]) {
      problems.push(`${key} has ${stream.length} records, manifest.recordCounts says ${manifest.recordCounts[key]}`);
    }
  }
  if (problems.length > 0) {
    throw new GraphAssetError("GRAPH_ASSET_SCHEMA_MISMATCH", "The graph records do not match the manifest.", {
      details: bounded(problems),
    });
  }
  // Streams are verified arrays of the manifest-declared length; element shapes are checked downstream.
  return {
    intersections: raw["intersections"] as GraphAssetRecords["intersections"],
    gauges: raw["gauges"] as GraphAssetRecords["gauges"],
    roads: raw["roads"] as GraphAssetRecords["roads"],
    floods: raw["floods"] as GraphAssetRecords["floods"],
  };
}

// ---------------------------------------------------------------------------
// Source
// ---------------------------------------------------------------------------

export function createGraphAssetSource(options: GraphAssetSourceOptions = {}): GraphSource {
  return {
    async load(signal?: AbortSignal): Promise<GraphAsset> {
      const doFetch: GraphAssetFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
      const baseUrl = options.baseUrl ?? defaultBaseUrl();

      const manifestUrl = resolveAssetUrl(baseUrl, GRAPH_MANIFEST_FILE_NAME);
      const manifestRaw = parseJson(await fetchBytes(doFetch, manifestUrl, "manifest", signal), "manifest");
      const validated = readManifest(manifestRaw);
      checkProvenance(manifestRaw as Obj, validated);
      const { manifest, records: info } = validated;

      // Fail early if hashing is impossible, before downloading the large records file.
      const subtle = resolveSubtle(options.subtle);
      if (subtle === null) {
        throw new GraphAssetError(
          "GRAPH_ASSET_HASH_UNAVAILABLE",
          "The graph asset cannot be verified because SHA-256 is unavailable in this browser context (a secure context is required).",
        );
      }

      const recordsUrl = resolveAssetUrl(baseUrl, info.file);
      const recordsBytes = await fetchBytes(doFetch, recordsUrl, "records", signal);

      if (recordsBytes.byteLength !== info.bytes) {
        throw new GraphAssetError("GRAPH_ASSET_HASH_MISMATCH", "The graph records file size does not match the manifest.", {
          details: [`size is ${recordsBytes.byteLength} bytes, manifest.records.bytes is ${info.bytes}`],
        });
      }
      let actualHash: string;
      try {
        actualHash = await sha256Hex(subtle, recordsBytes);
      } catch (error) {
        throw new GraphAssetError("GRAPH_ASSET_HASH_UNAVAILABLE", "The graph records SHA-256 could not be computed.", {
          cause: error,
        });
      }
      throwIfAborted(signal);
      if (actualHash !== info.sha256) {
        throw new GraphAssetError("GRAPH_ASSET_HASH_MISMATCH", "The graph records file does not match the manifest SHA-256.", {
          details: [`sha256 ${actualHash.slice(0, 12)}... differs from manifest.records.sha256 ${info.sha256.slice(0, 12)}...`],
        });
      }

      const records = readRecords(parseJson(recordsBytes, "records"), manifest);
      return { manifest, records };
    },
  };
}
