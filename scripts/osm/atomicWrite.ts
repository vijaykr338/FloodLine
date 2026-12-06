/**
 * Atomic file output for the OSM asset builders (requirement 4.4).
 *
 * Every file is written to `<file>.tmp-<pid>-<sequence>` in the destination
 * directory, flushed to disk and closed, then renamed over its final name. A
 * reader therefore sees either the previous complete file or the new complete
 * file, never a partial one, and a failed write leaves the final file
 * untouched and the temporary file removed.
 *
 * `writeFilesAtomic` writes a batch and always writes one named file (the
 * manifest) last, so an interrupted build never leaves a manifest that points
 * at files that were not written yet. The road geometry builder reuses this
 * module for its own outputs.
 *
 * Node only. The pure encoders never import this module.
 */
import { mkdir, open, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

let tempSequence = 0;

/** Temporary sibling name `<finalPath>.tmp-<pid>-<sequence>`; the sequence is unique per process. */
export function tempPathFor(finalPath: string): string {
  tempSequence += 1;
  return `${finalPath}.tmp-${process.pid}-${tempSequence}`;
}

/** Writes `data` to a temporary sibling, flushes it, then renames it to `finalPath`. */
export async function writeFileAtomic(finalPath: string, data: Uint8Array | string): Promise<void> {
  await mkdir(path.dirname(finalPath), { recursive: true });
  const tempPath = tempPathFor(finalPath);
  let handle: FileHandle | undefined;
  try {
    handle = await open(tempPath, "w");
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, finalPath);
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** A relative path made of non-empty segments, none of which is `.` or `..`, using `/` separators. */
function isSafeRelativePath(name: string): boolean {
  if (name === "" || name.startsWith("/") || name.includes("\\") || /^[A-Za-z]:/.test(name)) return false;
  return name.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * Writes every file of `files` under `rootDir` (names use `/` separators) in
 * map iteration order, except `lastFile`, which is written after all others.
 * Returns the absolute paths in write order. Throws before writing anything
 * when a name is unsafe or `lastFile` is not in the map.
 */
export async function writeFilesAtomic(
  rootDir: string,
  files: ReadonlyMap<string, Uint8Array>,
  lastFile?: string,
): Promise<string[]> {
  for (const name of files.keys()) {
    if (!isSafeRelativePath(name)) throw new RangeError(`writeFilesAtomic: unsafe file name "${name}"`);
  }
  if (lastFile !== undefined && !files.has(lastFile)) {
    throw new RangeError(`writeFilesAtomic: last file "${lastFile}" is not in the file set`);
  }
  const order = [...files.keys()].filter((name) => name !== lastFile);
  if (lastFile !== undefined) order.push(lastFile);
  const written: string[] = [];
  for (const name of order) {
    const target = path.join(rootDir, ...name.split("/"));
    await writeFileAtomic(target, files.get(name)!);
    written.push(target);
  }
  return written;
}
