/**
 * Imperative Leaflet adapter (design.md, "Leaflet map components and layer
 * strategy"; Requirements 3.1 through 3.5).
 *
 * `MapView` creates one `LeafletController` per mount. React never renders one
 * element per road: the controller owns the Leaflet map and turns the plain
 * descriptors from `mapLayers.ts` into layers.
 *
 * - One Leaflet map with `preferCanvas`, custom panes (z-indexes from
 *   `mapLayers.ts`), and one Canvas renderer per vector pane.
 * - One tile layer: CARTO Dark Matter (`tileConfig.ts`), a dark street map. The graph is drawn above it.
 *   Dry roads and plain intersections are not drawn unless "Show Graph Mesh" is on, so the street map
 *   stays readable. Flooded intersections get translucent floodwater halos, non-dry roads are drawn
 *   in crimson and amber, and routes have a white casing.
 * - A click anywhere snaps to the nearest intersection and opens a popup with Set as Origin and
 *   Set as Destination buttons. A gauge pin opens a popup with the gauge id and its road impact.
 * - FloodLine stress and discovery (`stressPane`, `discoveryPane`): disabled intersections (square with
 *   a cross), excluded incident roads (dashed hatch over the ordinary road, which keeps its own flood
 *   status), and ranked chokepoint candidates (diamond with a label-specific dashed ring). Each has
 *   its own `KeyedLayerSet`. A candidate marker click calls `onSelectChokepoint(id)`, the same callback
 *   the list and keyboard controls use. Disabled incident roads are built straight from the incident
 *   ordinals, never from the viewport query, so the mesh-off dry-road filter cannot drop them.
 * - Popups live in `popupSet`, a keyed set whose sink is the map's single popup slot, so every clear
 *   path closes them. `destroy()` clears every set explicitly, detaches the listeners, cancels the
 *   pending frames, releases the renderers, removes the map once, and ignores later calls.
 * - `moveend`, `zoomend`, scenario, route, and selection changes all schedule
 *   one render through `requestAnimationFrame`. Requests inside a frame are
 *   coalesced into a single batch.
 * - A render queries the viewport index, builds descriptors, and diffs them
 *   against the layers already on the map, so a pan only adds the newly visible
 *   roads and removes the ones that left the viewport. A scenario change only
 *   replaces roads whose status changed.
 * - Interaction-to-render timing is recorded with `performance.mark/measure`
 *   (names in `MAP_PERFORMANCE_MARKS`) and reported through `onViewportRendered`
 *   so the release verification (task 14.1) can read it.
 *
 * Browser only: Leaflet needs a DOM. Never imports RelateDb.
 */
import * as L from "leaflet";

import type { RouteResult } from "../analysis/analysisTypes";
import { formatDistance } from "../analysis/dispatchTelemetry";
import { GRAPH_CONTRACT } from "../data/graphContract";
import type { CoordinateBounds, GraphIndexes, HwmId, IntersectionId } from "../data/graphTypes";
import { isRenderableCoordinate } from "../data/spatialGrid";
import { PERF_SERIES, performanceMarks, type PerformanceRecorder } from "../performance/performanceMarks";
import type { ScenarioOverlay } from "../scenario/scenarioTypes";
import {
  buildMapProjection,
  buildStressPriority,
  FLOOD_HALO_RADIUS_M,
  MAP_PANES,
  MAP_PANE_Z_INDEX,
  MAP_COLORS,
  mergePrioritySet,
  projectIncidentRoadOrdinals,
  ROUTE_STYLES,
  type ChokepointDescriptor,
  type ChokepointDescriptorInput,
  type DisabledIntersectionDescriptor,
  type DisabledRoadDescriptor,
  type EndpointMarkerDescriptor,
  type FloodHaloDescriptor,
  type GaugeMarkerDescriptor,
  type MapPaneName,
  type MapProjection,
  type PathStyle,
  type StressOmissionCounts,
  type StressPriority,
} from "./mapLayers";
import { BASEMAP_ATTRIBUTION, BASEMAP_SUBDOMAINS, basemapTileUrl } from "./tileConfig";
import {
  chokepointDetailView,
  chokepointFactsFromInput,
  gaugeDetailView,
  intersectionDetailView,
  unavailableDetailView,
  type DetailTarget,
  type DetailView,
} from "./detailSurfaces";
import { selectNearestGauge, selectNearestIntersection } from "./mapSelection";
import { createChokepointIcon, createDisabledIntersectionIcon } from "./stressMarkerIcons";
import {
  padBounds,
  type ViewportEntityCounts,
  type ViewportIndex,
} from "./viewportIndex";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Which endpoint a map click assigns. `null` means no endpoint is being picked. */
export type PickMode = "origin" | "destination" | null;

/** Names of the `performance` marks and measures the controller records. */
export const MAP_PERFORMANCE_MARKS = Object.freeze({
  /** Measure: first render after the controller was created (cold). */
  initialRender: PERF_SERIES.mapInitialRender,
  /** Measure: pan or zoom (`moveend`/`zoomend`) to rendered frame. The Requirement 3.3 budget applies here. */
  viewportInteraction: PERF_SERIES.mapViewportInteraction,
  /** Measure: scenario, route, selection, or resize update on a prepared map. */
  warmRender: PERF_SERIES.mapWarmRender,
  /** Mark: the first render finished and `data-map-ready` became `true`. */
  ready: "flood-map:ready",
});

export type MapRenderTrigger = "initial" | "viewport" | "scenario" | "selection" | "resize";

/** Entities drawn by the latest render. */
export interface MapRenderCounts {
  readonly roads: number;
  /** Frontier roads among `roads` (scenario status; published as `data-frontier-road-count`). */
  readonly frontierRoads: number;
  /** Submerged roads among `roads` (scenario status; published as `data-submerged-road-count`). */
  readonly submergedRoads: number;
  /** Plain intersection markers (flooded ones are counted separately). */
  readonly intersections: number;
  readonly floodedIntersections: number;
  readonly gauges: number;
  /** Route polylines drawn (baseline and flood-safe). */
  readonly routes: number;
  readonly endpoints: number;
  /** Valid in-viewport entities left out by the zoom gate or a draw cap. */
  readonly thinned: ViewportEntityCounts;
  readonly intersectionsHiddenByZoom: boolean;
  readonly zoom: number;
  /** Disabled-intersection markers drawn. */
  readonly disabledIntersections: number;
  /** Excluded incident-road cues drawn. */
  readonly disabledRoads: number;
  /** Candidate markers drawn (candidates outside the padded viewport are not drawn). */
  readonly chokepoints: number;
  /** Stress and discovery items left off the map for a missing or invalid coordinate. */
  readonly stressOmissions: StressOmissionCounts;
}

export interface MapRenderTiming {
  readonly trigger: MapRenderTrigger;
  /** False only for the first render of a controller. */
  readonly warm: boolean;
  /** From the request (for example `moveend`) to the frame after the layers were applied. */
  readonly durationMs: number;
  /** Time spent querying, building descriptors, and applying layers inside the render callback. */
  readonly applyMs: number;
  readonly counts: MapRenderCounts;
}

export interface MapControllerInputs {
  readonly overlay: ScenarioOverlay | null;
  readonly baselineRoute: RouteResult | null;
  readonly floodSafeRoute: RouteResult | null;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  readonly selectedGaugeId: HwmId | null;
  readonly pickMode: PickMode;
  /** Draw dry roads and plain intersections (the graph mesh). Off by default. */
  readonly showGraphMesh: boolean;
  /**
   * Disabled intersections (any order). Their markers and the cues on their incident roads are drawn;
   * an empty list clears both sets at once. Compared by content, so a fresh array of the same ids is a no-op.
   */
  readonly disabledIntersectionIds: readonly IntersectionId[];
  /**
   * Discovered candidates in discovery order (the controller never re-sorts them). Pass an empty list
   * while discovery is pending, stale, failed, or empty; that clears the candidate set and any candidate popup.
   */
  readonly chokepoints: readonly ChokepointDescriptorInput[];
  readonly selectedChokepointId: IntersectionId | null;
}

/** Road impact of one flood gauge in the current scenario, for gauge tooltips and popups. */
export interface GaugeImpact {
  readonly rank: number;
  readonly floodedRoadLengthM: number;
  readonly floodedRoadCount: number;
}

