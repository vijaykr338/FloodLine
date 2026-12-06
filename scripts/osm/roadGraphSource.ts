/**
 * Reader and validator for the Road_Graph_Source (`road_graph.json`).
 *
 * Only `nodes` (`id`, `lat`, `lon`) and `edges` (`source`, `target`, `name`,
 * `highway`, `coords`) are read. `pois`, `hwms`, and every other edge field
 * (`length_m`, `travel_time_s`, `is_bridge`, `passable_*`, ...) are never
 * copied into the result, so the caller can drop the parsed document as soon
 * as `parseRoadGraph()` returns.
 *
 * Validation does not throw on the first problem. Every check increments a
 * per-kind counter and keeps at most `MAX_OFFENDERS_PER_KIND` offenders, in
 * file order, so a failed import can print a complete but bounded report.
 *
 * Coordinates are compared at the shared integer scale `COORDINATE_SCALE`
 * (100000), the same scale the road geometry codec and join use.
 *
 * The file is opened read-only. This module has no module-level side effects,
 * writes nothing, and does not call `process.exit`; a CLI maps
 * `RoadGraphSourceError` to a non-zero exit before it opens any output.
 */
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { readFile } from "node:fs/promises";

/** Integer coordinate scale shared with the polyline codec (about 1.1 m of latitude). */
export const COORDINATE_SCALE = 100_000;

/** Most offenders recorded for one diagnostic kind. */
export const MAX_OFFENDERS_PER_KIND = 20;

export type RoadGraphLatLon = readonly [lat: number, lon: number];

export interface RoadGraphNode {
  readonly id: number;
  readonly lat: number;
  readonly lon: number;
}

export interface RoadGraphEdge {
  readonly source: number;
  readonly target: number;
  /** Raw edge name (not trimmed); `null` when absent or not a string. */
  readonly name: string | null;
  /** Raw edge `highway` value; `null` when absent or not a string. */
  readonly highway: string | null;
  /** At least two finite WGS84 `[lat, lon]` pairs, in file order. */
  readonly coords: readonly RoadGraphLatLon[];
}

export interface RoadGraphData {
  readonly nodes: readonly RoadGraphNode[];
  readonly edges: readonly RoadGraphEdge[];
}

/** An Intersection of the Verified_Graph, as read from `graph-compact.records.json`. */
export interface GraphIntersectionRef {
  readonly id: number;
  readonly lat: number;
  readonly lon: number;
}

/** Diagnostic kinds, in the fixed order they are reported. */
export const ROAD_GRAPH_DIAGNOSTIC_KINDS = [
  "root-invalid",
  "nodes-not-array",
  "edges-not-array",
  "node-invalid",
  "node-duplicate-id",
  "node-not-in-graph",
  "node-coordinate-mismatch",
  "graph-intersection-missing",
  "edge-invalid",
  "edge-endpoint-invalid",
  "edge-endpoint-missing",
  "edge-coords-invalid",
] as const;

export type RoadGraphDiagnosticKind = (typeof ROAD_GRAPH_DIAGNOSTIC_KINDS)[number];

export interface RoadGraphOffender {
  /** Where the problem is, for example `nodes[12] id=345` or `edges[7] 10>20`. */
  readonly ref: string;
  /** What is wrong, in a short phrase. */
  readonly detail: string;
}

export interface RoadGraphDiagnostic {
  readonly kind: RoadGraphDiagnosticKind;
  /** Total occurrences, including those beyond the offender cap. */
  readonly count: number;
  /** First `MAX_OFFENDERS_PER_KIND` occurrences in file order. */
  readonly offenders: readonly RoadGraphOffender[];
}

export interface RoadGraphParseResult {
  /** True when no diagnostic was recorded. Callers must not use `graph` when false. */
  readonly ok: boolean;
  /** Entries that passed validation, in file order. */
  readonly graph: RoadGraphData;
  /** Only kinds with a non-zero count, in `ROAD_GRAPH_DIAGNOSTIC_KINDS` order. */
  readonly diagnostics: readonly RoadGraphDiagnostic[];
  /** Raw array lengths in the document (0 when the array is missing). */
  readonly nodeCount: number;
  readonly edgeCount: number;
}

type MutableDiagnostic = { count: number; offenders: RoadGraphOffender[] };

class DiagnosticCollector {
  private readonly byKind = new Map<RoadGraphDiagnosticKind, MutableDiagnostic>();

  add(kind: RoadGraphDiagnosticKind, ref: string, detail: string): void {
    let entry = this.byKind.get(kind);
    if (!entry) {
      entry = { count: 0, offenders: [] };
      this.byKind.set(kind, entry);
    }
    entry.count++;
    if (entry.offenders.length < MAX_OFFENDERS_PER_KIND) entry.offenders.push({ ref, detail });
  }

