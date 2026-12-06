/**
 * CLI behind `npm run build:basemap` (v2): builds the detailed offline basemap
 * from `north-carolina-261201.osm.pbf`.
 *
 * Outputs, written atomically with the manifest last:
 *   public/osm-overview.json              always loaded, zooms 8-12
 *   public/osm-detail/<chunkKey>.json     one per 0.05 degree cell, zooms 13-18
 *   public/osm-presentation.manifest.json basemap files only
 *
 * Road shapes and street names have their own manifest, written by
 * `npm run build:road-geometry`; this script never touches it. The v1 file
 * `public/osm-basemap.json` stays in place as the fallback. The PBF, the graph
 * records and `graph-compact.rl` are only read.
 *
 * A missing or unreadable PBF is detected before any output is opened: the
 * script prints the path and exits with code 1, leaving existing outputs
 * unchanged. The build itself lives in `scripts/osm/basemapBuild.ts`
 * (`runBasemapBuild`), which tests and other scripts can import.
 *
 * Usage: `tsx scripts/buildOsmBasemap.ts [--pbf <file>] [--public <dir>]`
 * Map data (c) OpenStreetMap contributors, ODbL 1.0.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BasemapBuildError,
  runBasemapBuild,
  type BasemapBuildResult,
  type BasemapBuildRunOptions,
} from "./osm/basemapBuild.ts";
import { SOURCE_PBF_FILE_NAME } from "./osm/basemapEncoder.ts";
import { PbfReadError, openPbf } from "./osm/pbfReader.ts";

export { runBasemapBuild } from "./osm/basemapBuild.ts";
export type { BasemapBuildResult, BasemapBuildRunOptions } from "./osm/basemapBuild.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface PbfBasemapBuildOptions extends Omit<BasemapBuildRunOptions, "source" | "publicDir"> {
  /** Default: `<repo>/north-carolina-261201.osm.pbf`. */
  readonly pbfPath?: string;
  /** Default: `<repo>/public`. */
  readonly publicDir?: string;
}

/**
 * Opens the PBF (throws `PbfReadError` naming the path when it is missing or
 * unreadable, before any output is opened) and runs `runBasemapBuild`.
 */
export async function runBasemapBuildFromPbf(options: PbfBasemapBuildOptions = {}): Promise<BasemapBuildResult> {
  const { pbfPath = path.join(ROOT, SOURCE_PBF_FILE_NAME), publicDir = path.join(ROOT, "public"), ...rest } = options;
  const source = openPbf(path.resolve(pbfPath));
  return runBasemapBuild({ ...rest, source, publicDir });
}

interface CliArguments {
  readonly pbfPath?: string;
  readonly publicDir?: string;
}

function parseArguments(argv: readonly string[]): CliArguments {
  const out: { pbfPath?: string; publicDir?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if ((flag === "--pbf" || flag === "--public") && value !== undefined && !value.startsWith("--")) {
      if (flag === "--pbf") out.pbfPath = value;
      else out.publicDir = value;
      i++;
    } else {
      throw new BasemapBuildError(`Unknown or incomplete argument "${String(flag)}". Usage: [--pbf <file>] [--public <dir>]`);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  await runBasemapBuildFromPbf({ ...args, log: (message) => console.log(message) });
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isEntryPoint()) {
  main().catch((error: unknown) => {
    if (error instanceof PbfReadError) {
      console.error(`[basemap] source PBF is missing or unreadable: ${error.path}`);
      console.error(`[basemap] ${error.message}`);
      console.error("[basemap] no output file was opened; existing outputs are unchanged");
    } else {
      console.error(`[basemap] failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    process.exitCode = 1;
  });
}
