/**
 * Map selection and its keyboard-accessible equivalents (design.md, "Leaflet
 * map components and layer strategy"; Requirements 3.1, 3.5, 10.5).
 *
 * - Nearest selection from a lat/lon click, using the spatial grid for
 *   intersections and the gauge locations from the viewport index.
 * - Option lists for the origin, destination, and gauge selectors. They list
 *   every audited entity in ascending id order, including ones omitted from
 *   the map for invalid coordinates, so nothing selectable is lost when it
 *   cannot be drawn.
 * - Plain-text summaries of a selected entity. They contain only audited
 *   facts (id, coordinates, component_id, hwm_count, affected_count). Road
 *   names, speed limits, and travel times do not exist in the graph and are
 *   never produced.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import { landmarkLabelOr } from "../data/ashevilleLandmarks";
import { isRenderableCoordinate } from "../data/spatialGrid";
import type { GraphIndexes, HwmId, IntersectionId, IntersectionRecord } from "../data/graphTypes";
import type { ViewportIndex } from "./viewportIndex";

const EARTH_RADIUS_M = 6_371_008.8;

/** Great-circle distance in meters between two valid coordinates. */
export function haversineDistanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** "35.53414, -82.23156", or "coordinates unavailable" when either value is not renderable. */
export function formatCoordinates(lat: unknown, lon: unknown): string {
  if (!isRenderableCoordinate(lat, lon)) return "coordinates unavailable";
  return `${(lat as number).toFixed(5)}, ${(lon as number).toFixed(5)}`;
}

// ---------------------------------------------------------------------------
// Click selection
// ---------------------------------------------------------------------------

export interface NearestSelectionOptions {
  /** Reject a hit farther than this many meters from the click. Default: no limit. */
  readonly maxDistanceM?: number;
}

export interface IntersectionSelection {
  readonly kind: "intersection";
  readonly id: IntersectionId;
  readonly lat: number;
  readonly lon: number;
  /** Great-circle distance from the click to the intersection. */
  readonly distanceM: number;
}

export interface GaugeSelection {
  readonly kind: "gauge";
  readonly hwmId: HwmId;
  /** Linked intersection (null only if the graph has no link for the gauge). */
  readonly intersectionId: IntersectionId | null;
  readonly lat: number;
  readonly lon: number;
  readonly distanceM: number;
}

/**
 * Nearest intersection with a valid coordinate to the click, or null when the
 * click is invalid, the grid is empty, or the hit is beyond `maxDistanceM`.
 */
export function selectNearestIntersection(
  indexes: GraphIndexes,
  lat: number,
  lon: number,
  options: NearestSelectionOptions = {},
): IntersectionSelection | null {
  if (!isRenderableCoordinate(lat, lon)) return null;
  const id = indexes.spatialGrid.nearestIntersectionId(lat, lon);
  if (id === null) return null;
  const node = indexes.intersectionById.get(id);
  if (node === undefined) return null;
  const distanceM = haversineDistanceM(lat, lon, node.lat, node.lon);
  if (options.maxDistanceM !== undefined && distanceM > options.maxDistanceM) return null;
  return { kind: "intersection", id, lat: node.lat, lon: node.lon, distanceM };
}

/**
 * Nearest gauge with a valid location to the click, or null. Gauges sit at
 * their linked intersection, so distance ties resolve to the smaller `hwm_id`.
 * The scan is linear over at most a few hundred gauges.
 */
export function selectNearestGauge(
  index: ViewportIndex,
  lat: number,
  lon: number,
  options: NearestSelectionOptions = {},
): GaugeSelection | null {
  if (!isRenderableCoordinate(lat, lon)) return null;
  const lonScale = Math.max(Math.cos((lat * Math.PI) / 180), 1e-6);
  let best: HwmId | null = null;
  let bestD2 = Infinity;
  // `gaugeHwmIds` is ascending, so a strict `<` keeps the smaller id on ties.
  for (const hwmId of index.gaugeHwmIds) {
    const at = index.gaugeCoordinate(hwmId);
    if (at === null) continue;
    const dy = at.lat - lat;
    const dx = (at.lon - lon) * lonScale;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2;
      best = hwmId;
    }
  }
  if (best === null) return null;
  const at = index.gaugeCoordinate(best) as { lat: number; lon: number };
  const distanceM = haversineDistanceM(lat, lon, at.lat, at.lon);
  if (options.maxDistanceM !== undefined && distanceM > options.maxDistanceM) return null;
  return { kind: "gauge", hwmId: best, intersectionId: index.gaugeIntersectionId(best), lat: at.lat, lon: at.lon, distanceM };
}