export interface MapControllerCallbacks {
  /** Map click or gauge click while picking. `role` is the active pick mode (null when none). */
  onSelectIntersection?: (id: IntersectionId, role: PickMode) => void;
  onSelectGauge?: (hwmId: HwmId) => void;
  /** Candidate marker click (outside pick mode). The list and keyboard controls call the same callback with the same id. */
  onSelectChokepoint?: (intersectionId: IntersectionId) => void;
  /**
   * Resolves the shared detail view of an entity, built from the app's accepted state by the same typed
   * builders the `Non_Map_Detail_Surface` uses. Popups render exactly this view. Without it (or when it
   * returns null) the controller builds the view from its own inputs with the same view builders.
   */
  resolveDetail?: (target: DetailTarget) => DetailView | null;
  /** Hook for task 14.1: called after each render with the interaction-to-render time and drawn counts. */
  onViewportRendered?: (durationMs: number, counts: MapRenderCounts, timing: MapRenderTiming) => void;
}

export interface LeafletControllerOptions {
  /** Element Leaflet mounts into. Needs a real height. */
  readonly container: HTMLElement;
  /** Element that receives `data-map-ready` and the count data attributes. Defaults to `container`. */
  readonly statusElement?: HTMLElement;
  readonly viewportIndex: ViewportIndex;
  readonly indexes: GraphIndexes;
  /** Latest callbacks; read at call time so callers can swap them without recreating the map. */
  readonly getCallbacks?: () => MapControllerCallbacks;
  readonly initialInputs?: Partial<MapControllerInputs>;
  /**
   * Receives each render's duration and visible candidate counts (task 14.1). Defaults to the
   * process-wide `performanceMarks`; pass `null` to turn recording off.
   */
  readonly performanceRecorder?: PerformanceRecorder | null;
}

/** Layers currently held by each keyed set. All zero after `destroy()`. */
export interface LayerSetSizes {
  readonly roads: number;
  readonly intersections: number;
  readonly gauges: number;
  readonly halos: number;
  readonly disabledRoads: number;
  readonly disabledIntersections: number;
  readonly discoveredChokepoints: number;
  readonly popups: number;
}

export interface MapDiagnostics {
  readonly ready: boolean;
  readonly renderCount: number;
  readonly counts: MapRenderCounts | null;
  readonly lastTiming: MapRenderTiming | null;
  /** Most recent timings, oldest first (bounded). */
  readonly timings: readonly MapRenderTiming[];
  readonly zoom: number;
  readonly center: { readonly lat: number; readonly lon: number };
  readonly bounds: CoordinateBounds;
  readonly hasTileLayer: boolean;
  readonly layerSets: LayerSetSizes;
  /** True once `destroy()` ran; every later call is ignored. */
  readonly destroyed: boolean;
}

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Fraction of the viewport span added on each side so a small pan does not pop content in. */
const VIEWPORT_PAD_FRACTION = 0.2;
/** Flooded intersections are pinned (drawn below the intersection zoom gate) from this zoom. */
const FLOODED_PIN_MIN_ZOOM = 12;
const GAUGE_HIT_PX = 16;
const MIN_HIT_M = 30;
/** Floodwater halos stay at least this many pixels wide, so they are visible at the whole-network zoom. */
const MIN_HALO_RADIUS_PX = 3;
/** Pane for floodwater halos: above the tiles, below every road. */
const HALO_PANE = "haloPane";
const HALO_PANE_Z_INDEX = 405;
const GAUGE_RADIUS_PX = 5;
const GAUGE_SELECTED_RADIUS_PX = 7;
const MIN_ZOOM = 8;
const MAX_ZOOM = 19;
const TIMING_HISTORY = 200;
const NO_INPUTS: MapControllerInputs = Object.freeze({
  overlay: null,
  baselineRoute: null,
  floodSafeRoute: null,
  originId: null,
  destinationId: null,
  selectedGaugeId: null,
  pickMode: null,
  showGraphMesh: false,
  disabledIntersectionIds: Object.freeze([]) as readonly IntersectionId[],
  chokepoints: Object.freeze([]) as readonly ChokepointDescriptorInput[],
  selectedChokepointId: null,
});

/** Candidate markers: the better ranked a candidate, the higher it sits; the selected one is always on top. */
const CHOKEPOINT_SELECTED_Z_OFFSET = 10_000;
const CHOKEPOINT_RANK_Z_BASE = 1_000;

// `stressPane` carries a Canvas renderer for the excluded-road cues; its markers are DOM icons.
// `discoveryPane` holds DOM markers only.
const VECTOR_PANES = [
  HALO_PANE,
  "roadsPane",
  "frontierPane",
  "floodPane",
  "intersectionPane",
  "gaugePane",
  "stressPane",
  "selectionPane",
] as const;
type VectorPane = (typeof VECTOR_PANES)[number];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function pathOptions(style: PathStyle): L.PathOptions {
  return {
    color: style.color,
    weight: style.weight,
    opacity: style.opacity,
    dashArray: style.dashArray ?? undefined,
    lineCap: style.lineCap,
    lineJoin: style.lineJoin,
  };
}

function metersPerPixel(lat: number, zoom: number): number {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}

function toCoordinateBounds(bounds: L.LatLngBounds): CoordinateBounds {
  return { minLat: bounds.getSouth(), maxLat: bounds.getNorth(), minLon: bounds.getWest(), maxLon: bounds.getEast() };
}

function toLeafletBounds(bounds: CoordinateBounds): L.LatLngBoundsExpression {
  return [
    [bounds.minLat, bounds.minLon],
    [bounds.maxLat, bounds.maxLon],
  ];
}

function mark(name: string): void {
  try {
    performance.mark(name);
  } catch {
    // Timing is best effort and never affects rendering.
  }
}

function measure(name: string, start: number, end: number, detail: unknown): void {
  try {
    performance.measure(name, { start, end, detail });
  } catch {
    // Timing is best effort and never affects rendering.
  }
}

/** What a `KeyedLayerSet` needs from its container. `L.LayerGroup` satisfies it. */
export interface LayerSink {
  addLayer(layer: L.Layer): unknown;
  removeLayer(layer: L.Layer): unknown;
  clearLayers(): unknown;
}

/**
 * Keeps a Leaflet layer group in step with a list of descriptors. A descriptor
 * whose key is new is added, one whose signature changed is replaced, and one
 * that is no longer listed is removed. Unchanged descriptors cost one map lookup.
 */
export class KeyedLayerSet<D> {
  private readonly entries = new Map<string, { readonly sig: string; readonly layer: L.Layer }>();

