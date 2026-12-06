/**
 * Draw descriptors for the map: panes, styles, legend, routes, and markers
 * (design.md, "Leaflet map components and layer strategy"; Requirements 3.1,
 * 3.5, 10.5).
 *
 * This module turns scenario and route data into plain objects. The Leaflet
 * adapter (`leafletController.ts`) turns those objects into layers; nothing
 * here touches Leaflet, React, or the DOM.
 *
 * Status is never conveyed by color alone. Each status has its own line
 * weight and dash pattern, a text label, and a legend swatch pattern, so the
 * map stays readable without color perception (Requirement 10.5):
 *
 * The palette is tuned for the light CARTO Voyager basemap:
 *
 * | status    | color                      | weight | pattern                 |
 * |-----------|----------------------------|--------|-------------------------|
 * | dry       | rgba(100,116,139,0.18)     | 1      | solid, only with the mesh |
 * | frontier  | #d97706 (amber)            | 3      | dashed (8 6)            |
 * | submerged | #dc2626 (crimson)          | 4      | solid                   |
 *
 * Dry roads are the graph mesh. The map leaves them out unless "Show Graph Mesh" is on, so the street
 * map stays readable. Flooded intersections get a translucent floodwater halo instead of a marker.
 *
 * Roads are straight two-point polylines between valid endpoint coordinates.
 * Anything with an invalid coordinate is left out and counted elsewhere
 * (`viewportIndex.ts`, Requirement 3.5).
 *
 * FloodLine stress and discovery (`stressPane`, `discoveryPane`): disabled
 * intersections (square with a cross), excluded incident roads (cross-hatched
 * dashed line over the ordinary road, which keeps its own flood status), and
 * ranked chokepoint candidates (diamond, ring dash pattern per route-aware
 * label). Invalid-coordinate items lose only their descriptor; the `entries`
 * of each build keep them for list and keyboard models.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphIndexes, HwmId, IntersectionId, RoadStatus } from "../data/graphTypes";
import type { RouteKind, RouteResult } from "../analysis/analysisTypes";
import type { RouteAwareImpactLabel } from "../analysis/routeImpact";
import { landmarkLabelOr } from "../data/ashevilleLandmarks";
import type { ScenarioOverlay } from "../scenario/scenarioTypes";
import { formatCoordinates } from "./mapSelection";
import type { LatLon, ViewportIndex } from "./viewportIndex";

// ---------------------------------------------------------------------------
// Panes
// ---------------------------------------------------------------------------

export type MapPaneName =
  | "basePane"
  | "roadsPane"
  | "frontierPane"
  | "floodPane"
  | "intersectionPane"
  | "gaugePane"
  | "stressPane"
  | "discoveryPane"
  | "selectionPane";

/** Draw order, bottom to top. Leaflet's built-in panes use z-index 200 (tiles) through 700 (popups). */
export const MAP_PANES: readonly MapPaneName[] = Object.freeze([
  "basePane",
  "roadsPane",
  "frontierPane",
  "floodPane",
  "intersectionPane",
  "gaugePane",
  "stressPane",
  "discoveryPane",
  "selectionPane",
]);

/** z-index per pane: above tiles, below Leaflet's marker/tooltip/popup panes (600+). */
export const MAP_PANE_Z_INDEX: Readonly<Record<MapPaneName, number>> = Object.freeze({
  basePane: 200,
  roadsPane: 410,
  frontierPane: 420,
  floodPane: 430,
  intersectionPane: 440,
  gaugePane: 450,
  /** Disabled intersections and excluded incident-road cues: above flood roads and gauges, below candidates. */
  stressPane: 452,
  /** Discovered chokepoint candidates: above stress cues, below selection markers. */
  discoveryPane: 456,
  selectionPane: 460,
});

/** Pane that draws roads of each scenario status. */
export const ROAD_STATUS_PANE: Readonly<Record<RoadStatus, MapPaneName>> = Object.freeze({
  dry: "roadsPane",
  frontier: "frontierPane",
  submerged: "floodPane",
});

// ---------------------------------------------------------------------------
// Color tokens (mirror src/styles/tokens.css)
// ---------------------------------------------------------------------------

export const MAP_COLORS = Object.freeze({
  /** Legend swatch for the dry graph mesh (the mesh itself is drawn with `MESH_STROKE`). */
  dry: "#64748b",
  frontier: "#d97706",
  submerged: "#dc2626",
  /** Ring around the selected gauge. */
  selected: "#0c4a6e",
  warning: "#d97706",
  error: "#dc2626",
  floodWater: "#0284c7",
  gauge: "#0369a1",
  baseline: "#e11d48",
  floodSafe: "#059669",
  origin: "#059669",
  destination: "#dc2626",
  casing: "#ffffff",
  /** Disabled intersections and the hatch over their excluded incident roads. */
  disabled: "#7f1d1d",
  /** Discovered chokepoint candidates. */
  chokepoint: "#7c3aed",
});

/** Faint slate stroke of dry graph edges, shown only with "Show Graph Mesh". */
export const MESH_STROKE = "rgba(100, 116, 139, 0.18)";

/** Radius of the translucent floodwater circle around a flooded intersection, in meters. */
export const FLOOD_HALO_RADIUS_M = 140;

/** Matching CSS custom properties, for DOM elements (legend swatches, marker icons). */
export const MAP_COLOR_VARIABLES = Object.freeze({
  dry: "--color-dry",
  frontier: "--color-frontier",
  submerged: "--color-submerged",
  selected: "--color-selected",
  warning: "--color-warning",
  error: "--color-error",
});

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

/** Subset of Leaflet `PathOptions` the controller applies. */
export interface PathStyle {
  readonly color: string;
  readonly weight: number;
  readonly opacity: number;
  /** SVG/Canvas dash pattern, or null for a solid line. */
  readonly dashArray: string | null;
  readonly lineCap: "butt" | "round";
  readonly lineJoin: "miter" | "round";
}