  list(): RoadGraphDiagnostic[] {
    const out: RoadGraphDiagnostic[] = [];
    for (const kind of ROAD_GRAPH_DIAGNOSTIC_KINDS) {
      const entry = this.byKind.get(kind);
      if (entry) out.push({ kind, count: entry.count, offenders: entry.offenders });
    }
    return out;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteWgs84(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === "number" &&
    typeof lon === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

function scaled(value: number): number {
  return Math.round(value * COORDINATE_SCALE);
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isNaN(value) ? "NaN" : String(value);
  return typeof value;
}

/**
 * Validates a parsed `road_graph.json` document against the Verified_Graph
 * Intersections and returns the compact nodes and edges. Pure: does not read
 * files, mutate its input, or throw for invalid content.
 *
 * `intersections` is the Verified_Graph `intersections` array
 * (`id`, `lat`, `lon`). The node id set and the coordinates (at scale 100000)
 * must equal it.
 */
export function parseRoadGraph(json: unknown, intersections: readonly GraphIntersectionRef[]): RoadGraphParseResult {
  const diagnostics = new DiagnosticCollector();
  const nodes: RoadGraphNode[] = [];
  const edges: RoadGraphEdge[] = [];

  if (!isRecord(json)) {
    diagnostics.add("root-invalid", "$", `document is ${describeValue(json)}, expected an object`);
    return { ok: false, graph: { nodes, edges }, diagnostics: diagnostics.list(), nodeCount: 0, edgeCount: 0 };
  }

  const rawNodes = json.nodes;
  const rawEdges = json.edges;
  const nodesOk = Array.isArray(rawNodes);
  const edgesOk = Array.isArray(rawEdges);
  if (!nodesOk) diagnostics.add("nodes-not-array", "nodes", `nodes is ${describeValue(rawNodes)}`);
  if (!edgesOk) diagnostics.add("edges-not-array", "edges", `edges is ${describeValue(rawEdges)}`);

  // Ids of every node with a safe-integer id, valid coordinates or not, so a bad
  // coordinate does not also report each of its edges and its Intersection as missing.
  const knownNodeIds = new Set<number>();

  if (nodesOk) {
    const graphById = new Map<number, GraphIntersectionRef>();
    for (const intersection of intersections) graphById.set(intersection.id, intersection);

    for (let index = 0; index < rawNodes.length; index++) {
      const raw: unknown = rawNodes[index];
      if (!isRecord(raw)) {
        diagnostics.add("node-invalid", `nodes[${index}]`, `node is ${describeValue(raw)}, expected an object`);
        continue;
      }
      const { id, lat, lon } = raw;
      if (typeof id !== "number" || !Number.isSafeInteger(id)) {
        diagnostics.add("node-invalid", `nodes[${index}]`, `id ${describeValue(id)} is not a safe integer`);
        continue;
      }
      const ref = `nodes[${index}] id=${id}`;
      const duplicate = knownNodeIds.has(id);
      knownNodeIds.add(id);
      if (duplicate) {
        diagnostics.add("node-duplicate-id", ref, "node id appears more than once");
        continue;
      }
      if (!isFiniteWgs84(lat, lon)) {
        diagnostics.add("node-invalid", ref, `lat/lon ${describeValue(lat)}/${describeValue(lon)} is not a finite WGS84 pair`);
        continue;
      }
      const graphNode = graphById.get(id);
      if (!graphNode) {
        diagnostics.add("node-not-in-graph", ref, "no Intersection with this id in the Verified_Graph");
      } else if (scaled(lat as number) !== scaled(graphNode.lat) || scaled(lon as number) !== scaled(graphNode.lon)) {
        diagnostics.add(
          "node-coordinate-mismatch",
          ref,
          `file ${lat},${lon} differs from graph ${graphNode.lat},${graphNode.lon}`,
        );
      }
      nodes.push({ id, lat: lat as number, lon: lon as number });
    }

    for (const intersection of intersections) {
      if (!knownNodeIds.has(intersection.id)) {
        diagnostics.add("graph-intersection-missing", `intersection id=${intersection.id}`, "no node with this id in the file");
      }
    }
  }

  if (edgesOk) {
    for (let index = 0; index < rawEdges.length; index++) {
      const raw: unknown = rawEdges[index];
      if (!isRecord(raw)) {
        diagnostics.add("edge-invalid", `edges[${index}]`, `edge is ${describeValue(raw)}, expected an object`);
        continue;
      }
      const { source, target } = raw;
      const ref = `edges[${index}] ${describeValue(source)}>${describeValue(target)}`;
      if (
        typeof source !== "number" ||
        typeof target !== "number" ||
        !Number.isSafeInteger(source) ||
        !Number.isSafeInteger(target)
      ) {
        diagnostics.add("edge-endpoint-invalid", ref, "source and target must be safe integers");
        continue;
      }
      let endpointsOk = true;
      if (nodesOk) {
        if (!knownNodeIds.has(source)) {
          diagnostics.add("edge-endpoint-missing", ref, `source ${source} is not a node`);
          endpointsOk = false;
        }
        if (!knownNodeIds.has(target)) {
          diagnostics.add("edge-endpoint-missing", ref, `target ${target} is not a node`);
          endpointsOk = false;
        }
      }
      const coords = readCoords(raw.coords);
      if (typeof coords === "string") {
        diagnostics.add("edge-coords-invalid", ref, coords);
        continue;
      }
      if (!endpointsOk) continue;
      edges.push({
        source,
        target,
        name: typeof raw.name === "string" ? raw.name : null,
        highway: typeof raw.highway === "string" ? raw.highway : null,
        coords,
      });
    }
  }

  const list = diagnostics.list();
  return {
    ok: list.length === 0,
    graph: { nodes, edges },
    diagnostics: list,
    nodeCount: nodesOk ? rawNodes.length : 0,
    edgeCount: edgesOk ? rawEdges.length : 0,
  };
}

/** Returns fresh `[lat, lon]` tuples, or a reason string when the value is not valid coords. */
function readCoords(value: unknown): RoadGraphLatLon[] | string {
  if (!Array.isArray(value)) return `coords is ${describeValue(value)}, expected an array`;
  if (value.length < 2) return `coords has ${value.length} point(s), need at least 2`;
  const out: RoadGraphLatLon[] = [];
  for (let i = 0; i < value.length; i++) {
    const pair: unknown = value[i];
    if (!Array.isArray(pair) || pair.length !== 2) return `coords[${i}] is not a [lat, lon] pair`;
    const lat: unknown = pair[0];
    const lon: unknown = pair[1];
    if (!isFiniteWgs84(lat, lon)) return `coords[${i}] ${describeValue(lat)},${describeValue(lon)} is not a finite WGS84 pair`;
    out.push([lat as number, lon as number]);
  }
  return out;
}

export type RoadGraphSourceErrorCode = "missing" | "not-a-file" | "unreadable" | "invalid-json";

/** Thrown before any output is opened; the message names the path. */
export class RoadGraphSourceError extends Error {
  readonly code: RoadGraphSourceErrorCode;
  readonly path: string;
  constructor(code: RoadGraphSourceErrorCode, path: string, detail: string) {
    super(`Road graph source ${code} (${path}): ${detail}`);
    this.name = "RoadGraphSourceError";
    this.code = code;
    this.path = path;
  }
}

export interface RoadGraphFileResult extends RoadGraphParseResult {
  readonly path: string;
  /** Size of the file on disk, from the bytes that were hashed. */
  readonly bytes: number;
  /** SHA-256 of the file bytes as lowercase hex. */
  readonly sha256: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reads, hashes, parses, and validates `road_graph.json`. Opens the file
 * read-only. Throws `RoadGraphSourceError` (naming the path) when the file is
 * missing, is not a regular file, is unreadable, or is not valid JSON.
 * Content problems are returned as diagnostics instead.
 *
 * Only the compact nodes and edges are returned. The parsed document,
 * including `pois` and `hwms`, is unreferenced when this resolves.
 */
export async function readRoadGraphFile(
  path: string,
  intersections: readonly GraphIntersectionRef[],
): Promise<RoadGraphFileResult> {
  let stats;
  try {
    stats = statSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new RoadGraphSourceError("missing", path, "file does not exist");
    throw new RoadGraphSourceError("unreadable", path, errorMessage(error));
  }
  if (!stats.isFile()) throw new RoadGraphSourceError("not-a-file", path, "path is not a regular file");
  try {
    accessSync(path, constants.R_OK);
  } catch (error) {
    throw new RoadGraphSourceError("unreadable", path, errorMessage(error));
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(path);
  } catch (error) {
    throw new RoadGraphSourceError("unreadable", path, errorMessage(error));
  }
  const bytes = buffer.length;
  const sha256 = createHash("sha256").update(buffer).digest("hex");

  let document: unknown;
  try {
    document = JSON.parse(buffer.toString("utf8"));
  } catch (error) {
    throw new RoadGraphSourceError("invalid-json", path, errorMessage(error));
  }
  buffer = Buffer.alloc(0);

  const parsed = parseRoadGraph(document, intersections);
  document = null; // releases pois, hwms, and all ignored edge fields
  return { ...parsed, path, bytes, sha256 };
}
