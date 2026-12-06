/**
 * The 0.05-degree `Chunk_Grid` shared by basemap detail chunks and road
 * geometry chunks.
 *
 * The grid covers `GRAPH_CONTRACT.coordinateBounds` expanded by 0.02 degrees on
 * every side. Row 0 is the southernmost row and column 0 the westernmost column.
 * Every function returns keys in ascending (row, column) order, so the output
 * is deterministic.
 *
 * Pure module: no React, Leaflet, browser or Node imports.
 */
import { GRAPH_CONTRACT } from "../data/graphContract";
import type { CoordinateBounds } from "../data/graphTypes";

export const CHUNK_CELL_SIZE_DEGREES = 0.05;
export const CHUNK_GRID_MARGIN_DEGREES = 0.02;

export interface ChunkGrid {
  readonly cellSizeDegrees: number;
  readonly originLat: number;
  readonly originLon: number;
  readonly rows: number;
  readonly columns: number;
}

export interface ChunkCell {
  readonly row: number;
  readonly col: number;
}

/** Guards `ceil` against a span that is an exact multiple of the cell size plus float noise. */
const CEIL_EPSILON = 1e-9;

export function createChunkGrid(
  bounds: CoordinateBounds,
  marginDegrees: number = CHUNK_GRID_MARGIN_DEGREES,
  cellSizeDegrees: number = CHUNK_CELL_SIZE_DEGREES,
): ChunkGrid {
  const originLat = bounds.minLat - marginDegrees;
  const originLon = bounds.minLon - marginDegrees;
  const latSpan = bounds.maxLat + marginDegrees - originLat;
  const lonSpan = bounds.maxLon + marginDegrees - originLon;
  return Object.freeze({
    cellSizeDegrees,
    originLat,
    originLon,
    rows: Math.max(1, Math.ceil(latSpan / cellSizeDegrees - CEIL_EPSILON)),
    columns: Math.max(1, Math.ceil(lonSpan / cellSizeDegrees - CEIL_EPSILON)),
  });
}

/** The production grid over the audited graph bounds. */
export const CHUNK_GRID: ChunkGrid = createChunkGrid(GRAPH_CONTRACT.coordinateBounds);

const KEY_PATTERN = /^r(\d{3,})c(\d{3,})$/;

/** Stable, lexicographically sortable key, e.g. `r002c010`. Also the detail/geometry file stem. */
export function chunkKeyFor(row: number, col: number): string {
  return `r${String(row).padStart(3, "0")}c${String(col).padStart(3, "0")}`;
}

/** Inverse of `chunkKeyFor`; null for any other string. */
export function parseChunkKey(key: string): ChunkCell | null {
  const match = KEY_PATTERN.exec(key);
  if (match === null) return null;
  return { row: Number(match[1]), col: Number(match[2]) };
}

/** Whether `key` names a cell inside `grid`. */
export function isChunkKeyInGrid(key: string, grid: ChunkGrid = CHUNK_GRID): boolean {
  const cell = parseChunkKey(key);
  return cell !== null && cell.row < grid.rows && cell.col < grid.columns && chunkKeyFor(cell.row, cell.col) === key;
}

/** Geographic extent of one cell. */
export function chunkCellBounds(row: number, col: number, grid: ChunkGrid = CHUNK_GRID): CoordinateBounds {
  const size = grid.cellSizeDegrees;
  return {
    minLat: grid.originLat + row * size,
    maxLat: grid.originLat + (row + 1) * size,
    minLon: grid.originLon + col * size,
    maxLon: grid.originLon + (col + 1) * size,
  };
}

function isFiniteBounds(bounds: CoordinateBounds): boolean {
  return (
    Number.isFinite(bounds.minLat) &&
    Number.isFinite(bounds.maxLat) &&
    Number.isFinite(bounds.minLon) &&
    Number.isFinite(bounds.maxLon) &&
    bounds.minLat <= bounds.maxLat &&
    bounds.minLon <= bounds.maxLon
  );
}

/**
 * Keys of every cell whose closed extent intersects `box`, widened by
 * `marginCells` whole cells on each side, clamped to the grid. Empty when the
 * box is invalid or lies wholly outside the widened grid.
 */
export function chunksIntersectingBox(
  box: CoordinateBounds,
  marginCells: number = 0,
  grid: ChunkGrid = CHUNK_GRID,
): readonly string[] {
  if (!isFiniteBounds(box)) return [];
  const size = grid.cellSizeDegrees;
  const rowLo = Math.floor((box.minLat - grid.originLat) / size) - marginCells;
  const rowHi = Math.floor((box.maxLat - grid.originLat) / size) + marginCells;
  const colLo = Math.floor((box.minLon - grid.originLon) / size) - marginCells;
  const colHi = Math.floor((box.maxLon - grid.originLon) / size) + marginCells;

  const firstRow = Math.max(0, rowLo);
  const lastRow = Math.min(grid.rows - 1, rowHi);
  const firstCol = Math.max(0, colLo);
  const lastCol = Math.min(grid.columns - 1, colHi);

  const keys: string[] = [];
  for (let row = firstRow; row <= lastRow; row += 1) {
    for (let col = firstCol; col <= lastCol; col += 1) keys.push(chunkKeyFor(row, col));
  }
  return keys;
}

/** Grows `bounds` by `fraction` of each side's span (0.25 = the 25 percent request padding). */
export function padChunkBounds(bounds: CoordinateBounds, fraction: number): CoordinateBounds {
  const dLat = (bounds.maxLat - bounds.minLat) * fraction;
  const dLon = (bounds.maxLon - bounds.minLon) * fraction;
  return {
    minLat: bounds.minLat - dLat,
    maxLat: bounds.maxLat + dLat,
    minLon: bounds.minLon - dLon,
    maxLon: bounds.maxLon + dLon,
  };
}

/** Cells to request for a viewport: the viewport padded by `paddingFraction`, then intersected with the grid. */
export function chunksForBounds(
  bounds: CoordinateBounds,
  paddingFraction: number = 0,
  grid: ChunkGrid = CHUNK_GRID,
): readonly string[] {
  if (!isFiniteBounds(bounds)) return [];
  return chunksIntersectingBox(padChunkBounds(bounds, paddingFraction), 0, grid);
}
