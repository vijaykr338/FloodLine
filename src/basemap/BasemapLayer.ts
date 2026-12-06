/**
 * Leaflet grid layer that draws the offline OSM basemap onto canvas tiles.
 *
 * - Pure vector drawing from `BasemapData`; no network requests.
 * - A coarse grid index maps map cells to polylines, so a tile only tests the
 *   polylines near it.
 * - Road classes appear progressively with zoom to keep tiles cheap.
 * - Tiles are drawn on a later task so they never delay the graph render.
 * - Decorative and `aria-hidden`: the basemap carries no information that the
 *   accessible lists do not provide.
 */
import * as L from "leaflet";

import { BASEMAP_ROAD_CLASSES, type BasemapRoadClass } from "./basemapTypes";
import type { BasemapData, BasemapPolyline } from "./basemapSource";

/** Lowest map zoom at which a road class is drawn. */
const ROAD_MIN_ZOOM: Readonly<Record<BasemapRoadClass, number>> = {
  motorway: 0,
  primary: 0,
  secondary: 11,
  tertiary: 12.5,
  minor: 13.5,
};

/** Muted colours: context only, well below the graph overlay in contrast. */
export const BASEMAP_COLORS = Object.freeze({
  land: "#0e1520",
  water: "#16324a",
  waterway: "#1d4262",
  railway: "#3a4658",
  road: Object.freeze({
    motorway: "#4a5b73",
    primary: "#415167",
    secondary: "#38475b",
    tertiary: "#304053",
    minor: "#273546",
  } satisfies Record<BasemapRoadClass, string>),
});

const ROAD_WEIGHT: Readonly<Record<BasemapRoadClass, number>> = { motorway: 3, primary: 2.5, secondary: 2, tertiary: 1.5, minor: 1 };
/** Index cell size in integer coordinate units (0.02 degrees). */
const CELL = 2000;

function cellKey(latCell: number, lonCell: number): number {
  return latCell * 100003 + lonCell;
}

class GridIndex {
  private readonly cells = new Map<number, number[]>();

  constructor(private readonly lines: readonly BasemapPolyline[]) {
    lines.forEach((line, i) => {
      const a = Math.floor(line.minLat / CELL);
      const b = Math.floor(line.maxLat / CELL);
      const c = Math.floor(line.minLon / CELL);
      const d = Math.floor(line.maxLon / CELL);
      for (let la = a; la <= b; la++) {
        for (let lo = c; lo <= d; lo++) {
          const key = cellKey(la, lo);
          const list = this.cells.get(key);
          if (list === undefined) this.cells.set(key, [i]);
          else list.push(i);
        }
      }
    });
  }

  /** Polylines whose cells overlap the box; each polyline once. */
  query(minLat: number, maxLat: number, minLon: number, maxLon: number): BasemapPolyline[] {
    const seen = new Set<number>();
    const out: BasemapPolyline[] = [];
    for (let la = Math.floor(minLat / CELL); la <= Math.floor(maxLat / CELL); la++) {
      for (let lo = Math.floor(minLon / CELL); lo <= Math.floor(maxLon / CELL); lo++) {
        const list = this.cells.get(cellKey(la, lo));
        if (list === undefined) continue;
        for (const i of list) {
          if (seen.has(i)) continue;
          seen.add(i);
          const line = this.lines[i] as BasemapPolyline;
          if (line.maxLat < minLat || line.minLat > maxLat || line.maxLon < minLon || line.minLon > maxLon) continue;
          out.push(line);
        }
      }
    }
    return out;
  }
}

export class BasemapLayer extends L.GridLayer {
  private readonly water: GridIndex;
  private readonly waterways: GridIndex;
  private readonly railways: GridIndex;
  private readonly roads: Record<BasemapRoadClass, GridIndex>;
  private readonly scale: number;
  /** Number of tiles drawn since creation (published for tests). */
  drawnTiles = 0;

  constructor(private readonly data: BasemapData, options: L.GridLayerOptions = {}) {
    super({ tileSize: 256, updateWhenIdle: true, keepBuffer: 1, className: "flood-basemap-layer", ...options });
    this.scale = data.scale;
    this.water = new GridIndex(data.water);
    this.waterways = new GridIndex(data.waterways);
    this.railways = new GridIndex(data.railways);
    this.roads = {
      motorway: new GridIndex(data.roads.motorway),
      primary: new GridIndex(data.roads.primary),
      secondary: new GridIndex(data.roads.secondary),
      tertiary: new GridIndex(data.roads.tertiary),
      minor: new GridIndex(data.roads.minor),
    };
  }

