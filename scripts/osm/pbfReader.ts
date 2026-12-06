/**
 * Normalized, replayable reader over an OpenStreetMap PBF file.
 *
 * Wraps `osm-pbf-parser-node` and turns its loosely typed output into
 * `OsmNode`, `OsmWay` and `OsmRelation` values. Each call to
 * `PbfFile.readPass()` streams the file once from the start, so a collector
 * can run a first pass and, when relation members were not retained, replay
 * the file with a filter that emits only the missing ways.
 *
 * Memory stays bounded: the PBF is read through a stream, blocks are decoded
 * one at a time, and elements rejected by the pass filter are dropped before
 * they reach the caller. Tags are projected to a caller-provided key
 * allow-list, so unrequested tags are never materialised.
 *
 * The PBF is only ever opened read-only. No module-level side effects; the
 * module touches no output files and does not call `process.exit` (CLIs map
 * `PbfReadError` to a non-zero exit before opening any output).
 */
import { createHash } from "node:crypto";
import { accessSync, constants, createReadStream, statSync } from "node:fs";
import { pipeline } from "node:stream";
import { OSMTransform } from "osm-pbf-parser-node";

export type OsmTags = Readonly<Record<string, string>>;

export interface OsmNode {
  readonly type: "node";
  readonly id: number;
  readonly lat: number;
  readonly lon: number;
  readonly tags?: OsmTags;
}

export interface OsmWay {
  readonly type: "way";
  readonly id: number;
  /** Ordered node ids, exactly as stored in the PBF. */
  readonly refs: readonly number[];
  readonly tags?: OsmTags;
}

export type OsmMemberType = "node" | "way" | "relation";

export interface OsmRelationMember {
  readonly type: OsmMemberType;
  readonly ref: number;
  /** `outer`, `inner`, or any other role string; empty string when absent. */
  readonly role: string;
}

export interface OsmRelation {
  readonly type: "relation";
  readonly id: number;
  /** Members in source order. */
  readonly members: readonly OsmRelationMember[];
  readonly tags?: OsmTags;
}

export type OsmElement = OsmNode | OsmWay | OsmRelation;

/** Tag keys to keep per element type. A missing or empty list keeps no tags. */
export interface TagAllowList {
  readonly node?: readonly string[];
  readonly way?: readonly string[];
  readonly relation?: readonly string[];
}

export type ElementPredicate<T extends OsmElement> = (element: T) => boolean;

/**
 * Which elements a pass emits. `true` (default) emits all, `false` none.
 * Ways and relations also accept a set of ids, which is the replay seam:
 * `{ nodes: false, ways: missingWayIds, relations: false }`.
 */
export interface PassFilter {
  readonly nodes?: boolean | ElementPredicate<OsmNode>;
  readonly ways?: boolean | ReadonlySet<number> | ElementPredicate<OsmWay>;
  readonly relations?: boolean | ReadonlySet<number> | ElementPredicate<OsmRelation>;
}

export interface PassProgress {
  readonly bytesRead: number;
  readonly totalBytes: number;
  /** Elements decoded from the file (before the pass filter). */
  readonly nodesSeen: number;
  readonly waysSeen: number;
  readonly relationsSeen: number;
  readonly elapsedMs: number;
}

export interface PassStats extends PassProgress {
  /** Elements handed to the caller (after the pass filter). */
  readonly nodesEmitted: number;
  readonly waysEmitted: number;
  readonly relationsEmitted: number;
  /** True when the pass read the whole file; false when aborted or stopped early. */
  readonly completed: boolean;
}

export interface ReadPassOptions {
  readonly tags?: TagAllowList;
  readonly filter?: PassFilter;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: PassProgress) => void;
  /** Minimum time between progress callbacks. Default 5000 ms. */
  readonly progressIntervalMs?: number;
}

/** One pass over the file. Iterate it once; call `readPass()` again to replay. */
export interface PbfPass extends AsyncIterable<OsmElement> {
  /** Live counters, updated as the pass is consumed. */
  readonly stats: PassStats;
}

export type PbfReadErrorCode = "missing" | "not-a-file" | "unreadable" | "parse-failed";

export class PbfReadError extends Error {
  readonly code: PbfReadErrorCode;
  readonly path: string;
  constructor(code: PbfReadErrorCode, path: string, detail: string) {
    super(`PBF ${code} (${path}): ${detail}`);
    this.name = "PbfReadError";
    this.code = code;
    this.path = path;
  }
}

export interface PbfFile {
  readonly path: string;
  readonly bytes: number;
  /** SHA-256 of the file as lowercase hex. Read-only streaming; computed once and cached. */
  sha256(): Promise<string>;
  readPass(options?: ReadPassOptions): PbfPass;
}

/**
 * Validates that `path` is a readable regular file and returns a replayable
 * handle. Throws `PbfReadError` naming the path otherwise, so a CLI can fail
 * before it opens any output file.
 */