// ---------------------------------------------------------------------------
// Chokepoint candidates: keyboard and map-center selection
//
// Map markers, the quick list, the full list, and the map's keyboard controls all resolve a
// candidate to its audited intersection id and call the same `onSelectChokepoint(id)` callback.
// These helpers work over the complete candidate list, so a candidate whose coordinate cannot be
// drawn stays reachable by keyboard and list.
// ---------------------------------------------------------------------------

/** Nearest drawable discovered candidate to a point. */
export interface ChokepointSelection {
  readonly kind: "chokepoint";
  readonly intersectionId: IntersectionId;
  readonly lat: number;
  readonly lon: number;
  readonly distanceM: number;
}

/**
 * Nearest candidate with a valid coordinate to the point, or null when the point is invalid, no
 * candidate is drawable, or the hit is beyond `maxDistanceM`. `candidateIds` is in discovery order,
 * which is canonical: a distance tie keeps the earlier (better ranked) candidate.
 */
export function selectNearestChokepoint(
  index: Pick<ViewportIndex, "intersectionCoordinate">,
  candidateIds: readonly IntersectionId[],
  lat: number,
  lon: number,
  options: NearestSelectionOptions = {},
): ChokepointSelection | null {
  if (!isRenderableCoordinate(lat, lon)) return null;
  const lonScale = Math.max(Math.cos((lat * Math.PI) / 180), 1e-6);
  let best: IntersectionId | null = null;
  let bestAt: { readonly lat: number; readonly lon: number } | null = null;
  let bestD2 = Infinity;
  for (const id of candidateIds) {
    const at = index.intersectionCoordinate(id);
    if (at === null) continue;
    const dy = at.lat - lat;
    const dx = (at.lon - lon) * lonScale;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2;
      best = id;
      bestAt = at;
    }
  }
  if (best === null || bestAt === null) return null;
  const distanceM = haversineDistanceM(lat, lon, bestAt.lat, bestAt.lon);
  if (options.maxDistanceM !== undefined && distanceM > options.maxDistanceM) return null;
  return { kind: "chokepoint", intersectionId: best, lat: bestAt.lat, lon: bestAt.lon, distanceM };
}

export type ChokepointStep = "first" | "next" | "previous";

/**
 * The candidate a keyboard step selects. `items` is the complete list in discovery order (omitted
 * candidates included) and is never re-sorted. From no selection, or a selection that is not in
 * the list, `first` and `next` pick the first candidate and `previous` picks the last. Steps wrap
 * around. Null only for an empty list.
 */
export function stepChokepointSelection(
  items: readonly { readonly intersectionId: IntersectionId }[],
  currentId: IntersectionId | null,
  step: ChokepointStep,
): IntersectionId | null {
  if (items.length === 0) return null;
  const first = items[0] as { readonly intersectionId: IntersectionId };
  const last = items[items.length - 1] as { readonly intersectionId: IntersectionId };
  if (step === "first") return first.intersectionId;
  const at = currentId === null ? -1 : items.findIndex((item) => item.intersectionId === currentId);
  if (at === -1) return step === "next" ? first.intersectionId : last.intersectionId;
  const target = step === "next" ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
  return (items[target] as { readonly intersectionId: IntersectionId }).intersectionId;
}

export interface ChokepointSummaryInput {
  readonly intersectionId: IntersectionId;
  readonly rank: number;
  readonly detachedCount: number;
  /** Plain-language route-aware label, for example `detour` or `route impact unavailable`. */
  readonly labelText: string;
}