  /**
   * `group` is where layers live: a Leaflet `LayerGroup`, or any object with the same three methods
   * (the popup set adapts the map's single popup slot).
   */
  constructor(
    private readonly group: LayerSink,
    private readonly build: (descriptor: D) => L.Layer,
    private readonly keyOf: (descriptor: D) => string,
    private readonly sigOf: (descriptor: D) => string,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  keys(): readonly string[] {
    return Array.from(this.entries.keys());
  }

  /**
   * Drops the entry holding `layer` without touching the sink. For layers Leaflet already removed
   * itself (a popup closed by its close button).
   */
  forget(layer: L.Layer): void {
    for (const [key, entry] of this.entries) {
      if (entry.layer === layer) this.entries.delete(key);
    }
  }

  sync(descriptors: readonly D[]): void {
    const seen = new Set<string>();
    for (const descriptor of descriptors) {
      const key = this.keyOf(descriptor);
      seen.add(key);
      const sig = this.sigOf(descriptor);
      const existing = this.entries.get(key);
      if (existing !== undefined) {
        if (existing.sig === sig) continue;
        this.group.removeLayer(existing.layer);
      }
      const layer = this.build(descriptor);
      this.group.addLayer(layer);
      this.entries.set(key, { sig, layer });
    }
    for (const [key, entry] of this.entries) {
      if (!seen.has(key)) {
        this.group.removeLayer(entry.layer);
        this.entries.delete(key);
      }
    }
  }

  clear(): void {
    this.group.clearLayers();
    this.entries.clear();
  }
}

/** One open popup. `serial` makes every open a new signature, so reopening always rebuilds the content. */
interface PopupDescriptor {
  readonly key: string;
  readonly serial: number;
  readonly lat: number;
  readonly lon: number;
  readonly options: L.PopupOptions;
  readonly content: HTMLElement;
}

/**
 * DOM form of a shared `DetailView`: the identifier as `<strong>`, every other fact as `<p>`. Each
 * value is assigned through `textContent`, so no graph-derived text can inject markup. Class names and
 * test ids match the previous popups (`intersection-popup`, `gauge-popup`, `chokepoint-popup`).
 */
export function renderDetailView(view: DetailView, doc: Document = document): HTMLElement {
  const root = doc.createElement("div");
  root.className = view.kind === "intersection" ? "intersection-popup" : `intersection-popup ${view.kind}-popup`;
  root.dataset["testid"] = `${view.kind}-popup`;
  root.dataset[view.kind === "gauge" ? "hwmId" : "intersectionId"] = String(view.entityId);
  root.dataset["coordinatesAvailable"] = view.coordinatesAvailable ? "true" : "false";
  view.rows.forEach((row, position) => {
    const element = doc.createElement(position === 0 ? "strong" : "p");
    const classes =
      position === 0
        ? ["intersection-popup__title"]
        : [row.id === "simulated-impact" ? "gauge-popup__impact" : "intersection-popup__detail"];
    if (row.tone === "flooded") classes.push("intersection-popup__state", "intersection-popup__state--flooded");
    element.className = classes.join(" ");
    element.dataset["rowId"] = row.id;
    element.textContent = row.text;
    root.appendChild(element);
  });
  return root;
}

function insideBounds(at: { readonly lat: number; readonly lon: number }, bounds: CoordinateBounds): boolean {
  return at.lat >= bounds.minLat && at.lat <= bounds.maxLat && at.lon >= bounds.minLon && at.lon <= bounds.maxLon;
}

function sameIds(a: readonly number[], b: readonly number[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/** Content signature of a candidate list: ids, ranks, counts, and labels in order. */
function chokepointSignature(list: readonly ChokepointDescriptorInput[]): string {
  return list
    .map(
      (c) =>
        `${c.intersectionId}:${c.rank}:${c.detachedCount}:${c.detachedPercentage ?? ""}:${c.impactLabel ?? ""}:${c.distanceDeltaM ?? ""}`,
    )
    .join("|");
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

export class LeafletController {
  private map: L.Map | null;
  private readonly container: HTMLElement;
  private readonly statusElement: HTMLElement;
  private readonly index: ViewportIndex;
  private readonly indexes: GraphIndexes;
  private readonly getCallbacks: () => MapControllerCallbacks;
  private readonly performanceRecorder: PerformanceRecorder | null;
  private readonly renderers = new Map<VectorPane, L.Canvas>();
  private readonly roadSets = new Map<"roadsPane" | "frontierPane" | "floodPane", KeyedLayerSet<MapProjection["roads"][MapPaneName][number]>>();
  private intersectionSet: KeyedLayerSet<
    MapProjection["intersections"][number] | MapProjection["floodedIntersections"][number]
  > | null = null;
  private gaugeSet: KeyedLayerSet<GaugeMarkerDescriptor> | null = null;
  private haloSet: KeyedLayerSet<FloodHaloDescriptor & { readonly radiusPx: number }> | null = null;
  private disabledRoadSet: KeyedLayerSet<DisabledRoadDescriptor> | null = null;
  private disabledIntersectionSet: KeyedLayerSet<DisabledIntersectionDescriptor> | null = null;
  private discoveredChokepointSet: KeyedLayerSet<ChokepointDescriptor> | null = null;
  /** The one open popup, keyed by `<kind>:<id>`. Its sink is the map's popup slot. */
  private popupSet: KeyedLayerSet<PopupDescriptor> | null = null;
  private popupSerial = 0;
  private gaugeImpact: ReadonlyMap<HwmId, GaugeImpact> = new Map();
  private popupKeyHandler: ((event: KeyboardEvent) => void) | null = null;
  private selectionGroup: L.LayerGroup | null = null;
  private tileLayer: L.TileLayer | null = null;
  private resizeObserver: ResizeObserver | null = null;
  /** Latest projection's candidate descriptors (every drawable candidate), for popups. */
  private chokepointDescriptors: ReadonlyMap<IntersectionId, ChokepointDescriptor> = new Map();

  private inputs: MapControllerInputs;
  private selectionVersion = 0;
  private renderedSelectionVersion = -1;

  private frameHandle: number | null = null;
  /** Post-layout frames that report timing; cancelled with the render frame on destroy. */
  private readonly paintHandles = new Set<number>();
  private pendingSince: number | null = null;
  private readonly pendingTriggers = new Set<MapRenderTrigger>();
  private fitted = false;
  private destroyed = false;
  private ready = false;
  private renderCount = 0;
  private lastCounts: MapRenderCounts | null = null;
  private readonly timings: MapRenderTiming[] = [];

  private cachedOverlay: ScenarioOverlay | null = null;
  private overlayRoads: ReadonlySet<number> = new Set();
  private overlayFlooded: ReadonlySet<IntersectionId> = new Set();
  private priorityRoadsKey: readonly unknown[] = [];
  private priorityRoads: ReadonlySet<number> = new Set();

  /** Incident ROAD ordinals and priority sets for the current disabled and selected ids. */
  private stressKey: readonly unknown[] = [];
  private incidentOrdinals: readonly number[] = [];
  private stressPriority: StressPriority = { roadOrdinals: new Set(), intersectionIds: new Set() };
  private mergedPriorityKey: readonly unknown[] = [];
  private mergedPriorityRoads: ReadonlySet<number> = new Set();

  constructor(options: LeafletControllerOptions) {
    this.container = options.container;
    this.statusElement = options.statusElement ?? options.container;
    this.index = options.viewportIndex;
    this.indexes = options.indexes;
    this.getCallbacks = options.getCallbacks ?? (() => ({}));
    this.performanceRecorder = options.performanceRecorder === undefined ? performanceMarks : options.performanceRecorder;
    this.inputs = { ...NO_INPUTS, ...options.initialInputs };

    const map = L.map(this.container, {
      preferCanvas: true,
      // The map controls in MapView replace Leaflet's zoom buttons.
      zoomControl: false,
      // Arrow keys pan and +/- zoom while the map container has focus (it gets tabindex 0).
      keyboard: true,
      keyboardPanDelta: 80,
      attributionControl: true,
      minZoom: MIN_ZOOM,
      maxZoom: MAX_ZOOM,
      zoomSnap: 0.5,
      zoomDelta: 1,
      worldCopyJump: false,
      inertia: !prefersReducedMotion(),
      zoomAnimation: !prefersReducedMotion(),
      fadeAnimation: false,
      markerZoomAnimation: false,
    });
    this.map = map;
    map.attributionControl.setPrefix(false);

    for (const name of MAP_PANES) {
      const pane = map.createPane(name);
      pane.style.zIndex = String(MAP_PANE_Z_INDEX[name]);
      pane.classList.add("flood-map-pane");
      // Gauge pins are clickable and have tooltips, so their canvas must receive pointer events.
      if (name === "gaugePane") pane.classList.add("flood-map-pane--interactive");
    }
    const haloPane = map.createPane(HALO_PANE);
    haloPane.style.zIndex = String(HALO_PANE_Z_INDEX);
    haloPane.classList.add("flood-map-pane");
    for (const name of VECTOR_PANES) {
      this.renderers.set(name, L.canvas({ pane: name, padding: 0.3 }));
    }

    // The one basemap: CARTO Dark Matter. Tiles are the only network requests the map makes.
    this.tileLayer = L.tileLayer(basemapTileUrl(), {
      pane: "basePane",
      attribution: BASEMAP_ATTRIBUTION,
      subdomains: BASEMAP_SUBDOMAINS as unknown as string[],
      maxZoom: MAX_ZOOM,
      detectRetina: true,
    }).addTo(map);

    const haloRenderer = this.renderers.get(HALO_PANE) as L.Canvas;
    this.haloSet = new KeyedLayerSet(
      L.layerGroup().addTo(map),
      (halo) =>
        L.circleMarker([halo.lat, halo.lon], {
          pane: HALO_PANE,
          renderer: haloRenderer,
          interactive: false,
          radius: halo.radiusPx,
          stroke: false,
          fill: true,
          fillColor: halo.fillColor,
          fillOpacity: halo.fillOpacity,
        }),
      (halo) => String(halo.intersectionId),
      (halo) => String(halo.radiusPx),
    );

    for (const name of ["roadsPane", "frontierPane", "floodPane"] as const) {
      const group = L.layerGroup().addTo(map);
      const renderer = this.renderers.get(name) as L.Canvas;
      this.roadSets.set(
        name,
        new KeyedLayerSet(
          group,
          (road) =>
            L.polyline(road.latLngs as unknown as L.LatLngTuple[], {
              ...pathOptions(road.style),
              pane: name,
              renderer,
              interactive: false,
              smoothFactor: 0,
            }),
          (road) => String(road.ordinal),
          (road) => road.status,
        ),
      );
    }

    const intersectionRenderer = this.renderers.get("intersectionPane") as L.Canvas;
    this.intersectionSet = new KeyedLayerSet(
      L.layerGroup().addTo(map),
      (item) =>
        item.kind === "flooded-intersection"
          ? L.circleMarker([item.lat, item.lon], {
              pane: "intersectionPane",
              renderer: intersectionRenderer,
              interactive: false,
              radius: item.radius,
              color: item.color,
              weight: item.weight,
              dashArray: item.dashArray,
              fill: item.fill,
            })
          : L.circleMarker([item.lat, item.lon], {
              pane: "intersectionPane",
              renderer: intersectionRenderer,
              interactive: false,
              radius: item.radius,
              color: item.color,
              weight: item.weight,
              fill: item.fill,
              fillColor: item.color,
              fillOpacity: 0.8,
            }),
      (item) => `${item.kind === "flooded-intersection" ? "f" : "i"}${item.intersectionId}`,
      (item) => item.kind,
    );

    this.gaugeSet = new KeyedLayerSet(
      L.layerGroup().addTo(map),
      (gauge) => this.createGaugeMarker(gauge),
      (gauge) => String(gauge.hwmId),
      (gauge) => `${gauge.size}:${gauge.selected}`,
    );
    this.selectionGroup = L.layerGroup().addTo(map);

    // FloodLine stress and discovery sets. Created once; viewport and input changes only sync them.
    const stressRenderer = this.renderers.get("stressPane") as L.Canvas;
    this.disabledRoadSet = new KeyedLayerSet(
      L.layerGroup().addTo(map),
      (road) =>
        L.polyline(road.latLngs as unknown as L.LatLngTuple[], {
          ...pathOptions(road.style),
          pane: "stressPane",
          renderer: stressRenderer,
          interactive: false,
          smoothFactor: 0,
        }),
      (road) => String(road.ordinal),
      (road) => road.scenarioStatus,
    );
    this.disabledIntersectionSet = new KeyedLayerSet(
      L.layerGroup().addTo(map),
      (item) =>
        L.marker([item.lat, item.lon], {
          pane: "stressPane",
          interactive: false,
          keyboard: false,
          icon: createDisabledIntersectionIcon(item),
        }),
      (item) => String(item.intersectionId),
      () => "disabled",
    );
    this.discoveredChokepointSet = new KeyedLayerSet(
      L.layerGroup().addTo(map),
      (item) => this.createChokepointMarker(item),
      (item) => String(item.intersectionId),
      (item) => `${item.rank}|${item.label}|${item.detachedCount}|${item.selected}`,
    );
    this.popupSet = new KeyedLayerSet(
      {
        addLayer: (popup) => map.openPopup(popup as L.Popup),
        removeLayer: (popup) => map.closePopup(popup as L.Popup),
        clearLayers: () => map.closePopup(),
      },
      (popup) => L.popup(popup.options).setLatLng([popup.lat, popup.lon]).setContent(popup.content),
      (popup) => popup.key,
      (popup) => String(popup.serial),
    );

    map.on("moveend", this.onViewportChanged);
    map.on("zoomend", this.onViewportChanged);
    map.on("click", this.onMapClick);
    map.on("popupclose", this.onPopupClose);

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.onResize());
      this.resizeObserver.observe(this.container);
    }

    this.statusElement.dataset["mapReady"] = "false";
    this.publishStatus();

    // Leaflet needs a view before it can report bounds. Use the audited center
    // first; the fit below refines it once the container has a size.
    const bounds = GRAPH_CONTRACT.coordinateBounds;
    map.setView(
      [(bounds.minLat + bounds.maxLat) / 2, (bounds.minLon + bounds.maxLon) / 2],
      MIN_ZOOM + 2,
      { animate: false },
    );
    this.tryInitialFit();
    this.requestRender("initial");
  }

  // ----- public API ---------------------------------------------------------

  /** Applies new inputs and schedules one batched render. Unchanged inputs schedule nothing. */
  update(next: Partial<MapControllerInputs>): void {
    if (this.destroyed) return;
    const previous = this.inputs;
    const merged: { -readonly [K in keyof MapControllerInputs]: MapControllerInputs[K] } = { ...previous, ...next };

    // Stress and discovery inputs are compared by content. A caller that rebuilds the same list on
    // every state change neither schedules a render nor replaces any layer. An unchanged list keeps
    // the previous array, so the controller's caches compare by reference.
    const disabledChanged = !sameIds(previous.disabledIntersectionIds, merged.disabledIntersectionIds);
    if (!disabledChanged) merged.disabledIntersectionIds = previous.disabledIntersectionIds;
    const chokepointsChanged =
      merged.chokepoints !== previous.chokepoints &&
      chokepointSignature(previous.chokepoints) !== chokepointSignature(merged.chokepoints);
    if (!chokepointsChanged) merged.chokepoints = previous.chokepoints;
    this.inputs = merged;

    // Clear paths run now, not on the next frame: restore-all and reset-demo (no disabled ids),
    // empty, pending, or rejected discovery (no candidates), and any change that could leave an open
    // popup describing something that is gone.
    if (disabledChanged && merged.disabledIntersectionIds.length === 0) this.clearDisabledLayerSets();
    if (chokepointsChanged && merged.chokepoints.length === 0) this.clearDiscoveredLayerSets();
    if (disabledChanged || chokepointsChanged) this.closePopups();

    const selectionChanged =
      merged.baselineRoute !== previous.baselineRoute ||
      merged.floodSafeRoute !== previous.floodSafeRoute ||
      merged.originId !== previous.originId ||
      merged.destinationId !== previous.destinationId ||
      merged.selectedGaugeId !== previous.selectedGaugeId;
    if (selectionChanged) this.selectionVersion += 1;
    const candidateSelectionChanged = merged.selectedChokepointId !== previous.selectedChokepointId;

    // A changed stress overlay or candidate set renders like a scenario change. Candidate, gauge, and
    // endpoint selection render as selection changes. Requests inside one frame coalesce.
    if (
      merged.overlay !== previous.overlay ||
      merged.showGraphMesh !== previous.showGraphMesh ||
      disabledChanged ||
      chokepointsChanged
    ) {
      this.requestRender("scenario");
    } else if (selectionChanged || candidateSelectionChanged) {
      this.requestRender("selection");
    }
  }

  /** Road impact per gauge for tooltips and popups. Read when a tooltip or popup opens. */
  setGaugeImpact(impact: ReadonlyMap<HwmId, GaugeImpact>): void {
    if (this.destroyed) return;
    this.gaugeImpact = impact;
  }

  /** Centers the map on a coordinate, keeping the zoom unless one is given. Invalid coordinates are ignored. */
  panTo(lat: number, lon: number, zoom?: number): void {
    if (this.map === null || !isRenderableCoordinate(lat, lon)) return;
    const target = zoom === undefined ? this.map.getZoom() : Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
    this.map.setView([lat, lon], target, { animate: !prefersReducedMotion() });
  }

  /** Fits the view to the audited bounds (or to `bounds`). */
  fitToBounds(bounds: CoordinateBounds = GRAPH_CONTRACT.coordinateBounds): void {
    if (this.map === null) return;
    this.map.fitBounds(toLeafletBounds(bounds), { animate: false, padding: [12, 12] });
    this.fitted = true;
  }

  /** Runs any scheduled render now. For tests and release verification. */
  flush(): void {
    if (this.destroyed || this.frameHandle === null) return;
    cancelAnimationFrame(this.frameHandle);
    this.frameHandle = null;
    this.runRender();
  }

  getMap(): L.Map | null {
    return this.map;
  }

  getDiagnostics(): MapDiagnostics {
    const map = this.map;
    const center = map?.getCenter();
    let roads = 0;
    for (const set of this.roadSets.values()) roads += set.size;
    return {
      layerSets: {
        roads,
        intersections: this.intersectionSet?.size ?? 0,
        gauges: this.gaugeSet?.size ?? 0,
        halos: this.haloSet?.size ?? 0,
        disabledRoads: this.disabledRoadSet?.size ?? 0,
        disabledIntersections: this.disabledIntersectionSet?.size ?? 0,
        discoveredChokepoints: this.discoveredChokepointSet?.size ?? 0,
        popups: this.popupSet?.size ?? 0,
      },
      destroyed: this.destroyed,
      ready: this.ready,
      renderCount: this.renderCount,
      counts: this.lastCounts,
      lastTiming: this.timings.length > 0 ? (this.timings[this.timings.length - 1] as MapRenderTiming) : null,
      timings: this.timings.slice(),
      zoom: map?.getZoom() ?? Number.NaN,
      center: { lat: center?.lat ?? Number.NaN, lon: center?.lng ?? Number.NaN },
      bounds: map === null ? GRAPH_CONTRACT.coordinateBounds : toCoordinateBounds(map.getBounds()),
      hasTileLayer: this.tileLayer !== null,
    };
  }

  /**
   * Cancels pending frames, disconnects the resize observer, closes popups, clears every keyed layer
   * set, detaches the map listeners, releases the renderers, and removes the Leaflet map exactly once.
   * Safe to call twice (React StrictMode mounts twice). Every later call on the controller is ignored.
   */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.ready = false;
    if (this.frameHandle !== null) {
      cancelAnimationFrame(this.frameHandle);
      this.frameHandle = null;
    }
    for (const handle of this.paintHandles) cancelAnimationFrame(handle);
    this.paintHandles.clear();
    this.pendingSince = null;
    this.pendingTriggers.clear();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    const map = this.map;
    if (map !== null) {
      map.off("moveend", this.onViewportChanged);
      map.off("zoomend", this.onViewportChanged);
      map.off("click", this.onMapClick);
      map.off("popupclose", this.onPopupClose);
    }
    // Popup first (it closes through the map), then every other layer set, while the map still exists.
    this.removePopupKeys();
    this.clearAllLayerSets();
    this.map = null;
    if (map !== null) map.remove();
    this.roadSets.clear();
    this.renderers.clear();
    this.intersectionSet = null;
    this.gaugeSet = null;
    this.haloSet = null;
    this.disabledRoadSet = null;
    this.disabledIntersectionSet = null;
    this.discoveredChokepointSet = null;
    this.popupSet = null;
    this.chokepointDescriptors = new Map();
    this.selectionGroup = null;
    this.tileLayer = null;
    this.gaugeImpact = new Map();
    delete this.statusElement.dataset["mapReady"];
  }

  /**
   * Explicit `clear()` on every keyed set, then the selection group. The one place that lists all of
   * them, so no clear path can miss one.
   */
  private clearAllLayerSets(): void {
    this.popupSet?.clear();
    this.discoveredChokepointSet?.clear();
    this.disabledIntersectionSet?.clear();
    this.disabledRoadSet?.clear();
    for (const set of this.roadSets.values()) set.clear();
    this.intersectionSet?.clear();
    this.gaugeSet?.clear();
    this.haloSet?.clear();
    this.selectionGroup?.clearLayers();
  }

  /** Restore-all and reset-demo: no disabled intersection remains, so neither marker nor road cue may. */
  private clearDisabledLayerSets(): void {
    this.disabledRoadSet?.clear();
    this.disabledIntersectionSet?.clear();
  }

  /** Empty, pending, stale, failed, or superseded discovery: no candidate marker or candidate popup may remain. */
  private clearDiscoveredLayerSets(): void {
    this.discoveredChokepointSet?.clear();
    this.chokepointDescriptors = new Map();
    this.closeStaleCandidatePopup();
  }

  /** Closes the open popup and drops the key handler that belongs to it. */
  private closePopups(): void {
    this.popupSet?.clear();
    this.removePopupKeys();
  }

  // ----- events -------------------------------------------------------------

  private readonly onViewportChanged = (): void => {
    this.requestRender("viewport");
  };

  private onResize(): void {
    const map = this.map;
    if (map === null || this.destroyed) return;
    map.invalidateSize({ pan: false, animate: false });
    if (!this.fitted) this.tryInitialFit();
    this.requestRender("resize");
  }

  /** Leaflet closed a popup (close button, Escape, map click, or a replacement). Forget it and its key handler. */
  private readonly onPopupClose = (event: L.PopupEvent): void => {
    this.popupSet?.forget(event.popup);
    if ((this.popupSet?.size ?? 0) === 0) this.removePopupKeys();
  };

  private readonly onMapClick = (event: L.LeafletMouseEvent): void => {
    const map = this.map;
    if (map === null || this.destroyed) return;
    const { lat, lng: lon } = event.latlng;
    const callbacks = this.getCallbacks();
    const mpp = metersPerPixel(lat, map.getZoom());
    const role = this.inputs.pickMode;

    if (role === null) {
      const gauge = selectNearestGauge(this.index, lat, lon, { maxDistanceM: Math.max(MIN_HIT_M, mpp * GAUGE_HIT_PX) });
      if (gauge !== null) {
        callbacks.onSelectGauge?.(gauge.hwmId);
        this.openGaugePopup(gauge.hwmId);
        return;
      }
    }
    // A click anywhere snaps to the nearest intersection, however far away it is.
    const hit = selectNearestIntersection(this.indexes, lat, lon);
    if (hit === null) {
      this.closePopups();
      return;
    }
    callbacks.onSelectIntersection?.(hit.id, role);
    // Outside pick mode the click opens a popup with one-click endpoint buttons.
    if (role === null && callbacks.onSelectIntersection !== undefined) this.openIntersectionPopup(hit.id, hit.lat, hit.lon);
  };

  /** The shared view for a popup: the app's resolver first, then the controller's own inputs. */
  private detailFor(target: DetailTarget): DetailView {
    const resolved = this.getCallbacks().resolveDetail?.(target) ?? null;
    return resolved ?? this.defaultDetail(target);
  }

  /**
   * The same typed models and view builders as the app's selectors, filled from the controller's inputs.
   * Used when no resolver is wired (tests, standalone map) or the resolver has no result.
   */
  private defaultDetail(target: DetailTarget): DetailView {
    const inputs = this.inputs;
    const statusOf = (id: IntersectionId): string => inputs.overlay?.nodeState.get(id) ?? "unknown";
    const locate = (id: IntersectionId) => {
      const node = this.indexes.intersectionById.get(id);
      const available = node !== undefined && isRenderableCoordinate(node.lat, node.lon);
      return {
        latitude: available ? node.lat : null,
        longitude: available ? node.lon : null,
        coordinatesAvailable: available,
      };
    };
    switch (target.kind) {
      case "gauge": {
        const impact = this.gaugeImpact.get(target.id);
        const linked = this.index.gaugeIntersectionId(target.id);
        if (impact === undefined || linked === null) return unavailableDetailView(target, "Road impact not available yet");
        return gaugeDetailView({
          gaugeId: target.id,
          linkedIntersectionId: linked,
          ...locate(linked),
          rank: impact.rank,
          simulatedImpact: impact.floodedRoadLengthM,
          scenarioStatus: statusOf(linked),
          disabled: inputs.disabledIntersectionIds.includes(linked),
          selected: target.selected ?? inputs.selectedGaugeId === target.id,
        });
      }
      case "chokepoint": {
        const input = inputs.chokepoints.find((item) => item.intersectionId === target.id);
        if (input === undefined) return unavailableDetailView(target, "Candidate details are not available for the current results.");
        return chokepointDetailView({
          kind: "chokepoint",
          intersectionId: target.id,
          ...locate(target.id),
          scenarioStatus: statusOf(target.id),
          disabled: inputs.disabledIntersectionIds.includes(target.id),
          candidate: chokepointFactsFromInput(input),
        });
      }
      case "intersection": {
        const input = inputs.chokepoints.find((item) => item.intersectionId === target.id);
        return intersectionDetailView({
          kind: "intersection",
          intersectionId: target.id,
          ...locate(target.id),
          scenarioStatus: statusOf(target.id),
          disabled: inputs.disabledIntersectionIds.includes(target.id),
          candidate: input === undefined ? null : chokepointFactsFromInput(input),
        });
      }
    }
  }

  private removePopupKeys(): void {
    if (this.popupKeyHandler !== null) document.removeEventListener("keydown", this.popupKeyHandler);
    this.popupKeyHandler = null;
  }

  /**
   * Popup for an intersection with Set as Origin (O) and Set as Destination (D) buttons. The O and D
   * keys press them while the popup is open. Content is built with DOM calls and `textContent`, never
   * HTML strings, so no data can inject markup.
   */
  private openIntersectionPopup(id: IntersectionId, lat: number, lon: number): void {
    const map = this.map;
    if (map === null || !isRenderableCoordinate(lat, lon)) return;
    const root = renderDetailView(this.detailFor({ kind: "intersection", id }));

    const choose = (role: "origin" | "destination"): void => {
      if (this.destroyed) return;
      this.getCallbacks().onSelectIntersection?.(id, role);
      this.closePopups();
    };
    const actions = document.createElement("div");
    actions.className = "intersection-popup__actions";
    const makeButton = (label: string, role: "origin" | "destination", testId: string): HTMLButtonElement => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `intersection-popup__button intersection-popup__button--${role}`;
      button.textContent = label;
      button.dataset["testid"] = testId;
      button.addEventListener("click", () => choose(role));
      return button;
    };
    actions.appendChild(makeButton("Set as Origin (O)", "origin", "popup-set-origin"));
    actions.appendChild(makeButton("Set as Destination (D)", "destination", "popup-set-destination"));
    root.appendChild(actions);

    const onKey = (event: KeyboardEvent): void => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      const key = event.key.toLowerCase();
      if (key === "o") choose("origin");
      else if (key === "d") choose("destination");
    };