export function openPbf(path: string): PbfFile {
  let stats;
  try {
    stats = statSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new PbfReadError("missing", path, "file does not exist");
    throw new PbfReadError("unreadable", path, errorMessage(error));
  }
  if (!stats.isFile()) throw new PbfReadError("not-a-file", path, "path is not a regular file");
  try {
    accessSync(path, constants.R_OK);
  } catch (error) {
    throw new PbfReadError("unreadable", path, errorMessage(error));
  }
  const bytes = stats.size;
  let digest: Promise<string> | null = null;
  return {
    path,
    bytes,
    sha256(): Promise<string> {
      digest ??= hashFile(path);
      return digest;
    },
    readPass(options: ReadPassOptions = {}): PbfPass {
      return createPass(path, bytes, options);
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hashFile(path: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", (error) => reject(new PbfReadError("unreadable", path, errorMessage(error))))
      .on("end", () => resolve(hash.digest("hex")));
  });
}

interface MutableStats {
  bytesRead: number;
  totalBytes: number;
  nodesSeen: number;
  waysSeen: number;
  relationsSeen: number;
  nodesEmitted: number;
  waysEmitted: number;
  relationsEmitted: number;
  elapsedMs: number;
  completed: boolean;
}

/** Shapes produced by osm-pbf-parser-node. The header block has no `type`. */
interface RawElement {
  type?: string;
  id: number;
  lat?: number;
  lon?: number;
  refs?: number[];
  members?: { type: string; ref: number; role: string }[];
  tags?: Record<string, string>;
}

function createPass(path: string, totalBytes: number, options: ReadPassOptions): PbfPass {
  const stats: MutableStats = {
    bytesRead: 0,
    totalBytes,
    nodesSeen: 0,
    waysSeen: 0,
    relationsSeen: 0,
    nodesEmitted: 0,
    waysEmitted: 0,
    relationsEmitted: 0,
    elapsedMs: 0,
    completed: false,
  };
  let started = false;
  return {
    stats,
    [Symbol.asyncIterator](): AsyncIterator<OsmElement> {
      if (started) throw new Error("A PbfPass can be iterated once; call readPass() again to replay the file.");
      started = true;
      return run(path, options, stats);
    },
  };
}

function toPredicate<T extends OsmElement>(
  rule: boolean | ReadonlySet<number> | ElementPredicate<T> | undefined,
): ElementPredicate<T> | null {
  if (rule === undefined || rule === true) return () => true;
  if (rule === false) return null;
  if (typeof rule === "function") return rule;
  return (element) => rule.has(element.id);
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("PBF pass aborted");
  error.name = "AbortError";
  return error;
}

async function* run(path: string, options: ReadPassOptions, stats: MutableStats): AsyncGenerator<OsmElement, void, undefined> {
  const { signal, onProgress } = options;
  if (signal?.aborted) throw abortError(signal);

  const wantNode = toPredicate<OsmNode>(options.filter?.nodes);
  const wantWay = toPredicate<OsmWay>(options.filter?.ways);
  const wantRelation = toPredicate<OsmRelation>(options.filter?.relations);
  const intervalMs = options.progressIntervalMs ?? 5000;
  const startedAt = Date.now();
  let lastProgress = startedAt;

  const source = createReadStream(path);
  const transform = new OSMTransform({
    withTags: {
      node: [...(options.tags?.node ?? [])],
      way: [...(options.tags?.way ?? [])],
      relation: [...(options.tags?.relation ?? [])],
    },
    withInfo: false,
  });
  // `pipeline` forwards read errors to the transform and destroys both streams on failure or early exit.
  pipeline(source, transform, () => undefined);

  const report = (): void => {
    stats.bytesRead = source.bytesRead;
    stats.elapsedMs = Date.now() - startedAt;
    if (onProgress) {
      lastProgress = Date.now();
      onProgress({ ...stats });
    }
  };

  try {
    for await (const chunk of transform as AsyncIterable<unknown[]>) {
      if (signal?.aborted) throw abortError(signal);
      for (const raw of chunk as RawElement[]) {
        switch (raw.type) {
          case "node": {
            stats.nodesSeen++;
            const node = normalizeNode(raw);
            if (wantNode?.(node)) {
              stats.nodesEmitted++;
              yield node;
            }
            break;
          }
          case "way": {
            stats.waysSeen++;
            const way = normalizeWay(raw);
            if (wantWay?.(way)) {
              stats.waysEmitted++;
              yield way;
            }
            break;
          }
          case "relation": {
            stats.relationsSeen++;
            const relation = normalizeRelation(raw);
            if (wantRelation?.(relation)) {
              stats.relationsEmitted++;
              yield relation;
            }
            break;
          }
          default:
            break; // header block
        }
      }
      if (onProgress && Date.now() - lastProgress >= intervalMs) report();
      if (signal?.aborted) throw abortError(signal);
    }
    stats.completed = true;
  } catch (error) {
    if (error instanceof PbfReadError || (error instanceof Error && error.name === "AbortError") || signal?.aborted) throw error;
    throw new PbfReadError("parse-failed", path, errorMessage(error));
  } finally {
    stats.bytesRead = source.bytesRead;
    stats.elapsedMs = Date.now() - startedAt;
    // Releases the file handle on early exit (break, abort, error); a no-op after normal completion.
    transform.destroy();
    source.destroy();
    if (onProgress && stats.completed) onProgress({ ...stats });
  }
}

function normalizeNode(raw: RawElement): OsmNode {
  const node = { type: "node" as const, id: raw.id, lat: raw.lat as number, lon: raw.lon as number };
  return raw.tags ? { ...node, tags: raw.tags } : node;
}

function normalizeWay(raw: RawElement): OsmWay {
  const way = { type: "way" as const, id: raw.id, refs: raw.refs ?? [] };
  return raw.tags ? { ...way, tags: raw.tags } : way;
}

function normalizeRelation(raw: RawElement): OsmRelation {
  const members: OsmRelationMember[] = (raw.members ?? []).map((m) => ({
    type: m.type as OsmMemberType,
    ref: m.ref,
    role: m.role ?? "",
  }));
  const relation = { type: "relation" as const, id: raw.id, members };
  return raw.tags ? { ...relation, tags: raw.tags } : relation;
}