export interface StatusStyleSpec {
  readonly status: RoadStatus;
  readonly pane: MapPaneName;
  readonly style: PathStyle;
  /** Short text label ("Dry", "Frontier", "Submerged"). */
  readonly label: string;
  /** Plain-language description of the line pattern, for the legend and screen readers. */
  readonly patternLabel: string;
  /** CSS custom property holding the swatch pattern (see tokens.css). */
  readonly patternVariable: "--pattern-dry" | "--pattern-frontier" | "--pattern-submerged";
}

export const ROAD_STATUS_STYLES: Readonly<Record<RoadStatus, StatusStyleSpec>> = Object.freeze({
  dry: {
    status: "dry",
    pane: "roadsPane",
    style: { color: MESH_STROKE, weight: 1, opacity: 1, dashArray: null, lineCap: "butt", lineJoin: "round" },
    label: "Dry",
    patternLabel: "faint thin line (graph mesh)",
    patternVariable: "--pattern-dry",
  },
  frontier: {
    status: "frontier",
    pane: "frontierPane",
    style: { color: MAP_COLORS.frontier, weight: 3, opacity: 1, dashArray: "8 6", lineCap: "butt", lineJoin: "round" },
    label: "Frontier",
    patternLabel: "dashed amber line",
    patternVariable: "--pattern-frontier",
  },
  submerged: {
    status: "submerged",
    pane: "floodPane",
    style: { color: MAP_COLORS.submerged, weight: 4, opacity: 1, dashArray: null, lineCap: "round", lineJoin: "round" },
    label: "Submerged",
    patternLabel: "solid crimson line",
    patternVariable: "--pattern-submerged",
  },
});

/** Routes are drawn as a white casing under a colored line, so they read clearly on the light map. */
export interface RouteStyleSpec extends PathStyle {
  readonly label: string;
  readonly patternLabel: string;
  readonly casing: PathStyle;
}

export const ROUTE_STYLES: Readonly<Record<RouteKind, RouteStyleSpec>> = Object.freeze({
  baseline: {
    color: MAP_COLORS.baseline,
    weight: 4.5,
    opacity: 1,
    dashArray: "8 8",
    lineCap: "butt",
    lineJoin: "round",
    label: "Baseline route",
    patternLabel: "dashed rose line",
    casing: { color: MAP_COLORS.casing, weight: 8, opacity: 0.95, dashArray: null, lineCap: "round", lineJoin: "round" },
  },
  "flood-safe": {
    color: MAP_COLORS.floodSafe,
    weight: 5,
    opacity: 1,
    dashArray: null,
    lineCap: "round",
    lineJoin: "round",
    label: "Flood-safe route",
    patternLabel: "solid green line",
    casing: { color: MAP_COLORS.casing, weight: 8.5, opacity: 0.95, dashArray: null, lineCap: "round", lineJoin: "round" },
  },
});

// ---------------------------------------------------------------------------
// Stress and discovery styles (FloodLine)
// ---------------------------------------------------------------------------

/** Shown wherever a coordinate is missing or invalid; matches `formatCoordinates`. */
export const COORDINATES_UNAVAILABLE = "coordinates unavailable";

/**
 * Excluded incident ROAD: a wide dashed stroke in the stress pane. It is drawn
 * over the ordinary road, which keeps its own flood-status descriptor, so the
 * flood status and the exclusion cue are never merged.
 */
export const DISABLED_ROAD_STYLE: PathStyle = Object.freeze({
  color: MAP_COLORS.disabled,
  weight: 6,
  opacity: 0.9,
  dashArray: "2 5",
  lineCap: "butt",
  lineJoin: "round",
});

/** Marker size in pixels for a disabled intersection (a square with a cross). */
export const DISABLED_INTERSECTION_SIZE_PX = 14;

/** Dash pattern of a candidate ring per route-aware label, so the label is readable without color. */
export const CHOKEPOINT_DASH_ARRAYS: Readonly<Record<RouteAwareImpactLabel | "unavailable", string>> = Object.freeze({
  hard_cut: "1 0",
  detour: "6 3",
  network_bridge: "2 3",
  "no-significant-route-impact": "1 4",
  unavailable: "4 2 1 2",
});

/** Plain-language text per route-aware label. */
export const CHOKEPOINT_LABEL_TEXT: Readonly<Record<RouteAwareImpactLabel | "unavailable", string>> = Object.freeze({
  hard_cut: "hard cut",
  detour: "detour",
  network_bridge: "network bridge",
  "no-significant-route-impact": "no significant route impact",
  unavailable: "route impact unavailable",
});
// ---------------------------------------------------------------------------
// Legend
// ---------------------------------------------------------------------------

export type LegendEntryId =
  | "dry"
  | "frontier"
  | "submerged"
  | "selected"
  | "baseline-route"
  | "flood-safe-route"
  | "flooded-intersection"
  | "gauge"
  | "disabled-intersection"
  | "disabled-road"
  | "chokepoint";

export interface LegendEntry {
  readonly id: LegendEntryId;
  /** Text shown next to the swatch. */
  readonly label: string;
  /** Text description of the non-color cue. */
  readonly patternLabel: string;
  readonly description: string;
  readonly color: string;
  readonly colorVariable: string;
  readonly weight: number;
  readonly dashArray: string | null;
  /** CSS custom property for a background pattern swatch, when tokens.css defines one. */
  readonly patternVariable: string | null;
  /** Full accessible text, e.g. "Frontier: dashed line. Road at the edge of flooding." */
  readonly ariaLabel: string;
}

function legendEntry(entry: Omit<LegendEntry, "ariaLabel">): LegendEntry {
  return Object.freeze({ ...entry, ariaLabel: `${entry.label}: ${entry.patternLabel}. ${entry.description}` });
}