export interface ChokepointSummary {
  readonly intersectionId: IntersectionId;
  readonly rank: number;
  readonly lat: number | null;
  readonly lon: number | null;
  readonly coordinates: string;
  /** False when the audited coordinate is not renderable; the candidate stays selectable. */
  readonly onMap: boolean;
  readonly text: string;
}

/** Plain-text summary of a candidate for the map status region. Audited facts only. */
export function summarizeChokepoint(indexes: GraphIndexes, input: ChokepointSummaryInput): ChokepointSummary {
  const node = indexes.intersectionById.get(input.intersectionId);
  const onMap = node !== undefined && isRenderableCoordinate(node.lat, node.lon);
  const coordinates = node === undefined ? "coordinates unavailable" : formatCoordinates(node.lat, node.lon);
  return {
    intersectionId: input.intersectionId,
    rank: input.rank,
    lat: onMap && node !== undefined ? node.lat : null,
    lon: onMap && node !== undefined ? node.lon : null,
    coordinates,
    onMap,
    text: `Chokepoint candidate rank ${input.rank}. ${landmarkLabelOr(input.intersectionId, `Intersection ${input.intersectionId}`)}. Coordinates ${coordinates}. Detaches ${plural(input.detachedCount, "intersection", "intersections")}. Route impact: ${input.labelText}.`,
  };
}

// ---------------------------------------------------------------------------
// Accessible option lists
// ---------------------------------------------------------------------------

/** One entry of an accessible intersection selector (combobox or listbox). */
export interface IntersectionOption {
  /** Stable value for form controls: the decimal id. */
  readonly value: string;
  readonly id: IntersectionId;
  /** Visible and accessible text, e.g. "Intersection 123 (35.53414, -82.23156)". */
  readonly label: string;
  /** Null when the audited coordinate is not renderable; the option stays selectable. */
  readonly lat: number | null;
  readonly lon: number | null;
  /** False for intersections omitted from the map. */
  readonly onMap: boolean;
}

export interface GaugeOption {
  readonly value: string;
  readonly id: HwmId;
  readonly label: string;
  readonly intersectionId: IntersectionId | null;
  readonly lat: number | null;
  readonly lon: number | null;
  readonly onMap: boolean;
}

/** Every audited intersection as an option, ascending by id. */
export function buildIntersectionOptions(indexes: GraphIndexes): readonly IntersectionOption[] {
  const ids = Array.from(indexes.intersectionById.keys()).sort((a, b) => a - b);
  return ids.map((id) => {
    const node = indexes.intersectionById.get(id) as IntersectionRecord;
    const onMap = isRenderableCoordinate(node.lat, node.lon);
    return {
      value: String(id),
      id,
      label: `${landmarkLabelOr(id, `Intersection ${id}`)} (${formatCoordinates(node.lat, node.lon)})`,
      lat: onMap ? node.lat : null,
      lon: onMap ? node.lon : null,
      onMap,
    };
  });
}

/** Every audited gauge as an option, ascending by `hwm_id`, located by its linked intersection. */
export function buildGaugeOptions(indexes: GraphIndexes): readonly GaugeOption[] {
  const ids = Array.from(indexes.gaugeByHwmId.keys()).sort((a, b) => a - b);
  return ids.map((hwmId) => {
    const gauge = indexes.gaugeByHwmId.get(hwmId);
    const intersectionId = indexes.floodIntersectionByHwmId.get(hwmId) ?? null;
    const node = intersectionId === null ? undefined : indexes.intersectionById.get(intersectionId);
    const onMap = node !== undefined && isRenderableCoordinate(node.lat, node.lon);
    const where =
      intersectionId === null
        ? "no linked intersection"
        : `at intersection ${intersectionId}, ${node === undefined ? "coordinates unavailable" : formatCoordinates(node.lat, node.lon)}`;
    return {
      value: String(hwmId),
      id: hwmId,
      label: `Gauge ${hwmId}, affected count ${gauge?.affected_count ?? 0}, ${where}`,
      intersectionId,
      lat: onMap && node !== undefined ? node.lat : null,
      lon: onMap && node !== undefined ? node.lon : null,
      onMap,
    };
  });
}

