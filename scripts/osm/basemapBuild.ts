/**
 * Build core of the v2 basemap CLI (requirements 4.1, 4.2, 4.4, 4.5, 4.6, 1.4).
 *
 * `runBasemapBuild(options)` wires the collector, the multipolygon assembly
 * (inside the collector), the encoder and the atomic writer:
 *
 *   1. read the graph hashes from `public/graph-compact.manifest.json`
 *      (read-only; the records file is re-hashed against the manifest),
 *   2. hash the source PBF (read-only),
 *   3. `collectFeatures` over the source,
 *   4. `buildBasemap`,
 *   5. write `osm-detail/<chunkKey>.json` and `osm-overview.json` atomically,
 *      then `osm-presentation.manifest.json` last,
 *   6. remove detail chunk files of cells that are no longer produced.
 *
 * Nothing is opened for writing before step 5, so a missing or unreadable PBF
 * (rejected by `openPbf` before this function is called), a bad graph
 * manifest, or a failure while collecting leaves every existing output
 * unchanged. Stale removal touches only `osm-detail/r<row>c<col>.json` files
 * and runs after the manifest is in place.
 *
 * The module has no import of the PBF reader, so it also type-checks under the
 * app tsconfig and tests can feed it an in-memory source (`memorySource`).
 * The PBF, the graph records and `graph-compact.rl` are never opened for
 * writing. `public/osm-basemap.json` (the v1 fallback) is never touched.
 */