/** The status legend required by Requirement 3.4: dry, frontier, submerged, and selected. */
export const STATUS_LEGEND: readonly LegendEntry[] = Object.freeze([
  legendEntry({
    id: "dry",
    label: ROAD_STATUS_STYLES.dry.label,
    patternLabel: ROAD_STATUS_STYLES.dry.patternLabel,
    description: "Road is passable. Drawn only when Show Graph Mesh is on.",
    color: MAP_COLORS.dry,
    colorVariable: MAP_COLOR_VARIABLES.dry,
    weight: ROAD_STATUS_STYLES.dry.style.weight,
    dashArray: ROAD_STATUS_STYLES.dry.style.dashArray,
    patternVariable: ROAD_STATUS_STYLES.dry.patternVariable,
  }),
  legendEntry({
    id: "frontier",
    label: ROAD_STATUS_STYLES.frontier.label,
    patternLabel: ROAD_STATUS_STYLES.frontier.patternLabel,
    description: "Road is at the edge of flooding. Routes may use it at risk.",
    color: MAP_COLORS.frontier,
    colorVariable: MAP_COLOR_VARIABLES.frontier,
    weight: ROAD_STATUS_STYLES.frontier.style.weight,
    dashArray: ROAD_STATUS_STYLES.frontier.style.dashArray,
    patternVariable: ROAD_STATUS_STYLES.frontier.patternVariable,
  }),
  legendEntry({
    id: "submerged",
    label: ROAD_STATUS_STYLES.submerged.label,
    patternLabel: ROAD_STATUS_STYLES.submerged.patternLabel,
    description: "Road is flooded. Flood-safe routes avoid it.",
    color: MAP_COLORS.submerged,
    colorVariable: MAP_COLOR_VARIABLES.submerged,
    weight: ROAD_STATUS_STYLES.submerged.style.weight,
    dashArray: ROAD_STATUS_STYLES.submerged.style.dashArray,
    patternVariable: ROAD_STATUS_STYLES.submerged.patternVariable,
  }),
  legendEntry({
    id: "selected",
    label: "Origin and destination",
    patternLabel: "round O pin, square D pin",
    description: "Selected origin (O, green) and destination (D, red) intersections.",
    color: MAP_COLORS.origin,
    colorVariable: MAP_COLOR_VARIABLES.selected,
    weight: 3,
    dashArray: null,
    patternVariable: null,
  }),
]);

export const ROUTE_LEGEND: readonly LegendEntry[] = Object.freeze([
  legendEntry({
    id: "baseline-route",
    label: ROUTE_STYLES.baseline.label,
    patternLabel: ROUTE_STYLES.baseline.patternLabel,
    description: "Shortest route over all roads, including submerged ones.",
    color: ROUTE_STYLES.baseline.color,
    colorVariable: MAP_COLOR_VARIABLES.error,
    weight: ROUTE_STYLES.baseline.weight,
    dashArray: ROUTE_STYLES.baseline.dashArray,
    patternVariable: null,
  }),
  legendEntry({
    id: "flood-safe-route",
    label: ROUTE_STYLES["flood-safe"].label,
    patternLabel: ROUTE_STYLES["flood-safe"].patternLabel,
    description: "Shortest route that avoids submerged roads.",
    color: ROUTE_STYLES["flood-safe"].color,
    colorVariable: MAP_COLOR_VARIABLES.dry,
    weight: ROUTE_STYLES["flood-safe"].weight,
    dashArray: ROUTE_STYLES["flood-safe"].dashArray,
    patternVariable: null,
  }),
]);

/** Legend entries for markers. */
export const MARKER_LEGEND: readonly LegendEntry[] = Object.freeze([
  legendEntry({
    id: "flooded-intersection",
    label: "Flooded intersection",
    patternLabel: "blue floodwater halo",
    description: "Intersection flooded in the current scenario, with a translucent floodwater halo.",
    color: MAP_COLORS.floodWater,
    colorVariable: MAP_COLOR_VARIABLES.submerged,
    weight: 2,
    dashArray: null,
    patternVariable: null,
  }),
  legendEntry({
    id: "gauge",
    label: "Flood gauge",
    patternLabel: "blue circle pin",
    description: "High-water-mark gauge at its linked intersection.",
    color: MAP_COLORS.gauge,
    colorVariable: MAP_COLOR_VARIABLES.warning,
    weight: 2,
    dashArray: null,
    patternVariable: null,
  }),
]);

/** Stress-test and discovery cues (FloodLine). Each has a shape or pattern, not only a color. */
export const STRESS_LEGEND: readonly LegendEntry[] = Object.freeze([
  legendEntry({
    id: "disabled-intersection",
    label: "Disabled intersection",
    patternLabel: "square with a cross",
    description: "Intersection closed in the stress test. Routes and components exclude it.",
    color: MAP_COLORS.disabled,
    colorVariable: MAP_COLOR_VARIABLES.error,
    weight: 2,
    dashArray: null,
    patternVariable: "--pattern-error",
  }),
  legendEntry({
    id: "disabled-road",
    label: "Excluded road",
    patternLabel: "cross-hatched dashed line",
    description: "Road excluded because one of its intersections is disabled. Its flood status is unchanged.",
    color: MAP_COLORS.disabled,
    colorVariable: MAP_COLOR_VARIABLES.error,
    weight: DISABLED_ROAD_STYLE.weight,
    dashArray: DISABLED_ROAD_STYLE.dashArray,
    patternVariable: "--pattern-warning",
  }),
  legendEntry({
    id: "chokepoint",
    label: "Chokepoint candidate",
    patternLabel: "ranked diamond with a dashed ring",
    description: "Discovered chokepoint, numbered by rank. The ring dash pattern shows its route-aware label.",
    color: MAP_COLORS.chokepoint,
    colorVariable: MAP_COLOR_VARIABLES.selected,
    weight: 2,
    dashArray: CHOKEPOINT_DASH_ARRAYS.detour,
    patternVariable: "--pattern-selected",
  }),
]);

/** Complete legend: statuses, routes, markers, then stress and discovery cues. */
export const MAP_LEGEND: readonly LegendEntry[] = Object.freeze([
  ...STATUS_LEGEND,
  ...ROUTE_LEGEND,
  ...MARKER_LEGEND,
  ...STRESS_LEGEND,
]);

// ---------------------------------------------------------------------------
// Roads
// ---------------------------------------------------------------------------