export interface FilterOptionsSettings {
  /** Maximum options returned. Default 100. */
  readonly limit?: number;
  /** Ids always included when present (for example the current selection), even beyond the limit. */
  readonly pinnedIds?: ReadonlySet<number>;
}

/**
 * Narrows a long option list for a combobox. The query matches any part of the
 * id digits or label, case-insensitively. Output stays in ascending id order.
 */
export function filterOptions<T extends { readonly id: number; readonly label: string }>(
  options: readonly T[],
  query: string,
  settings: FilterOptionsSettings = {},
): readonly T[] {
  const limit = Math.max(0, Math.floor(settings.limit ?? 100));
  const pinned = settings.pinnedIds;
  const needle = query.trim().toLowerCase();
  const picked: T[] = [];
  let free = limit;
  for (const option of options) {
    const isPinned = pinned?.has(option.id) === true;
    const matches = needle === "" || String(option.id).includes(needle) || option.label.toLowerCase().includes(needle);
    if (isPinned) {
      picked.push(option);
    } else if (matches && free > 0) {
      picked.push(option);
      free -= 1;
    }
  }
  return picked;
}

// ---------------------------------------------------------------------------
// Accessible summaries
// ---------------------------------------------------------------------------

export interface IntersectionSummary {
  readonly id: IntersectionId;
  readonly lat: number | null;
  readonly lon: number | null;
  readonly coordinates: string;
  readonly componentId: number;
  readonly hwmCount: number;
  /** Complete sentence-style text for the status region and selection panel. */
  readonly text: string;
}

export interface GaugeSummary {
  readonly hwmId: HwmId;
  readonly affectedCount: number;
  readonly intersectionId: IntersectionId | null;
  readonly lat: number | null;
  readonly lon: number | null;
  readonly coordinates: string;
  readonly componentId: number | null;
  readonly hwmCount: number | null;
  readonly text: string;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Summary of an intersection, or null when the id is not in the graph. */
export function summarizeIntersection(indexes: GraphIndexes, id: IntersectionId): IntersectionSummary | null {
  const node = indexes.intersectionById.get(id);
  if (node === undefined) return null;
  const valid = isRenderableCoordinate(node.lat, node.lon);
  const coordinates = formatCoordinates(node.lat, node.lon);
  return {
    id,
    lat: valid ? node.lat : null,
    lon: valid ? node.lon : null,
    coordinates,
    componentId: node.component_id,
    hwmCount: node.hwm_count,
    text: `${landmarkLabelOr(id, `Intersection ${id}`)}. Coordinates ${coordinates}. Component ${node.component_id}. ${plural(node.hwm_count, "high water mark", "high water marks")}.`,
  };
}

/** Summary of a gauge and its linked intersection, or null when the gauge is not in the graph. */
export function summarizeGauge(indexes: GraphIndexes, hwmId: HwmId): GaugeSummary | null {
  const gauge = indexes.gaugeByHwmId.get(hwmId);
  if (gauge === undefined) return null;
  const intersectionId = indexes.floodIntersectionByHwmId.get(hwmId) ?? null;
  const node = intersectionId === null ? undefined : indexes.intersectionById.get(intersectionId);
  const valid = node !== undefined && isRenderableCoordinate(node.lat, node.lon);
  const coordinates = node === undefined ? "coordinates unavailable" : formatCoordinates(node.lat, node.lon);
  const linked =
    intersectionId === null
      ? "No linked intersection."
      : `Linked ${landmarkLabelOr(intersectionId, `intersection ${intersectionId}`)}. Coordinates ${coordinates}. Component ${node?.component_id ?? "unknown"}. ${plural(node?.hwm_count ?? 0, "high water mark", "high water marks")}.`;
  return {
    hwmId,
    affectedCount: gauge.affected_count,
    intersectionId,
    lat: valid && node !== undefined ? node.lat : null,
    lon: valid && node !== undefined ? node.lon : null,
    coordinates,
    componentId: node?.component_id ?? null,
    hwmCount: node?.hwm_count ?? null,
    text: `Flood gauge ${hwmId}. Affected count ${gauge.affected_count}. ${linked}`,
  };
}