  get attributionText(): string {
    return this.data.attribution;
  }

  protected override createTile(coords: L.Coords, done: L.DoneCallback): HTMLElement {
    const tile = L.DomUtil.create("canvas", "flood-basemap-tile") as HTMLCanvasElement;
    tile.setAttribute("aria-hidden", "true");
    const size = this.getTileSize();
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    tile.width = size.x * ratio;
    tile.height = size.y * ratio;
    tile.style.width = `${size.x}px`;
    tile.style.height = `${size.y}px`;
    // Draw after the current frame so panning and graph rendering are never blocked by tile work.
    window.setTimeout(() => {
      try {
        this.drawTile(tile, coords, size.x, ratio);
        this.drawnTiles++;
        done(undefined, tile);
      } catch (error) {
        done(error as Error, tile);
      }
    }, 0);
    return tile;
  }

  private drawTile(tile: HTMLCanvasElement, coords: L.Coords, size: number, ratio: number): void {
    const ctx = tile.getContext("2d");
    const map = (this as unknown as { _map?: L.Map })._map;
    if (ctx === null || map === undefined) return;
    ctx.scale(ratio, ratio);
    const zoom = coords.z;
    const origin = L.point(coords.x * size, coords.y * size);
    const nw = map.unproject(origin, zoom);
    const se = map.unproject(origin.add([size, size]), zoom);
    const pad = 4; // pixels, so strokes at the tile edge join up.
    const padLat = ((nw.lat - se.lat) / size) * pad;
    const padLon = ((se.lng - nw.lng) / size) * pad;
    const s = this.scale;
    const minLat = Math.floor((se.lat - padLat) * s);
    const maxLat = Math.ceil((nw.lat + padLat) * s);
    const minLon = Math.floor((nw.lng - padLon) * s);
    const maxLon = Math.ceil((se.lng + padLon) * s);

    const project = (latI: number, lonI: number): [number, number] => {
      const p = map.project(L.latLng(latI / s, lonI / s), zoom);
      return [p.x - origin.x, p.y - origin.y];
    };

    const strokeLines = (lines: readonly BasemapPolyline[], color: string, weight: number): void => {
      if (lines.length === 0) return;
      ctx.beginPath();
      for (const line of lines) {
        const pts = line.points;
        const [x0, y0] = project(pts[0] as number, pts[1] as number);
        ctx.moveTo(x0, y0);
        for (let i = 2; i < pts.length; i += 2) {
          const [x, y] = project(pts[i] as number, pts[i + 1] as number);
          ctx.lineTo(x, y);
        }
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = weight;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.stroke();
    };

    // Water fills first.
    const waterLines = this.water.query(minLat, maxLat, minLon, maxLon);
    if (waterLines.length > 0) {
      ctx.beginPath();
      for (const line of waterLines) {
        const pts = line.points;
        const [x0, y0] = project(pts[0] as number, pts[1] as number);
        ctx.moveTo(x0, y0);
        for (let i = 2; i < pts.length; i += 2) {
          const [x, y] = project(pts[i] as number, pts[i + 1] as number);
          ctx.lineTo(x, y);
        }
        ctx.closePath();
      }
      ctx.fillStyle = BASEMAP_COLORS.water;
      ctx.fill();
    }
    strokeLines(this.waterways.query(minLat, maxLat, minLon, maxLon), BASEMAP_COLORS.waterway, zoom >= 13 ? 2 : 1.5);
    if (zoom >= 11) strokeLines(this.railways.query(minLat, maxLat, minLon, maxLon), BASEMAP_COLORS.railway, 1);

    // Narrow roads first so wider ones sit on top.
    for (const cls of [...BASEMAP_ROAD_CLASSES].reverse()) {
      if (zoom < ROAD_MIN_ZOOM[cls]) continue;
      strokeLines(this.roads[cls].query(minLat, maxLat, minLon, maxLon), BASEMAP_COLORS.road[cls], ROAD_WEIGHT[cls]);
    }
  }
}