export type LatLonTuple = readonly [lat: number, lon: number];

export interface RoadDrawDescriptor {
  readonly kind: "road";
  readonly ordinal: number;
  readonly status: RoadStatus;
  readonly pane: MapPaneName;
  /** Exactly two points: the straight endpoint polyline. */
  readonly latLngs: readonly [LatLonTuple, LatLonTuple];
  readonly style: PathStyle;
  /** Text equivalent of the styling, for tooltips and the accessible summary. Contains no road name. */
  readonly label: string;
}

export interface RoadDescriptorOptions {
  /** Scenario overlay. When given, its status replaces the audited status for each road. */
  readonly overlay?: ScenarioOverlay | null;
}

/**
 * Descriptors for the given road ordinals, in the order given. Ordinals that
 * are unknown or lack two valid endpoints are skipped. The count of skipped
 * ordinals is returned so callers can account for them.
 */
export function buildRoadDescriptors(
  ordinals: readonly number[],
  index: ViewportIndex,
  options: RoadDescriptorOptions = {},
): { readonly descriptors: readonly RoadDrawDescriptor[]; readonly skipped: number } {
  const overlay = options.overlay ?? null;
  const descriptors: RoadDrawDescriptor[] = [];
  let skipped = 0;
  for (const ordinal of ordinals) {
    const segment = index.roadSegment(ordinal);
    if (segment === null) {
      skipped += 1;
      continue;
    }
    const status = overlay?.roadState.get(ordinal) ?? segment.status;
    const spec = ROAD_STATUS_STYLES[status];
    descriptors.push({
      kind: "road",
      ordinal,
      status,
      pane: spec.pane,
      latLngs: [
        [segment.from.lat, segment.from.lon],
        [segment.to.lat, segment.to.lon],
      ],
      style: spec.style,
      label: `Road ${ordinal}: ${spec.label.toLowerCase()} (${spec.patternLabel})`,
    });
  }
  return { descriptors, skipped };
}