import { createHash } from "node:crypto";
import { readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import type { CoordinateBounds } from "../../src/data/graphTypes.ts";
import type { OSMAssetManifest } from "../../src/geometry/presentationTypes.ts";
import { writeFilesAtomic } from "./atomicWrite.ts";
import {
  DETAIL_DIRECTORY,
  MANIFEST_FILE_NAME,
  buildBasemap,
  type BasemapBuildStats,
} from "./basemapEncoder.ts";
import { collectFeatures, type CollectionStats, type OsmSource } from "./featureCollector.ts";

export const GRAPH_MANIFEST_FILE_NAME = "graph-compact.manifest.json";

/** An opened source: replayable elements plus the facts the manifest records. */
export interface BasemapSource extends OsmSource {
  /** Displayed in logs only. */
  readonly path: string;
  readonly bytes: number;
  /** SHA-256 of the source file as lowercase hex. */
  sha256(): Promise<string>;
}

export interface GraphProvenance {
  readonly sourceSha256: string;
  readonly recordsSha256: string;
}

export interface BasemapBuildRunOptions {
  readonly source: BasemapSource;
  /** Output root, normally `<repo>/public`. */
  readonly publicDir: string;
  /** Default: `<publicDir>/graph-compact.manifest.json`. Ignored when `graph` is given. */
  readonly graphManifestPath?: string;
  /** Explicit graph hashes; skips reading the graph manifest (used by fixtures). */
  readonly graph?: GraphProvenance;
  /** Graph coordinate bounds. Default: `GRAPH_CONTRACT.coordinateBounds`. */
  readonly bounds?: CoordinateBounds;
  readonly notes?: readonly string[];
  /** Receives one line per log message. Default: no output. */
  readonly log?: (message: string) => void;
}

export interface BasemapBuildResult {
  readonly manifest: OSMAssetManifest;
  readonly buildStats: BasemapBuildStats;
  readonly collectionStats: CollectionStats;
  /** Absolute paths in write order (the manifest is last). */
  readonly writtenFiles: readonly string[];
  /** Absolute paths of removed stale detail chunk files. */
  readonly removedStaleFiles: readonly string[];
}

export class BasemapBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BasemapBuildError";
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const DETAIL_FILE_PATTERN = /^r\d{3,}c\d{3,}\.json$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads `sourceSha256` and the records hash from the graph manifest and checks
 * that the records file next to it has the recorded size and SHA-256.
 */
export async function readGraphProvenance(manifestPath: string): Promise<GraphProvenance> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    throw new BasemapBuildError(
      `Cannot read the graph manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(manifest) || typeof manifest["sourceSha256"] !== "string" || !SHA256_HEX.test(manifest["sourceSha256"])) {
    throw new BasemapBuildError(`${manifestPath}: sourceSha256 is missing or not a lowercase SHA-256`);
  }
  const records = manifest["records"];
  if (
    !isRecord(records) ||
    typeof records["file"] !== "string" ||
    typeof records["sha256"] !== "string" ||
    !SHA256_HEX.test(records["sha256"]) ||
    typeof records["bytes"] !== "number"
  ) {
    throw new BasemapBuildError(`${manifestPath}: records.file, records.sha256 or records.bytes is missing or invalid`);
  }
  const recordsPath = path.join(path.dirname(manifestPath), path.basename(records["file"]));
  let bytes: Buffer;
  try {
    bytes = await readFile(recordsPath);
  } catch (error) {
    throw new BasemapBuildError(
      `Cannot read the graph records ${recordsPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (bytes.length !== records["bytes"] || actual !== records["sha256"]) {
    throw new BasemapBuildError(
      `${recordsPath} does not match ${manifestPath} (bytes ${bytes.length} vs ${String(records["bytes"])}, ` +
        `sha256 ${actual.slice(0, 12)}... vs ${records["sha256"].slice(0, 12)}...)`,
    );
  }
  return { sourceSha256: manifest["sourceSha256"], recordsSha256: records["sha256"] };
}

/** Deletes `osm-detail/r<row>c<col>.json` files that are not in `keep`. Returns the removed paths. */
async function removeStaleDetailFiles(publicDir: string, keep: ReadonlySet<string>): Promise<string[]> {
  const directory = path.join(publicDir, DETAIL_DIRECTORY);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const removed: string[] = [];
  for (const name of names.sort()) {
    if (!DETAIL_FILE_PATTERN.test(name) || keep.has(`${DETAIL_DIRECTORY}/${name}`)) continue;
    const target = path.join(directory, name);
    await rm(target, { force: true });
    removed.push(target);
  }
  return removed;
}

function formatBounds(b: CoordinateBounds | null): string {
  return b === null
    ? "none"
    : `lat ${b.minLat.toFixed(5)}..${b.maxLat.toFixed(5)}, lon ${b.minLon.toFixed(5)}..${b.maxLon.toFixed(5)}`;
}

/** Runs the whole build and writes the outputs. See the module header for the order of operations. */
export async function runBasemapBuild(options: BasemapBuildRunOptions): Promise<BasemapBuildResult> {
  const log = options.log ?? (() => undefined);
  const { source, publicDir } = options;
  const started = Date.now();

  const graph =
    options.graph ??
    (await readGraphProvenance(options.graphManifestPath ?? path.join(publicDir, GRAPH_MANIFEST_FILE_NAME)));
  log(`[basemap] graph source ${graph.sourceSha256.slice(0, 12)}..., records ${graph.recordsSha256.slice(0, 12)}...`);

  log(`[basemap] reading ${source.path} (${(source.bytes / 1e6).toFixed(1)} MB)`);
  const sha256 = await source.sha256();
  const collected = await collectFeatures(source, {
    ...(options.bounds !== undefined ? { bounds: options.bounds } : {}),
    log,
  });
  const stats = collected.stats;

  log(`[basemap] passes: ${stats.passes} (replays ${stats.replayPasses})`);
  log(
    `[basemap] retained: ${stats.nodesRetained} nodes inside the bounds (+${stats.outsideNodesRetained} ring nodes outside), ` +
      `${stats.waysRetained} ways, ${stats.relationsRetained} relations (${stats.relationsTouched} touching the bounds)`,
  );
  log(
    `[basemap] missing relation members: ${stats.missingRelationMembers}; omitted multipolygon relations: ` +
      `${collected.multipolygons.relationsOmitted}`,
  );
  log(`[basemap] graph bounds: ${formatBounds(collected.graphBounds)}`);
  log(`[basemap] expanded bounds: ${formatBounds(collected.bounds)}`);
  log(`[basemap] OSM observed node bounds: ${formatBounds(stats.observedNodeBounds)}`);

  const build = buildBasemap(collected, {
    source: { bytes: source.bytes, sha256 },
    graph,
    ...(options.notes !== undefined ? { notes: options.notes } : {}),
  });
  log(
    `[basemap] encoded ${build.stats.overviewFeatures} overview features, ${build.stats.detailChunks} detail chunks ` +
      `(${build.stats.uniqueDetailFeatures} unique features, ${build.stats.detailFeatureCopies} copies, ` +
      `${build.stats.unplacedFeatures} unplaced)`,
  );

  // First output access: everything above only read.
  const writtenFiles = await writeFilesAtomic(publicDir, build.files, MANIFEST_FILE_NAME);
  const removedStaleFiles = await removeStaleDetailFiles(publicDir, new Set(build.files.keys()));
  for (const removed of removedStaleFiles) log(`[basemap] removed stale detail chunk ${removed}`);

  log(`[basemap] feature counts by class ${JSON.stringify(build.manifest.totals.byClass)}`);
  let totalBytes = 0;
  for (const bytes of build.files.values()) totalBytes += bytes.length;
  log(
    `[basemap] wrote ${writtenFiles.length} files (${(totalBytes / 1e6).toFixed(2)} MB) to ${publicDir} ` +
      `in ${((Date.now() - started) / 1000).toFixed(1)} s`,
  );

  return {
    manifest: build.manifest,
    buildStats: build.stats,
    collectionStats: stats,
    writtenFiles,
    removedStaleFiles,
  };
}