    // Opening replaces the previous popup, whose close removes the previous key handler. The new
    // handler is installed afterwards; `onPopupClose` removes it when this popup closes.
    this.showPopup(
      `intersection:${id}`,
      lat,
      lon,
      root,
      { className: "flood-popup", closeButton: true, autoPan: true, minWidth: 210, maxWidth: 280, offset: [0, -4] },
    );
    this.removePopupKeys();
    this.popupKeyHandler = onKey;
    document.addEventListener("keydown", onKey);
  }

  /**
   * Opens `content` in the one popup slot, replacing any open popup. The popup lives in `popupSet`, so
   * every clear path (candidate or stress change, destroy) closes it.
   */
  private showPopup(key: string, lat: number, lon: number, content: HTMLElement, options: L.PopupOptions): void {
    const set = this.popupSet;
    if (set === null || this.destroyed) return;
    this.popupSerial += 1;
    set.sync([{ key, serial: this.popupSerial, lat, lon, options, content }]);
  }

  /** Text of a gauge's road impact, for its tooltip and popup. */
  private describeGaugeImpact(hwmId: HwmId): string {
    const impact = this.gaugeImpact.get(hwmId);
    if (impact === undefined) return "Road impact not available yet";
    if (impact.floodedRoadCount === 0) return "No flooded roads within one road hop";
    const edges = `${impact.floodedRoadCount} ${impact.floodedRoadCount === 1 ? "edge" : "edges"} severed`;
    return `${formatDistance(impact.floodedRoadLengthM)} flooded road, ${edges}`;
  }

  /**
   * Popup for a flood gauge: exactly the `GaugeDetailSurface` fields (gauge id, linked intersection,
   * coordinates, rank, simulated impact, scenario and disabled status, selected state) from the shared view.
   */
  private openGaugePopup(hwmId: HwmId): void {
    const map = this.map;
    const at = this.index.gaugeCoordinate(hwmId);
    if (map === null || at === null) return;
    // A popup is opened by a selection, so the gauge is shown as selected even before the app's state
    // update has rendered.
    const root = renderDetailView(this.detailFor({ kind: "gauge", id: hwmId, selected: true }));

    this.removePopupKeys();
    this.showPopup(`gauge:${hwmId}`, at.lat, at.lon, root, {
      className: "flood-popup",
      closeButton: true,
      autoPan: true,
      minWidth: 190,
      maxWidth: 280,
      offset: [0, -4],
    });
  }

  /**
   * Popup for a discovered candidate: id, coordinates, scenario and disabled status, detached count,
   * route-aware label, route delta when known, and the 500 m detour policy. Rendered from the shared
   * `DetailView`, so every value is assigned through `textContent` and matches the `Non_Map_Detail_Surface`.
   */
  private openChokepointPopup(id: IntersectionId): void {
    const descriptor = this.chokepointDescriptors.get(id);
    if (descriptor === undefined || this.map === null) return;
    const root = renderDetailView(this.detailFor({ kind: "chokepoint", id }));

    this.removePopupKeys();
    this.showPopup(`chokepoint:${id}`, descriptor.lat, descriptor.lon, root, {
      className: "flood-popup",
      closeButton: true,
      autoPan: true,
      minWidth: 210,
      maxWidth: 280,
      offset: [0, -4],
    });
  }

  /** Candidate marker: ranked diamond in `discoveryPane`. A click selects it through the shared callback. */
  private createChokepointMarker(descriptor: ChokepointDescriptor): L.Marker {
    const marker = L.marker([descriptor.lat, descriptor.lon], {
      pane: "discoveryPane",
      icon: createChokepointIcon(descriptor),
      // Keyboard users select candidates with the map's candidate controls and the lists, which call
      // the same callback. Making every marker a tab stop would bury the map controls.
      keyboard: false,
      riseOnHover: false,
      zIndexOffset: descriptor.selected
        ? CHOKEPOINT_SELECTED_Z_OFFSET
        : Math.max(0, CHOKEPOINT_RANK_Z_BASE - descriptor.rank),
      bubblingMouseEvents: false,
    });
    marker.on("add", () => {
      const element = marker.getElement();
      if (element === undefined) return;
      element.setAttribute("role", "img");
      element.setAttribute("aria-label", descriptor.ariaLabel);
      element.dataset["testid"] = "chokepoint-marker";
      element.dataset["intersectionId"] = String(descriptor.intersectionId);
      element.dataset["selected"] = descriptor.selected ? "true" : "false";
    });
    // A DOM node, not a string: Leaflet assigns string tooltip content as HTML.
    marker.bindTooltip(
      () => {
        const text = document.createElement("span");
        text.textContent = descriptor.ariaLabel;
        return text;
      },
      { direction: "top", offset: [0, -10], className: "flood-tooltip" },
    );
    marker.on("click", () => {
      if (this.destroyed) return;
      const callbacks = this.getCallbacks();
      const role = this.inputs.pickMode;
      // While an endpoint is being picked, a candidate is just an intersection.
      if (role !== null) {
        callbacks.onSelectIntersection?.(descriptor.intersectionId, role);
        return;
      }
      callbacks.onSelectChokepoint?.(descriptor.intersectionId);
      this.openChokepointPopup(descriptor.intersectionId);
    });
    return marker;
  }

  // ----- scheduling ---------------------------------------------------------

  private tryInitialFit(): void {
    const map = this.map;
    if (map === null) return;
    const size = map.getSize();
    if (size.x <= 0 || size.y <= 0) return;
    this.fitToBounds();
  }

  private requestRender(trigger: MapRenderTrigger): void {
    if (this.destroyed || this.map === null) return;
    this.pendingTriggers.add(trigger);
    if (this.pendingSince === null) this.pendingSince = now();
    if (this.frameHandle !== null) return;
    this.frameHandle = requestAnimationFrame(() => {
      this.frameHandle = null;
      this.runRender();
    });
  }

  private runRender(): void {
    const map = this.map;
    if (map === null || this.destroyed) return;
    const since = this.pendingSince ?? now();
    const triggers = new Set(this.pendingTriggers);
    this.pendingSince = null;
    this.pendingTriggers.clear();

    const warm = this.renderCount > 0;
    const trigger: MapRenderTrigger = !warm
      ? "initial"
      : triggers.has("viewport")
        ? "viewport"
        : triggers.has("scenario")
          ? "scenario"
          : triggers.has("resize")
            ? "resize"
            : "selection";
    const applyStart = now();
    const counts = this.applyLayers(map);
    const applyMs = now() - applyStart;
    this.renderCount += 1;
    this.lastCounts = counts;
    this.publishStatus();

    // Leaflet's Canvas renderer repaints in its own animation frame, which was
    // queued while the layers were applied above. This callback runs after it,
    // so the duration covers the painted frame.
    let paintHandle = -1;
    let painted = false;
    paintHandle = requestAnimationFrame(() => {
      painted = true;
      this.paintHandles.delete(paintHandle);
      if (this.destroyed) return;
      const end = now();
      const timing: MapRenderTiming = { trigger, warm, durationMs: end - since, applyMs, counts };
      this.recordTiming(timing, since, end);
      if (!this.ready) {
        this.ready = true;
        mark(MAP_PERFORMANCE_MARKS.ready);
      }
      this.publishStatus();
      this.getCallbacks().onViewportRendered?.(timing.durationMs, counts, timing);
    });
    if (!painted) this.paintHandles.add(paintHandle);
  }

  private recordTiming(timing: MapRenderTiming, start: number, end: number): void {
    this.timings.push(timing);
    if (this.timings.length > TIMING_HISTORY) this.timings.splice(0, this.timings.length - TIMING_HISTORY);
    const name = !timing.warm
      ? MAP_PERFORMANCE_MARKS.initialRender
      : timing.trigger === "viewport"
        ? MAP_PERFORMANCE_MARKS.viewportInteraction
        : MAP_PERFORMANCE_MARKS.warmRender;
    measure(name, start, end, { trigger: timing.trigger, warm: timing.warm, applyMs: timing.applyMs, counts: timing.counts });
    try {
      this.performanceRecorder?.recordMapRender(timing);
    } catch {
      // Instrumentation must never affect rendering.
    }
  }

  private publishStatus(): void {
    const data = this.statusElement.dataset;
    const counts = this.lastCounts;
    data["mapReady"] = this.ready ? "true" : "false";
    data["renderCount"] = String(this.renderCount);
    if (counts !== null) {
      data["roadCount"] = String(counts.roads);
      data["frontierRoadCount"] = String(counts.frontierRoads);
      data["submergedRoadCount"] = String(counts.submergedRoads);
      data["intersectionCount"] = String(counts.intersections);
      data["floodedIntersectionCount"] = String(counts.floodedIntersections);
      data["gaugeCount"] = String(counts.gauges);
      data["routeCount"] = String(counts.routes);
      data["disabledIntersectionCount"] = String(counts.disabledIntersections);
      data["disabledRoadCount"] = String(counts.disabledRoads);
      data["chokepointCount"] = String(counts.chokepoints);
      data["stressOmittedCount"] = String(counts.stressOmissions.total);
      data["zoom"] = String(counts.zoom);
    }
    const last = this.timings[this.timings.length - 1];
    if (last !== undefined) data["lastRenderMs"] = last.durationMs.toFixed(1);
  }

  // ----- rendering ----------------------------------------------------------

  private overlayCaches(overlay: ScenarioOverlay | null): void {
    if (overlay === this.cachedOverlay) return;
    this.cachedOverlay = overlay;
    this.priorityRoadsKey = [];
    if (overlay === null) {
      this.overlayRoads = new Set();
      this.overlayFlooded = new Set();
      return;
    }
    // Roads that are not dry stay visible when the viewport has to be thinned.
    const roads = new Set<number>(overlay.submergedRoadOrdinals);
    for (const [ordinal, status] of overlay.roadState) if (status === "frontier") roads.add(ordinal);
    this.overlayRoads = roads;
    this.overlayFlooded = new Set(overlay.floodedIntersectionIds);
  }

  private currentPriorityRoads(): ReadonlySet<number> {
    const { overlay, baselineRoute, floodSafeRoute } = this.inputs;
    const key = [overlay, baselineRoute, floodSafeRoute];
    if (key.every((value, i) => value === this.priorityRoadsKey[i])) return this.priorityRoads;
    const routeRoads = [...(baselineRoute?.roadOrdinals ?? []), ...(floodSafeRoute?.roadOrdinals ?? [])];
    if (routeRoads.length === 0) {
      this.priorityRoads = this.overlayRoads;
    } else {
      const merged = new Set<number>(this.overlayRoads);
      for (const ordinal of routeRoads) merged.add(ordinal);
      this.priorityRoads = merged;
    }
    this.priorityRoadsKey = key;
    return this.priorityRoads;
  }

  /**
   * Incident ROAD ordinals of the disabled intersections plus the priority sets that keep disabled and
   * selected-candidate content alive when the mesh is thinned. Cached on the input identities.
   */
  private currentStress(): { readonly incidentOrdinals: readonly number[]; readonly priority: StressPriority } {
    const { disabledIntersectionIds, selectedChokepointId } = this.inputs;
    const key = [disabledIntersectionIds, selectedChokepointId];
    if (!key.every((value, i) => value === this.stressKey[i])) {
      this.incidentOrdinals = projectIncidentRoadOrdinals(disabledIntersectionIds, this.indexes);
      this.stressPriority = buildStressPriority({
        disabledIntersectionIds,
        incidentRoadOrdinals: this.incidentOrdinals,
        selectedChokepointId,
      });
      this.stressKey = key;
    }
    return { incidentOrdinals: this.incidentOrdinals, priority: this.stressPriority };
  }

  /** Overlay and route priority roads plus the incident roads, cached on both identities. */
  private priorityRoadsWithStress(stress: StressPriority): ReadonlySet<number> {
    const base = this.currentPriorityRoads();
    const key = [base, stress];
    if (!key.every((value, i) => value === this.mergedPriorityKey[i])) {
      this.mergedPriorityRoads = mergePrioritySet(base, stress.roadOrdinals);
      this.mergedPriorityKey = key;
    }
    return this.mergedPriorityRoads;
  }

  private pinnedIntersections(zoom: number): ReadonlySet<IntersectionId> {
    const { originId, destinationId } = this.inputs;
    const endpoints: IntersectionId[] = [];
    if (originId !== null) endpoints.push(originId);
    if (destinationId !== null) endpoints.push(destinationId);
    const pinFlooded = zoom >= FLOODED_PIN_MIN_ZOOM && this.overlayFlooded.size > 0;
    if (!pinFlooded) return new Set(endpoints);
    if (endpoints.length === 0) return this.overlayFlooded;
    const merged = new Set<IntersectionId>(this.overlayFlooded);
    for (const id of endpoints) merged.add(id);
    return merged;
  }

  private applyLayers(map: L.Map): MapRenderCounts {
    const inputs = this.inputs;
    this.overlayCaches(inputs.overlay);
    const zoom = map.getZoom();
    const bounds = padBounds(toCoordinateBounds(map.getBounds()), VIEWPORT_PAD_FRACTION);

    const mesh = inputs.showGraphMesh;
    // Without the mesh only roads that are not dry are drawn, and no plain intersection is drawn.
    const nonDry = (ordinal: number): boolean => {
      const status = inputs.overlay?.roadState.get(ordinal) ?? this.index.roadSegment(ordinal)?.status ?? "dry";
      return status !== "dry";
    };
    const stress = this.currentStress();
    const query = this.index.queryViewport(bounds, {
      zoom,
      priorityRoadOrdinals: this.priorityRoadsWithStress(stress.priority),
      priorityIntersectionIds: mesh
        ? mergePrioritySet(this.pinnedIntersections(zoom), stress.priority.intersectionIds)
        : new Set<IntersectionId>(),
      priorityGaugeHwmIds: inputs.selectedGaugeId === null ? undefined : new Set([inputs.selectedGaugeId]),
      ...(mesh ? {} : { roadOrdinalFilter: nonDry }),
    });

    // Floodwater halos: every flooded intersection inside the padded viewport, at every zoom.
    const haloIds: IntersectionId[] = [];
    if (inputs.overlay !== null) {
      for (const id of inputs.overlay.floodedIntersectionIds) {
        const at = this.index.intersectionCoordinate(id);
        if (at !== null && at.lat >= bounds.minLat && at.lat <= bounds.maxLat && at.lon >= bounds.minLon && at.lon <= bounds.maxLon) {
          haloIds.push(id);
        }
      }
    }

    const projection = buildMapProjection({
      index: this.index,
      overlay: inputs.overlay,
      roadOrdinals: query.roadOrdinals,
      intersectionIds: mesh ? query.intersectionIds : [],
      haloIntersectionIds: haloIds,
      gaugeHwmIds: query.gaugeHwmIds,
      originId: inputs.originId,
      destinationId: inputs.destinationId,
      selectedGaugeHwmId: inputs.selectedGaugeId,
      baselineRoute: inputs.baselineRoute,
      floodSafeRoute: inputs.floodSafeRoute,
      // Disabled roads come from the incident ordinals, not from the viewport query: with the mesh
      // off the query keeps only non-dry roads and would drop a dry incident road's exclusion cue.
      disabledIntersectionIds: inputs.disabledIntersectionIds,
      incidentRoadOrdinals: stress.incidentOrdinals,
      chokepoints: inputs.chokepoints,
      selectedChokepointId: inputs.selectedChokepointId,
    });

    for (const [pane, set] of this.roadSets) set.sync(projection.roads[pane]);
    this.intersectionSet?.sync([...projection.floodedIntersections, ...projection.intersections]);
    this.haloSet?.sync(
      projection.floodHalos.map((halo) => ({
        ...halo,
        radiusPx: Math.round(Math.max(MIN_HALO_RADIUS_PX, FLOOD_HALO_RADIUS_M / metersPerPixel(halo.lat, zoom)) * 2) / 2,
      })),
    );
    this.gaugeSet?.sync(projection.gauges);

    // Stress and discovery. Disabled markers and road cues are always drawn (a handful at most); an
    // empty disabled list clears both sets. Candidates outside the padded viewport are not drawn, but
    // the selected one always is. An empty candidate list clears the set.
    if (inputs.disabledIntersectionIds.length === 0) {
      this.clearDisabledLayerSets();
    } else {
      this.disabledRoadSet?.sync(projection.disabledRoads);
      this.disabledIntersectionSet?.sync(projection.disabledIntersections);
    }
    this.chokepointDescriptors = new Map(projection.chokepoints.map((item) => [item.intersectionId, item] as const));
    const drawnChokepoints = projection.chokepoints.filter((item) => item.selected || insideBounds(item, bounds));
    if (inputs.chokepoints.length === 0) this.clearDiscoveredLayerSets();
    else this.discoveredChokepointSet?.sync(drawnChokepoints);
    this.closeStaleCandidatePopup();

    if (this.renderedSelectionVersion !== this.selectionVersion) {
      this.rebuildSelection(projection);
      this.renderedSelectionVersion = this.selectionVersion;
    }

    return {
      roads: projection.roadCount,
      frontierRoads: projection.roads.frontierPane.length,
      submergedRoads: projection.roads.floodPane.length,
      intersections: projection.intersections.length,
      floodedIntersections: projection.floodHalos.length,
      gauges: projection.gauges.length,
      routes: projection.routes.filter((route) => route.polylines.length > 0).length,
      endpoints: projection.endpoints.length,
      // Plain intersections are a mesh feature: with the mesh off nothing is "thinned" or "hidden by zoom".
      thinned: mesh ? query.thinnedCounts : { ...query.thinnedCounts, intersections: 0 },
      intersectionsHiddenByZoom: mesh && query.intersectionsHiddenByZoom,
      zoom,
      disabledIntersections: projection.disabledIntersections.length,
      disabledRoads: projection.disabledRoads.length,
      chokepoints: inputs.chokepoints.length === 0 ? 0 : drawnChokepoints.length,
      stressOmissions: projection.stressOmissions,
    };
  }

  /** A candidate popup whose candidate is no longer drawable (replaced, omitted, or cleared) must not stay open. */
  private closeStaleCandidatePopup(): void {
    const keys = this.popupSet?.keys() ?? [];
    for (const key of keys) {
      if (!key.startsWith("chokepoint:")) continue;
      if (!this.chokepointDescriptors.has(Number(key.slice("chokepoint:".length)))) {
        this.closePopups();
        return;
      }
    }
  }

  /** Routes, the selected-gauge ring, and the O/D markers. Rebuilt only when their inputs change. */
  private rebuildSelection(projection: MapProjection): void {
    const group = this.selectionGroup;
    if (group === null) return;
    group.clearLayers();
    const renderer = this.renderers.get("selectionPane") as L.Canvas;

    // Baseline first, so the flood-safe route is on top where they share roads. Each route is a white
    // casing under the colored line.
    for (const route of projection.routes) {
      if (route.polylines.length === 0) continue;
      const lines = route.polylines.map((line) => line.map(([lat, lon]) => [lat, lon] as L.LatLngTuple));
      group.addLayer(
        L.polyline(lines, {
          ...pathOptions(ROUTE_STYLES[route.routeKind].casing),
          pane: "selectionPane",
          renderer,
          interactive: false,
          smoothFactor: 1,
        }),
      );
      group.addLayer(
        L.polyline(lines, { ...pathOptions(route.style), pane: "selectionPane", renderer, interactive: false, smoothFactor: 1 }),
      );
    }

    // Located through the index, not the viewport result, so the ring survives panning away and back.
    const selectedGaugeAt =
      this.inputs.selectedGaugeId === null ? null : this.index.gaugeCoordinate(this.inputs.selectedGaugeId);
    if (selectedGaugeAt !== null) {
      group.addLayer(
        L.circleMarker([selectedGaugeAt.lat, selectedGaugeAt.lon], {
          pane: "selectionPane",
          renderer,
          interactive: false,
          radius: 13,
          color: MAP_COLORS.selected,
          weight: 3,
          fill: false,
        }),
      );
    }

    for (const endpoint of projection.endpoints) group.addLayer(this.createEndpointMarker(endpoint));
  }

  /** Circular gauge pin: blue fill, white border, hover tooltip, click popup with the road impact. */
  private createGaugeMarker(gauge: GaugeMarkerDescriptor): L.CircleMarker {
    const marker = L.circleMarker([gauge.lat, gauge.lon], {
      pane: "gaugePane",
      renderer: this.renderers.get("gaugePane") as L.Canvas,
      radius: gauge.selected ? GAUGE_SELECTED_RADIUS_PX : GAUGE_RADIUS_PX,
      fillColor: gauge.color,
      fillOpacity: 1,
      color: "#ffffff",
      weight: 2,
      opacity: 1,
      // A gauge click must not also reach the map click handler.
      bubblingMouseEvents: false,
    });
    marker.bindTooltip(() => `Gauge ${gauge.hwmId}: ${this.describeGaugeImpact(gauge.hwmId)}`, {
      direction: "top",
      offset: [0, -6],
      className: "flood-tooltip",
    });
    marker.on("click", () => {
      if (this.destroyed) return;
      const callbacks = this.getCallbacks();
      const role = this.inputs.pickMode;
      if (role !== null && gauge.intersectionId !== null) {
        callbacks.onSelectIntersection?.(gauge.intersectionId, role);
        return;
      }
      callbacks.onSelectGauge?.(gauge.hwmId);
      this.openGaugePopup(gauge.hwmId);
    });
    return marker;
  }

  private createEndpointMarker(endpoint: EndpointMarkerDescriptor): L.Marker {
    const size = endpoint.radius * 2 + 4;
    const badge = document.createElement("span");
    badge.className = `flood-map-endpoint flood-map-endpoint--${endpoint.role}`;
    badge.textContent = endpoint.text;
    return L.marker([endpoint.lat, endpoint.lon], {
      pane: "selectionPane",
      interactive: false,
      keyboard: false,
      icon: L.divIcon({
        className: "flood-map-endpoint-icon",
        html: badge,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      }),
    });
  }
}