/** Groups descriptors by pane, keeping their order. Every pane key is present. */
export function groupByPane<T extends { readonly pane: MapPaneName }>(
  descriptors: readonly T[],
): Readonly<Record<MapPaneName, readonly T[]>> {
  const groups: Record<MapPaneName, T[]> = {
    basePane: [],
    roadsPane: [],
    frontierPane: [],
    floodPane: [],
    intersectionPane: [],
    gaugePane: [],
    stressPane: [],
    discoveryPane: [],
    selectionPane: [],
  };
  for (const descriptor of descriptors) groups[descriptor.pane].push(descriptor);
  return groups;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export interface RouteDrawDescriptor {
  readonly kind: "route";
  readonly routeKind: RouteKind;
  readonly pane: "selectionPane";
  /**
   * Polylines made only of consecutive intersections with valid coordinates.
   * A route with an invalid intersection splits into several polylines; it is
   * never joined across the gap.
   */
  readonly polylines: readonly (readonly LatLonTuple[])[];
  readonly style: PathStyle;
  readonly label: string;
  /** Route segments (consecutive intersection pairs) not drawn because an endpoint is invalid. */
  readonly omittedSegments: number;
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
  readonly roadCount: number;
}

export function buildRouteDescriptor(route: RouteResult, index: ViewportIndex): RouteDrawDescriptor {
  const polylines: LatLonTuple[][] = [];
  let current: LatLonTuple[] = [];
  let omittedSegments = 0;
  const flush = (): void => {
    if (current.length >= 2) polylines.push(current);
    current = [];
  };

  const ids = route.intersectionIds;
  let previousValid = false;
  for (let i = 0; i < ids.length; i += 1) {
    const at: LatLon | null = index.intersectionCoordinate(ids[i] as IntersectionId);
    // A segment is drawable only when both of its intersections are valid.
    if (i > 0 && (at === null || !previousValid)) omittedSegments += 1;
    if (at === null) {
      flush();
      previousValid = false;
      continue;
    }
    current.push([at.lat, at.lon]);
    previousValid = true;
  }
  flush();

  const spec = ROUTE_STYLES[route.kind];
  return {
    kind: "route",
    routeKind: route.kind,
    pane: "selectionPane",
    polylines,
    style: spec,
    label: `${spec.label} (${spec.patternLabel}): ${route.roadCount} ${route.roadCount === 1 ? "road" : "roads"} from intersection ${route.originId} to intersection ${route.destinationId}`,
    omittedSegments,
    originId: route.originId,
    destinationId: route.destinationId,
    roadCount: route.roadCount,
  };
}

// ---------------------------------------------------------------------------
// Flood inundation halos
// ---------------------------------------------------------------------------

export interface FloodHaloDescriptor {
  readonly kind: "flood-halo";
  readonly intersectionId: IntersectionId;
  readonly lat: number;
  readonly lon: number;
  /** Radius of the translucent floodwater circle in meters. */
  readonly radiusM: number;
  readonly fillColor: string;
  readonly fillOpacity: number;
  readonly label: string;
}

/**
 * Translucent floodwater circles for the flooded intersections among `candidateIds`. Overlapping circles
 * add up, so river valleys with many flooded intersections read as submerged ground. Ids that are not
 * flooded in the overlay or lack a valid coordinate are skipped. Output is in ascending id order.
 */
export function buildFloodHaloDescriptors(
  candidateIds: readonly IntersectionId[],
  overlay: ScenarioOverlay | null,
  index: ViewportIndex,
): readonly FloodHaloDescriptor[] {
  if (overlay === null) return [];
  const out: FloodHaloDescriptor[] = [];
  for (const id of [...candidateIds].sort((a, b) => a - b)) {
    if (overlay.nodeState.get(id) !== "flooded") continue;
    const at = index.intersectionCoordinate(id);
    if (at === null) continue;
    out.push({
      kind: "flood-halo",
      intersectionId: id,
      lat: at.lat,
      lon: at.lon,
      radiusM: FLOOD_HALO_RADIUS_M,
      fillColor: MAP_COLORS.floodWater,
      fillOpacity: 0.22,
      label: `Intersection ${id}: flooded`,
    });
  }
  return out;
}

/** Descriptors for the routes that exist, baseline first so the flood-safe route is drawn on top. */
export function buildRouteDescriptors(
  routes: { readonly baseline?: RouteResult | null; readonly floodSafe?: RouteResult | null },
  index: ViewportIndex,
): readonly RouteDrawDescriptor[] {
  const out: RouteDrawDescriptor[] = [];
  if (routes.baseline) out.push(buildRouteDescriptor(routes.baseline, index));
  if (routes.floodSafe) out.push(buildRouteDescriptor(routes.floodSafe, index));
  return out;
}

// ---------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------

export type EndpointRole = "origin" | "destination";

export interface EndpointMarkerDescriptor {
  readonly kind: "endpoint";
  readonly role: EndpointRole;
  readonly pane: "selectionPane";
  readonly intersectionId: IntersectionId;
  readonly lat: number;
  readonly lon: number;
  /** Letter shown inside the marker: "O" or "D". */
  readonly text: "O" | "D";
  readonly color: string;
  readonly radius: number;
  readonly weight: number;
  readonly ariaLabel: string;
}

/** Marker for a selected endpoint, or null when the intersection has no valid coordinate. */
export function buildEndpointMarker(
  role: EndpointRole,
  intersectionId: IntersectionId | null,
  index: ViewportIndex,
): EndpointMarkerDescriptor | null {
  if (intersectionId === null) return null;
  const at = index.intersectionCoordinate(intersectionId);
  if (at === null) return null;
  const roleLabel = role === "origin" ? "Origin" : "Destination";
  return {
    kind: "endpoint",
    role,
    pane: "selectionPane",
    intersectionId,
    lat: at.lat,
    lon: at.lon,
    text: role === "origin" ? "O" : "D",
    color: role === "origin" ? MAP_COLORS.origin : MAP_COLORS.destination,
    radius: 11,
    weight: 3,
    ariaLabel: `${roleLabel}: intersection ${intersectionId}`,
  };
}

export interface FloodedIntersectionDescriptor {
  readonly kind: "flooded-intersection";
  readonly pane: "intersectionPane";
  readonly intersectionId: IntersectionId;
  readonly lat: number;
  readonly lon: number;
  readonly radius: number;
  readonly color: string;
  readonly weight: number;
  /** Dashed ring, so the marker differs from a plain intersection without color. */
  readonly dashArray: string;
  readonly fill: boolean;
  readonly label: string;
}

/**
 * Descriptors for flooded intersections among `candidateIds` (normally the
 * viewport query's intersection ids plus any pinned ids). Ids that are not
 * flooded in the overlay or lack valid coordinates are skipped. Output is in
 * ascending id order.
 */
export function buildFloodedIntersectionDescriptors(
  candidateIds: readonly IntersectionId[],
  overlay: ScenarioOverlay | null,
  index: ViewportIndex,
): readonly FloodedIntersectionDescriptor[] {
  if (overlay === null) return [];
  const out: FloodedIntersectionDescriptor[] = [];
  for (const id of [...candidateIds].sort((a, b) => a - b)) {
    if (overlay.nodeState.get(id) !== "flooded") continue;
    const at = index.intersectionCoordinate(id);
    if (at === null) continue;
    out.push({
      kind: "flooded-intersection",
      pane: "intersectionPane",
      intersectionId: id,
      lat: at.lat,
      lon: at.lon,
      radius: 5,
      color: MAP_COLORS.floodWater,
      weight: 2,
      dashArray: "3 3",
      fill: false,
      label: `Intersection ${id}: flooded`,
    });
  }
  return out;
}

export interface IntersectionMarkerDescriptor {
  readonly kind: "intersection";
  readonly pane: "intersectionPane";
  readonly intersectionId: IntersectionId;
  readonly lat: number;
  readonly lon: number;
  readonly radius: number;
  readonly color: string;
  readonly weight: number;
  readonly fill: boolean;
  readonly label: string;
}

/** Small markers for ordinary intersections that are not flooded (flooded ones use `buildFloodedIntersectionDescriptors`). */
export function buildIntersectionDescriptors(
  ids: readonly IntersectionId[],
  overlay: ScenarioOverlay | null,
  index: ViewportIndex,
): readonly IntersectionMarkerDescriptor[] {
  const out: IntersectionMarkerDescriptor[] = [];
  for (const id of [...ids].sort((a, b) => a - b)) {
    if (overlay?.nodeState.get(id) === "flooded") continue;
    const at = index.intersectionCoordinate(id);
    if (at === null) continue;
    out.push({
      kind: "intersection",
      pane: "intersectionPane",
      intersectionId: id,
      lat: at.lat,
      lon: at.lon,
      radius: 2.5,
      color: MAP_COLORS.dry,
      weight: 1,
      fill: true,
      label: `Intersection ${id}`,
    });
  }
  return out;
}

export interface GaugeMarkerDescriptor {
  readonly kind: "gauge";
  readonly pane: "gaugePane";
  readonly hwmId: HwmId;
  readonly intersectionId: IntersectionId | null;
  readonly lat: number;
  readonly lon: number;
  /** Circular pin; `size` is its diameter in pixels (radius 5, or 7 when selected). */
  readonly shape: "circle";
  readonly size: number;
  readonly color: string;
  readonly selected: boolean;
  readonly label: string;
}

/** Gauge markers located at their linked intersection. Gauges without a valid location are skipped. Ascending `hwm_id`. */
export function buildGaugeDescriptors(
  hwmIds: readonly HwmId[],
  index: ViewportIndex,
  selectedHwmId: HwmId | null = null,
): readonly GaugeMarkerDescriptor[] {
  const out: GaugeMarkerDescriptor[] = [];
  for (const hwmId of [...hwmIds].sort((a, b) => a - b)) {
    const at = index.gaugeCoordinate(hwmId);
    if (at === null) continue;
    const selected = hwmId === selectedHwmId;
    out.push({
      kind: "gauge",
      pane: "gaugePane",
      hwmId,
      intersectionId: index.gaugeIntersectionId(hwmId),
      lat: at.lat,
      lon: at.lon,
      shape: "circle",
      size: selected ? 14 : 10,
      color: MAP_COLORS.gauge,
      selected,
      label: `Flood gauge ${hwmId}${selected ? " (selected)" : ""}`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Stress and discovery descriptors (FloodLine)
// ---------------------------------------------------------------------------

/**
 * One item of a stress or discovery set, whether or not it can be drawn. Lists
 * and keyboard models keep every entry; only the map descriptor is omitted when
 * the coordinate is missing, and `coordinates` then reads `coordinates unavailable`.
 */
export interface MapEntry {
  /** Intersection id, or ROAD ordinal for roads. */
  readonly id: number;
  readonly onMap: boolean;
  readonly coordinates: string;
}

/** Descriptors plus every input entry and the ids that could not be drawn. */
export interface DescriptorBuild<T, E extends MapEntry = MapEntry> {
  readonly descriptors: readonly T[];
  /** Every distinct input item in descriptor order, drawable or not. */
  readonly entries: readonly E[];
  /** Ids (ordinals for roads) left off the map because of a missing or invalid coordinate. */
  readonly omitted: readonly number[];
  /** `omitted.length`. */
  readonly skipped: number;
}

function ascendingDistinct(values: readonly number[]): number[] {
  return Array.from(new Set(values)).sort((a, b) => a - b);
}

export interface DisabledIntersectionDescriptor {
  readonly kind: "disabled-intersection";
  readonly pane: "stressPane";
  readonly intersectionId: IntersectionId;
  readonly lat: number;
  readonly lon: number;
  /** Square outline with a cross, so the marker differs from every other marker without color. */
  readonly shape: "square-cross";
  readonly sizePx: number;
  readonly color: string;
  readonly label: string;
}

/**
 * Markers for disabled intersections. IDs are sorted ascending and
 * de-duplicated before projection, so the output does not depend on input order.
 * Only intersections without a valid coordinate are skipped.
 */
export function buildDisabledIntersectionDescriptors(
  ids: readonly IntersectionId[],
  index: ViewportIndex,
): DescriptorBuild<DisabledIntersectionDescriptor> {
  const descriptors: DisabledIntersectionDescriptor[] = [];
  const entries: MapEntry[] = [];
  const omitted: number[] = [];
  for (const id of ascendingDistinct(ids)) {
    const at = index.intersectionCoordinate(id);
    if (at === null) {
      omitted.push(id);
      entries.push({ id, onMap: false, coordinates: COORDINATES_UNAVAILABLE });
      continue;
    }
    entries.push({ id, onMap: true, coordinates: formatCoordinates(at.lat, at.lon) });
    descriptors.push({
      kind: "disabled-intersection",
      pane: "stressPane",
      intersectionId: id,
      lat: at.lat,
      lon: at.lon,
      shape: "square-cross",
      sizePx: DISABLED_INTERSECTION_SIZE_PX,
      color: MAP_COLORS.disabled,
      label: `Intersection ${id}: disabled (square with a cross)`,
    });
  }
  return { descriptors, entries, omitted, skipped: omitted.length };
}

export interface DisabledRoadDescriptor {
  readonly kind: "disabled-road";
  readonly pane: "stressPane";
  /** Stable ROAD ordinal. */
  readonly ordinal: number;
  readonly shape: "cross-hatch";
  /** Exactly two points: the straight endpoint polyline, the same geometry as the ordinary road. */
  readonly latLngs: readonly [LatLonTuple, LatLonTuple];
  readonly style: PathStyle;
  /** Flood status of the road, unchanged by the exclusion. The ordinary road descriptor carries it too. */
  readonly scenarioStatus: RoadStatus;
  readonly label: string;
}

/**
 * Exclusion cues for roads incident to a disabled intersection, drawn in
 * `stressPane` above the ordinary road. Ordinals are sorted and de-duplicated
 * before projection. The flood status (overlay status, else audited status) is
 * reported as `scenarioStatus` and is never replaced by the exclusion.
 */
export function buildDisabledRoadDescriptors(
  incidentOrdinals: readonly number[],
  index: ViewportIndex,
  overlay: ScenarioOverlay | null = null,
): DescriptorBuild<DisabledRoadDescriptor> {
  const descriptors: DisabledRoadDescriptor[] = [];
  const entries: MapEntry[] = [];
  const omitted: number[] = [];
  for (const ordinal of ascendingDistinct(incidentOrdinals)) {
    const segment = index.roadSegment(ordinal);
    if (segment === null) {
      omitted.push(ordinal);
      entries.push({ id: ordinal, onMap: false, coordinates: COORDINATES_UNAVAILABLE });
      continue;
    }
    const scenarioStatus = overlay?.roadState.get(ordinal) ?? segment.status;
    entries.push({
      id: ordinal,
      onMap: true,
      coordinates: `${formatCoordinates(segment.from.lat, segment.from.lon)} to ${formatCoordinates(segment.to.lat, segment.to.lon)}`,
    });
    descriptors.push({
      kind: "disabled-road",
      pane: "stressPane",
      ordinal,
      shape: "cross-hatch",
      latLngs: [
        [segment.from.lat, segment.from.lon],
        [segment.to.lat, segment.to.lon],
      ],
      style: DISABLED_ROAD_STYLE,
      scenarioStatus,
      label: `Road ${ordinal}: excluded because an endpoint intersection is disabled (cross-hatched dashed line); flood status ${ROAD_STATUS_STYLES[scenarioStatus].label.toLowerCase()}`,
    });
  }
  return { descriptors, entries, omitted, skipped: omitted.length };
}

/**
 * Ascending, de-duplicated ROAD ordinals incident to any of the disabled
 * intersections. A self-loop counts once; parallel roads count separately.
 * Unknown ids contribute nothing.
 */
export function projectIncidentRoadOrdinals(
  disabledIntersectionIds: readonly IntersectionId[],
  indexes: Pick<GraphIndexes, "incidentRoadsByIntersection">,
): readonly number[] {
  const ordinals = new Set<number>();
  for (const id of disabledIntersectionIds) {
    const roads = indexes.incidentRoadsByIntersection.get(id);
    if (roads === undefined) continue;
    for (const road of roads) ordinals.add(road.ordinal);
  }
  return Array.from(ordinals).sort((a, b) => a - b);
}

/** Candidate facts the descriptor needs; `ChokepointListItem` satisfies this shape. */
export interface ChokepointDescriptorInput {
  readonly intersectionId: IntersectionId;
  /** 1-based discovery rank. */
  readonly rank: number;
  readonly detachedCount: number;
  readonly detachedPercentage?: number | null;
  /** Route-aware label, or null when no impact result exists (shown as `unavailable`). */
  readonly impactLabel: RouteAwareImpactLabel | null;
  readonly distanceDeltaM?: number | null;
}

export interface ChokepointDescriptor {
  readonly kind: "chokepoint";
  readonly pane: "discoveryPane";
  readonly intersectionId: IntersectionId;
  readonly lat: number;
  readonly lon: number;
  readonly label: RouteAwareImpactLabel | "unavailable";
  /** Plain-language form of `label`. */
  readonly labelText: string;
  readonly rank: number;
  readonly detachedCount: number;
  readonly detachedPercentage: number | null;
  readonly distanceDeltaM: number | null;
  /** Diamond with the rank number inside; the ring dash pattern encodes `label`. */
  readonly shape: "ranked-diamond";
  readonly sizePx: number;
  readonly dashArray: string;
  readonly color: string;
  /** Rank text drawn inside the marker. */
  readonly text: string;
  readonly selected: boolean;
  readonly ariaLabel: string;
}

export interface ChokepointEntry extends MapEntry {
  readonly rank: number;
  readonly detachedCount: number;
  readonly selected: boolean;
  readonly label: RouteAwareImpactLabel | "unavailable";
}

/**
 * Most ranked chokepoint markers drawn at once. Discovery can return thousands of
 * candidates (7,072 on the demo graph); one DOM pin each makes the map lag. The full
 * list stays in `entries` and in the sidebar.
 */
export const MAX_MAP_CHOKEPOINT_MARKERS = 25;

/**
 * Markers for discovered chokepoint candidates, in the given order (the
 * discovery order is canonical, so the builder never re-sorts or re-ranks).
 * Only the first `MAX_MAP_CHOKEPOINT_MARKERS` candidates plus the selected one get a
 * descriptor; every candidate stays in `entries`. Candidates without a valid coordinate
 * get no descriptor and stay in `entries` with `coordinates unavailable`, so list and
 * keyboard models keep them. Candidates left off only by the cap are not counted as omitted.
 */
export function buildChokepointDescriptors(
  candidates: readonly ChokepointDescriptorInput[],
  index: ViewportIndex,
  selectedId: IntersectionId | null = null,
): DescriptorBuild<ChokepointDescriptor, ChokepointEntry> {
  const descriptors: ChokepointDescriptor[] = [];
  const entries: ChokepointEntry[] = [];
  const omitted: number[] = [];
  let position = 0;
  for (const candidate of candidates) {
    const id = candidate.intersectionId;
    const label = candidate.impactLabel ?? "unavailable";
    const selected = id === selectedId;
    const withinCap = position++ < MAX_MAP_CHOKEPOINT_MARKERS;
    const at = index.intersectionCoordinate(id);
    const entry = { id, rank: candidate.rank, detachedCount: candidate.detachedCount, selected, label };
    if (at === null) {
      omitted.push(id);
      entries.push({ ...entry, onMap: false, coordinates: COORDINATES_UNAVAILABLE });
      continue;
    }
    entries.push({ ...entry, onMap: true, coordinates: formatCoordinates(at.lat, at.lon) });
    if (!withinCap && !selected) continue;
    descriptors.push({
      kind: "chokepoint",
      pane: "discoveryPane",
      intersectionId: id,
      lat: at.lat,
      lon: at.lon,
      label,
      labelText: CHOKEPOINT_LABEL_TEXT[label],
      rank: candidate.rank,
      detachedCount: candidate.detachedCount,
      detachedPercentage: candidate.detachedPercentage ?? null,
      distanceDeltaM: candidate.distanceDeltaM ?? null,
      shape: "ranked-diamond",
      sizePx: selected ? 24 : 20,
      dashArray: CHOKEPOINT_DASH_ARRAYS[label],
      color: MAP_COLORS.chokepoint,
      text: String(candidate.rank),
      selected,
      ariaLabel: `Chokepoint rank ${candidate.rank}: ${landmarkLabelOr(id, `intersection ${id}`)}, detaches ${candidate.detachedCount}, ${CHOKEPOINT_LABEL_TEXT[label]}${selected ? " (selected)" : ""}`,
    });
  }
  return { descriptors, entries, omitted, skipped: omitted.length };
}

export interface StressPriorityInput {
  readonly disabledIntersectionIds?: readonly IntersectionId[];
  /** Ordinals from `projectIncidentRoadOrdinals`. */
  readonly incidentRoadOrdinals?: readonly number[];
  readonly selectedChokepointId?: IntersectionId | null;
}

export interface StressPriority {
  readonly roadOrdinals: ReadonlySet<number>;
  readonly intersectionIds: ReadonlySet<IntersectionId>;
}

/**
 * Entities to add to the viewport query's priority sets so relevant overlay
 * content survives mesh thinning: the incident road ordinals, and the disabled
 * and selected-candidate intersections.
 */
export function buildStressPriority(input: StressPriorityInput): StressPriority {
  const intersectionIds = new Set<IntersectionId>(input.disabledIntersectionIds ?? []);
  if (input.selectedChokepointId != null) intersectionIds.add(input.selectedChokepointId);
  return { roadOrdinals: new Set<number>(input.incidentRoadOrdinals ?? []), intersectionIds };
}

/** `base` plus `extra`; returns `base` itself when `extra` adds nothing, so unchanged keys stay cheap to compare. */
export function mergePrioritySet<T>(base: ReadonlySet<T>, extra: ReadonlySet<T>): ReadonlySet<T> {
  if (extra.size === 0) return base;
  const merged = new Set<T>(base);
  for (const item of extra) merged.add(item);
  return merged;
}

export interface StressOmissionCounts {
  readonly disabledIntersections: number;
  readonly disabledRoads: number;
  readonly chokepoints: number;
  readonly total: number;
}

/** Text for the omission summary beside the map, or null when everything was drawable. */
export function describeStressOmissions(counts: StressOmissionCounts): string | null {
  if (counts.total === 0) return null;
  const parts: string[] = [];
  const add = (n: number, one: string, many: string): void => {
    if (n > 0) parts.push(`${n} ${n === 1 ? one : many}`);
  };
  add(counts.disabledIntersections, "disabled intersection", "disabled intersections");
  add(counts.disabledRoads, "excluded road", "excluded roads");
  add(counts.chokepoints, "chokepoint candidate", "chokepoint candidates");
  return `Not drawn on the map (${COORDINATES_UNAVAILABLE}): ${parts.join(", ")}. They remain in the lists.`;
}
// ---------------------------------------------------------------------------
// Whole-map projection
// ---------------------------------------------------------------------------

export interface MapProjectionInput {
  readonly index: ViewportIndex;
  readonly overlay: ScenarioOverlay | null;
  readonly roadOrdinals: readonly number[];
  readonly intersectionIds: readonly IntersectionId[];
  readonly gaugeHwmIds: readonly HwmId[];
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  readonly selectedGaugeHwmId?: HwmId | null;
  /** Flooded intersections to give a floodwater halo (normally those in the viewport). Default none. */
  readonly haloIntersectionIds?: readonly IntersectionId[];
  readonly baselineRoute?: RouteResult | null;
  readonly floodSafeRoute?: RouteResult | null;
  /** Disabled intersections (any order; sorted before projection). Default none. */
  readonly disabledIntersectionIds?: readonly IntersectionId[];
  /** ROAD ordinals incident to a disabled intersection (`projectIncidentRoadOrdinals`). Default none. */
  readonly incidentRoadOrdinals?: readonly number[];
  /** Discovered candidates in discovery order. Default none. */
  readonly chokepoints?: readonly ChokepointDescriptorInput[];
  readonly selectedChokepointId?: IntersectionId | null;
}

export interface MapProjection {
  readonly roads: Readonly<Record<MapPaneName, readonly RoadDrawDescriptor[]>>;
  readonly roadCount: number;
  readonly intersections: readonly IntersectionMarkerDescriptor[];
  readonly floodedIntersections: readonly FloodedIntersectionDescriptor[];
  readonly floodHalos: readonly FloodHaloDescriptor[];
  readonly gauges: readonly GaugeMarkerDescriptor[];
  readonly routes: readonly RouteDrawDescriptor[];
  readonly endpoints: readonly EndpointMarkerDescriptor[];
  readonly disabledIntersections: readonly DisabledIntersectionDescriptor[];
  readonly disabledRoads: readonly DisabledRoadDescriptor[];
  readonly chokepoints: readonly ChokepointDescriptor[];
  /** Every stress and discovery item, drawable or not, for list and keyboard models. */
  readonly stressEntries: {
    readonly disabledIntersections: readonly MapEntry[];
    readonly disabledRoads: readonly MapEntry[];
    readonly chokepoints: readonly ChokepointEntry[];
  };
  /** Stress and discovery items left off the map for missing or invalid coordinates. */
  readonly stressOmissions: StressOmissionCounts;
  /** Entities passed in that could not be drawn because they lack valid coordinates. */
  readonly skipped: { readonly roads: number };
}

/** One call that assembles every descriptor group for a viewport query result. */
export function buildMapProjection(input: MapProjectionInput): MapProjection {
  const { index, overlay } = input;
  const roads = buildRoadDescriptors(input.roadOrdinals, index, { overlay });
  const endpoints: EndpointMarkerDescriptor[] = [];
  const origin = buildEndpointMarker("origin", input.originId, index);
  const destination = buildEndpointMarker("destination", input.destinationId, index);
  if (origin) endpoints.push(origin);
  if (destination) endpoints.push(destination);
  const disabledIntersections = buildDisabledIntersectionDescriptors(input.disabledIntersectionIds ?? [], index);
  const disabledRoads = buildDisabledRoadDescriptors(input.incidentRoadOrdinals ?? [], index, overlay);
  const chokepoints = buildChokepointDescriptors(input.chokepoints ?? [], index, input.selectedChokepointId ?? null);
  return {
    roads: groupByPane(roads.descriptors),
    roadCount: roads.descriptors.length,
    intersections: buildIntersectionDescriptors(input.intersectionIds, overlay, index),
    floodedIntersections: buildFloodedIntersectionDescriptors(input.intersectionIds, overlay, index),
    floodHalos: buildFloodHaloDescriptors(input.haloIntersectionIds ?? [], overlay, index),
    gauges: buildGaugeDescriptors(input.gaugeHwmIds, index, input.selectedGaugeHwmId ?? null),
    routes: buildRouteDescriptors({ baseline: input.baselineRoute, floodSafe: input.floodSafeRoute }, index),
    endpoints,
    disabledIntersections: disabledIntersections.descriptors,
    disabledRoads: disabledRoads.descriptors,
    chokepoints: chokepoints.descriptors,
    stressEntries: {
      disabledIntersections: disabledIntersections.entries,
      disabledRoads: disabledRoads.entries,
      chokepoints: chokepoints.entries,
    },
    stressOmissions: {
      disabledIntersections: disabledIntersections.skipped,
      disabledRoads: disabledRoads.skipped,
      chokepoints: chokepoints.skipped,
      total: disabledIntersections.skipped + disabledRoads.skipped + chokepoints.skipped,
    },
    skipped: { roads: roads.skipped },
  };
}
