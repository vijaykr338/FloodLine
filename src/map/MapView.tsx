/**
 * React host for the Leaflet map (design.md, "Leaflet map components and layer
 * strategy"; Requirements 3.1 through 3.5).
 *
 * `MapView` mounts one Leaflet map and hands it to a `LeafletController`.
 * React renders only the host element, the legend, the omission warning, and a
 * visually hidden summary. It never renders one element per road, intersection,
 * or gauge; the controller draws those onto Canvas panes.
 *
 * Props are plain data. The component has no reducer or RelateDb coupling.
 *
 * Test hooks for the browser smoke test (task 13):
 * - `data-testid="map-view"` wrapper with `data-map-ready="true"` after the
 *   first render was painted, plus `data-road-count`, `data-intersection-count`,
 *   `data-flooded-intersection-count`, `data-gauge-count`, `data-route-count`,
 *   `data-frontier-road-count`, `data-submerged-road-count` (roads of that status drawn in view),
 *   `data-zoom`, `data-render-count`, and `data-last-render-ms`, plus `data-map-bounds`
 *   (visible bounds as `south,west,north,east`).
 * - `data-testid="map-legend"`, `"map-warning"`, `"map-summary"`.
 *
 * Keyboard equivalents (Requirements 3.4, 10.3, 10.5): the map region is focusable
 * (`tabIndex=0`) and Leaflet's keyboard handler pans with the arrow keys and zooms with + and -.
 * A compact "Map controls" group offers Zoom map in/out and Reset map to full network, plus a
 * collapsed "Use map center" section with "Use nearest intersection to map center as
 * origin/destination" (the keyboard form of a map click, via `selectNearestIntersection`) and
 * "Select nearest flood gauge to map center". A click on an intersection opens a popup with
 * Set as Origin and Set as Destination buttons (see `LeafletController`).
 * Origin and destination comboboxes and the gauge ranking rows are the other non-map paths.
 * Test ids: `map-keyboard-controls`, `map-zoom-in`, `map-zoom-out`, `map-reset-view`,
 * `map-center-origin`, `map-center-destination`, `map-center-gauge`, `map-control-status`.
 *
 * FloodLine (task 6.2): `disabledIntersectionIds`, `chokepoints`, `selectedChokepointId`, and
 * `onSelectChokepoint` are plain props. A candidate marker click, the "Chokepoint candidates" controls
 * (`map-candidate-first`, `-previous`, `-next`, `-center`), and the candidate lists all call
 * `onSelectChokepoint(id)` with the audited intersection id. The legend gains the "Stress test and
 * discovery" group (`STRESS_LEGEND`). Items without a drawable coordinate are counted in
 * `data-testid="map-stress-warning"` (`describeStressOmissions`) and stay in the keyboard controls.
 * Gauge selection reports `source` ("map" or "keyboard") so the app can dispatch one reducer action.
 */
import "leaflet/dist/leaflet.css";

import { useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";

import type { RouteResult } from "../analysis/analysisTypes";
import type { CoordinateBounds, GraphIndexes, GraphSnapshot, HwmId, IntersectionId } from "../data/graphTypes";
import type { CommandMapModel } from "../features/floodline/commandCenterModel";
import { NO_HIGHLIGHT, type CommandHighlight } from "../features/floodline/commandHighlight";
import type { Map as LeafletMap } from "leaflet";
import { CommandMapLayer } from "./commandMapLayer";
import type { ScenarioOverlay } from "../scenario/scenarioTypes";
import {
  LeafletController,
  type GaugeImpact,
  type MapControllerCallbacks,
  type MapDiagnostics,
  type MapRenderCounts,
  type PickMode,
} from "./leafletController";
import {
  CHOKEPOINT_DASH_ARRAYS,
  CHOKEPOINT_LABEL_TEXT,
  DISABLED_ROAD_STYLE,
  describeStressOmissions,
  MARKER_LEGEND,
  MAP_COLORS,
  ROUTE_LEGEND,
  ROUTE_STYLES,
  STATUS_LEGEND,
  STRESS_LEGEND,
  type ChokepointDescriptorInput,
  type LegendEntry,
} from "./mapLayers";
import { configuredCartoKey } from "./tileConfig";
import {
  selectNearestChokepoint,
  selectNearestGauge,
  selectNearestIntersection,
  stepChokepointSelection,
  summarizeChokepoint,
  summarizeGauge,
  summarizeIntersection,
  type ChokepointStep,
} from "./mapSelection";
import { buildViewportIndex, describeMapOmissions } from "./viewportIndex";

export type { GaugeImpact, MapDiagnostics, MapRenderCounts, PickMode } from "./leafletController";

const EMPTY_GAUGE_IMPACT: ReadonlyMap<HwmId, GaugeImpact> = new Map();
const NO_DISABLED_IDS: readonly IntersectionId[] = Object.freeze([]);
const NO_CHOKEPOINTS: readonly ChokepointDescriptorInput[] = Object.freeze([]);

/** Where a gauge selection came from: the map (marker click) or its keyboard equivalent. */
export type MapGaugeSelectionSource = "map" | "keyboard";

/** Imperative handle for the app shell and tests. */
export interface MapViewHandle {
  /** Centers the map on a coordinate, keeping the zoom unless one is given. */
  panTo(lat: number, lon: number, zoom?: number): void;
  /** Fits the view to the audited bounds, or to `bounds`. */
  fitToBounds(bounds?: CoordinateBounds): void;
  /** Runs a scheduled render immediately. For tests. */
  flush(): void;
  /** Layer counts, timings, zoom, and view bounds. For tests and release verification. */
  getDiagnostics(): MapDiagnostics | null;
}

export interface MapViewProps {
  readonly snapshot: GraphSnapshot;
  readonly indexes: GraphIndexes;
  readonly overlay: ScenarioOverlay | null;
  readonly baselineRoute: RouteResult | null;
  readonly floodSafeRoute: RouteResult | null;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  readonly selectedGaugeId: HwmId | null;
  /** Which endpoint a map click assigns. Defaults to none. */
  readonly pickMode?: PickMode;
  /** Road impact per gauge in the current scenario, for gauge tooltips and popups. */
  readonly gaugeImpact?: ReadonlyMap<HwmId, GaugeImpact>;
  /** Map click (or gauge click while picking). `role` is the active pick mode. */
  readonly onSelectIntersection?: (id: IntersectionId, role: PickMode) => void;
  /** Map marker click or the "nearest gauge to map center" button; `source` tells them apart. */
  readonly onSelectGauge?: (hwmId: HwmId, source: MapGaugeSelectionSource) => void;
  /**
   * Disabled intersections (restored or reset ids simply disappear). Markers, and cues on their
   * incident roads, are drawn; an empty list clears them.
   */
  readonly disabledIntersectionIds?: readonly IntersectionId[];
  /**
   * Current discovered candidates in discovery order, for example `visibleChokepoints(state).all`.
   * Pass none while discovery is pending, stale, or empty. Candidates without a drawable coordinate
   * stay in the keyboard controls and are counted in the omission note.
   */
  readonly chokepoints?: readonly ChokepointDescriptorInput[];
  readonly selectedChokepointId?: IntersectionId | null;
  /**
   * Candidate selection from a marker click or the map's candidate controls. The lists call the same
   * handler with the same identifier.
   */
  readonly onSelectChokepoint?: (intersectionId: IntersectionId) => void;
  /**
   * Shared detail view of an entity for the map popups (see `src/map/detailSurfaces.ts`). Pass the
   * resolver the app builds from `detailViewFor(...)`, so popup text equals the `Non_Map_Detail_Surface`.
   * Without it the popups are built from the map's own inputs with the same view builders.
   */
  readonly resolveDetail?: MapControllerCallbacks["resolveDetail"];
  /** Interaction-to-render hook for task 14.1's performance marks. */
  readonly onViewportRendered?: MapControllerCallbacks["onViewportRendered"];
  /**
   * Shows the map-local keyboard controls (zoom in/out, reset view, and "use nearest intersection
   * to map center" buttons). The pick buttons appear only when `onSelectIntersection` is given.
   * Default true.
   */
  readonly showKeyboardControls?: boolean;
  /** Command Center overlays (routes, convoy, beacons, closures) for the current result. */
  readonly commandMap?: CommandMapModel | null;
  /** The highlight of the latest command; drives the one-shot map motion. */
  readonly highlight?: CommandHighlight;
  /** Show the built-in legend. Default true; the Command Center shows its own legend pill instead. */
  readonly showLegend?: boolean;
  readonly className?: string;
  readonly ref?: Ref<MapViewHandle>;
}

// ---------------------------------------------------------------------------
// Legend
// ---------------------------------------------------------------------------

function swatchLinecap(entry: LegendEntry): "round" | "butt" {
  return entry.id === "submerged" || entry.id === "flood-safe-route" ? "round" : "butt";
}

/** Line, ring, ringed letter, or diamond. Shape and dash pattern carry the meaning, not only color. */
function LegendSwatch({ entry }: { readonly entry: LegendEntry }) {
  switch (entry.id) {
    case "selected":
      return (
        <svg className="map-legend__swatch" width="40" height="22" viewBox="0 0 40 22" aria-hidden="true" focusable="false">
          <circle cx="11" cy="11" r="8.5" fill={MAP_COLORS.origin} stroke="#ffffff" strokeWidth="2" />
          <text x="11" y="14.5" textAnchor="middle" fontSize="10" fontWeight="700" fill="#ffffff">
            O
          </text>
          <rect x="22" y="2.5" width="17" height="17" rx="5" fill={MAP_COLORS.destination} stroke="#ffffff" strokeWidth="2" />
          <text x="30.5" y="14.5" textAnchor="middle" fontSize="10" fontWeight="700" fill="#ffffff">
            D
          </text>
        </svg>
      );
    case "flooded-intersection":
      return (
        <svg className="map-legend__swatch" width="40" height="22" viewBox="0 0 40 22" aria-hidden="true" focusable="false">
          <circle cx="15" cy="11" r="9" fill={entry.color} fillOpacity="0.22" />
          <circle cx="24" cy="11" r="9" fill={entry.color} fillOpacity="0.22" />
        </svg>
      );
    case "gauge":
      return (
        <svg className="map-legend__swatch" width="40" height="22" viewBox="0 0 40 22" aria-hidden="true" focusable="false">
          <circle cx="20" cy="11" r="6" fill={entry.color} stroke="#ffffff" strokeWidth="2" />
          <circle cx="20" cy="11" r="7" fill="none" stroke="#94a3b8" strokeWidth="0.75" />
        </svg>
      );
    case "baseline-route":
    case "flood-safe-route": {
      const casing = entry.id === "baseline-route" ? ROUTE_STYLES.baseline.casing : ROUTE_STYLES["flood-safe"].casing;
      return (
        <svg className="map-legend__swatch" width="40" height="22" viewBox="0 0 40 22" aria-hidden="true" focusable="false">
          <line x1="3" x2="37" y1="11" y2="11" stroke="#cbd5e1" strokeWidth={casing.weight + 1} strokeLinecap="round" />
          <line x1="3" x2="37" y1="11" y2="11" stroke={casing.color} strokeWidth={casing.weight} strokeLinecap="round" />
          <line
            x1="3"
            x2="37"
            y1="11"
            y2="11"
            stroke={entry.color}
            strokeWidth={entry.weight}
            strokeDasharray={entry.dashArray ?? undefined}
            strokeLinecap={swatchLinecap(entry)}
          />
        </svg>
      );
    }
    case "disabled-intersection":
      // Square with a cross, matching the map marker.
      return (
        <svg className="map-legend__swatch" width="40" height="22" viewBox="0 0 40 22" aria-hidden="true" focusable="false">
          <rect x="13" y="2" width="14" height="14" fill="#ffffff" stroke={entry.color} strokeWidth="2" />
          <line x1="16" y1="5" x2="24" y2="13" stroke={entry.color} strokeWidth="2" strokeLinecap="round" />
          <line x1="16" y1="13" x2="24" y2="5" stroke={entry.color} strokeWidth="2" strokeLinecap="round" />
        </svg>
      );
    case "disabled-road":
      // Ordinary road underneath, the dashed exclusion line over it, and diagonal hatch ticks.
      return (
        <svg className="map-legend__swatch" width="40" height="22" viewBox="0 0 40 22" aria-hidden="true" focusable="false">
          <line x1="3" x2="37" y1="11" y2="11" stroke="#94a3b8" strokeWidth="2" />
          <line
            x1="3"
            x2="37"
            y1="11"
            y2="11"
            stroke={entry.color}
            strokeWidth={DISABLED_ROAD_STYLE.weight}
            strokeDasharray={DISABLED_ROAD_STYLE.dashArray ?? undefined}
          />
          {[9, 17, 25, 33].map((x) => (
            <line key={x} x1={x - 2} y1="16" x2={x + 2} y2="6" stroke="#ffffff" strokeWidth="1" />
          ))}
        </svg>
      );
    case "chokepoint":
      // Diamond with a rank and the dashed ring of a detour label; the filled one is selected.
      return (
        <svg className="map-legend__swatch" width="40" height="22" viewBox="0 0 40 22" aria-hidden="true" focusable="false">
          <polygon
            points="11,2 20,11 11,20 2,11"
            fill="#ffffff"
            stroke={entry.color}
            strokeWidth="2"
            strokeDasharray={CHOKEPOINT_DASH_ARRAYS.detour}
            strokeLinejoin="round"
          />
          <text x="11" y="11" textAnchor="middle" dominantBaseline="central" fontSize="9" fontWeight="700" fill={entry.color}>
            1
          </text>
          <polygon points="29,1 38,11 29,21 20,11" fill={entry.color} stroke={entry.color} strokeWidth="3" strokeLinejoin="round" />
          <text x="29" y="11" textAnchor="middle" dominantBaseline="central" fontSize="9" fontWeight="700" fill="#ffffff">
            2
          </text>
        </svg>
      );
    default:
      return (
        <svg className="map-legend__swatch" width="40" height="22" viewBox="0 0 40 22" aria-hidden="true" focusable="false">
          <line
            x1="3"
            x2="37"
            y1="11"
            y2="11"
            stroke={entry.color}
            strokeWidth={Math.max(entry.weight, 1.5)}
            strokeDasharray={entry.dashArray ?? undefined}
            strokeLinecap={swatchLinecap(entry)}
          />
        </svg>
      );
  }
}

function LegendGroup({ title, entries }: { readonly title: string; readonly entries: readonly LegendEntry[] }) {
  return (
    <section className="map-legend__group" aria-label={title}>
      <h3 className="map-legend__heading">{title}</h3>
      <ul className="map-legend__list">
        {entries.map((entry) => (
          <li key={entry.id} className="map-legend__item" data-legend-id={entry.id}>
            <LegendSwatch entry={entry} />
            <span className="map-legend__text">
              <span className="map-legend__label">{entry.label}</span>
              <span className="map-legend__pattern"> {entry.patternLabel}</span>
              <span className="sr-only">. {entry.description}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

interface MapLegendProps {
  readonly showGraphMesh: boolean;
  readonly onShowGraphMeshChange: (show: boolean) => void;
}

function MapLegend({ showGraphMesh, onShowGraphMeshChange }: MapLegendProps) {
  return (
    <aside className="map-legend" aria-label="Map legend" data-testid="map-legend">
      {/* Collapsed by default so the map canvas stays clear; the summary is the toggle. */}
      <details>
        <summary className="map-legend__summary">
          <span className="map-legend__icon" aria-hidden="true" />
          Legend
        </summary>
        <LegendGroup title="Road status" entries={STATUS_LEGEND} />
        <LegendGroup title="Routes" entries={ROUTE_LEGEND} />
        <LegendGroup title="Markers" entries={MARKER_LEGEND} />
        <LegendGroup title="Stress test and discovery" entries={STRESS_LEGEND} />
        <label className="map-legend__mesh">
          <input
            type="checkbox"
            checked={showGraphMesh}
            data-testid="map-mesh-toggle"
            onChange={(event) => onShowGraphMeshChange(event.target.checked)}
          />
          <span>Show Graph Mesh</span>
        </label>
      </details>
    </aside>
  );
}

// ---------------------------------------------------------------------------
// Summary text
// ---------------------------------------------------------------------------

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function describeRoute(label: string, route: RouteResult | null): string | null {
  if (route === null) return null;
  return `${label}: ${plural(route.roadCount, "road", "roads")}, ${Math.round(route.totalDistanceM)} meters.`;
}

function sameCounts(a: MapRenderCounts | null, b: MapRenderCounts): boolean {
  return (
    a !== null &&
    a.roads === b.roads &&
    a.frontierRoads === b.frontierRoads &&
    a.submergedRoads === b.submergedRoads &&
    a.intersections === b.intersections &&
    a.floodedIntersections === b.floodedIntersections &&
    a.gauges === b.gauges &&
    a.routes === b.routes &&
    a.endpoints === b.endpoints &&
    a.zoom === b.zoom &&
    a.intersectionsHiddenByZoom === b.intersectionsHiddenByZoom &&
    a.thinned.roads === b.thinned.roads &&
    a.thinned.intersections === b.thinned.intersections &&
    a.thinned.gauges === b.thinned.gauges &&
    a.disabledIntersections === b.disabledIntersections &&
    a.disabledRoads === b.disabledRoads &&
    a.chokepoints === b.chokepoints &&
    a.stressOmissions.disabledIntersections === b.stressOmissions.disabledIntersections &&
    a.stressOmissions.disabledRoads === b.stressOmissions.disabledRoads &&
    a.stressOmissions.chokepoints === b.stressOmissions.chokepoints
  );
}

/**
 * Publishes the visible map bounds as `data-map-bounds="south,west,north,east"` (decimal degrees)
 * on the wrapper so browser tests can check the fitted and panned view. Refreshed after each render.
 */
function publishMapBounds(wrapper: HTMLElement | null, controller: LeafletController | null): void {
  if (wrapper === null || controller === null) return;
  const { minLat, minLon, maxLat, maxLon } = controller.getDiagnostics().bounds;
  wrapper.dataset["mapBounds"] = [minLat, minLon, maxLat, maxLon].join(",");
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function MapView(props: MapViewProps) {
  const {
    snapshot,
    indexes,
    overlay,
    baselineRoute,
    floodSafeRoute,
    originId,
    destinationId,
    selectedGaugeId,
    pickMode = null,
    gaugeImpact,
    disabledIntersectionIds = NO_DISABLED_IDS,
    chokepoints = NO_CHOKEPOINTS,
    selectedChokepointId = null,
    showKeyboardControls = true,
    commandMap = null,
    highlight = NO_HIGHLIGHT,
    showLegend = true,
    className,
    ref,
  } = props;

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<LeafletController | null>(null);
  const callbacksRef = useRef<MapControllerCallbacks>({});
  const [counts, setCounts] = useState<MapRenderCounts | null>(null);
  const summaryId = useId();
  const instructionsId = useId();
  const [controlStatus, setControlStatus] = useState("");
  // The graph mesh (dry roads and plain intersections) is off by default so the street map stays clear.
  const [showGraphMesh, setShowGraphMesh] = useState(false);

  // Latest callbacks are read by the controller at call time, so changing a
  // handler never recreates the map.
  useEffect(() => {
    callbacksRef.current = {
      onSelectIntersection: props.onSelectIntersection,
      onSelectGauge: props.onSelectGauge === undefined ? undefined : (hwmId) => props.onSelectGauge?.(hwmId, "map"),
      onSelectChokepoint: props.onSelectChokepoint,
      resolveDetail: props.resolveDetail,
      onViewportRendered: (durationMs, renderCounts, timing) => {
        setCounts((previous) => (sameCounts(previous, renderCounts) ? previous : renderCounts));
        publishMapBounds(wrapperRef.current, controllerRef.current);
        props.onViewportRendered?.(durationMs, renderCounts, timing);
      },
    };
  });

  const viewportIndex = useMemo(() => buildViewportIndex(snapshot.roads, indexes), [snapshot.roads, indexes]);

  useImperativeHandle(
    ref,
    () => ({
      panTo: (lat, lon, zoom) => controllerRef.current?.panTo(lat, lon, zoom),
      fitToBounds: (bounds) => controllerRef.current?.fitToBounds(bounds),
      flush: () => controllerRef.current?.flush(),
      getDiagnostics: () => controllerRef.current?.getDiagnostics() ?? null,
    }),
    [],
  );

  // One Leaflet map per mount. React StrictMode mounts, cleans up, and mounts
  // again; destroy() removes the map so the second mount starts clean.
  useEffect(() => {
    const host = hostRef.current;
    const wrapper = wrapperRef.current;
    if (host === null || wrapper === null) return undefined;
    const controller = new LeafletController({
      container: host,
      statusElement: wrapper,
      viewportIndex,
      indexes,
      getCallbacks: () => callbacksRef.current,
    });
    controllerRef.current = controller;
    return () => {
      controller.destroy();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [viewportIndex, indexes]);

  // Command Center overlays. Declared after the creation effect, so a fresh map receives the current model in the same commit.
  const commandLayerRef = useRef<{ map: LeafletMap; layer: CommandMapLayer } | null>(null);
  useEffect(() => {
    const map = controllerRef.current?.getMap() ?? null;
    if (map === null) return;
    if (commandLayerRef.current?.map !== map) {
      commandLayerRef.current?.layer.dispose();
      commandLayerRef.current = { map, layer: new CommandMapLayer(map) };
    }
    commandLayerRef.current.layer.render(commandMap, highlight);
  }, [commandMap, highlight]);
  useEffect(() => {
    return () => {
      commandLayerRef.current?.layer.dispose();
      commandLayerRef.current = null;
    };
  }, []);

  // Scenario, route, endpoint, and selection changes are applied imperatively.
  // This effect is declared after the creation effect so a fresh controller
  // receives the current inputs in the same commit.
  useEffect(() => {
    controllerRef.current?.update({
      overlay,
      baselineRoute,
      floodSafeRoute,
      originId,
      destinationId,
      selectedGaugeId,
      pickMode,
      showGraphMesh,
      disabledIntersectionIds,
      chokepoints,
      selectedChokepointId,
    });
  }, [
    viewportIndex,
    indexes,
    overlay,
    baselineRoute,
    floodSafeRoute,
    originId,
    destinationId,
    selectedGaugeId,
    pickMode,
    showGraphMesh,
    disabledIntersectionIds,
    chokepoints,
    selectedChokepointId,
  ]);

  // Gauge impact is read when a gauge tooltip or popup opens, so it never forces a redraw.
  useEffect(() => {
    controllerRef.current?.setGaugeImpact(gaugeImpact ?? EMPTY_GAUGE_IMPACT);
  }, [viewportIndex, indexes, gaugeImpact]);

  const omissionText = useMemo(() => describeMapOmissions(viewportIndex.omissions), [viewportIndex]);
  const stressOmissionText = useMemo(
    () => (counts === null ? null : describeStressOmissions(counts.stressOmissions)),
    [counts],
  );
  const chokepointSummaries = useMemo(
    () =>
      chokepoints.map((item) =>
        summarizeChokepoint(indexes, {
          intersectionId: item.intersectionId,
          rank: item.rank,
          detachedCount: item.detachedCount,
          labelText: CHOKEPOINT_LABEL_TEXT[item.impactLabel ?? "unavailable"],
        }),
      ),
    [chokepoints, indexes],
  );

  const summary = useMemo(() => {
    const parts: string[] = [
      `Road network map with ${plural(viewportIndex.drawableRoadCount, "road", "roads")}, ${plural(viewportIndex.drawableIntersectionCount, "intersection", "intersections")}, and ${plural(viewportIndex.drawableGaugeCount, "flood gauge", "flood gauges")}. Roads are straight lines between intersections.`,
    ];
    if (counts !== null) {
      const hidden = counts.thinned.roads + counts.thinned.intersections + counts.thinned.gauges;
      parts.push(
        `In view: ${plural(counts.roads, "road", "roads")}, ${plural(counts.intersections + counts.floodedIntersections, "intersection", "intersections")}, ${plural(counts.gauges, "gauge", "gauges")}.` +
          (counts.intersectionsHiddenByZoom ? " Zoom in to show intersections." : "") +
          (hidden > 0 ? ` ${hidden} more in view are not drawn at this zoom level.` : ""),
      );
    }
    const origin = originId === null ? null : summarizeIntersection(indexes, originId);
    const destination = destinationId === null ? null : summarizeIntersection(indexes, destinationId);
    parts.push(origin === null ? "No origin selected." : `Origin: ${origin.text}`);
    parts.push(destination === null ? "No destination selected." : `Destination: ${destination.text}`);
    const gauge = selectedGaugeId === null ? null : summarizeGauge(indexes, selectedGaugeId);
    if (gauge !== null) parts.push(`Selected gauge: ${gauge.text}`);
    const baseline = describeRoute("Baseline route", baselineRoute);
    const safe = describeRoute("Flood-safe route", floodSafeRoute);
    if (baseline !== null) parts.push(baseline);
    if (safe !== null) parts.push(safe);
    if (overlay !== null) {
      parts.push(
        `Scenario: ${plural(overlay.floodedIntersectionIds.length, "flooded intersection", "flooded intersections")}, ${plural(overlay.submergedRoadOrdinals.length, "submerged road", "submerged roads")}.`,
      );
    }
    if (disabledIntersectionIds.length > 0) {
      parts.push(
        `Stress test: ${plural(disabledIntersectionIds.length, "disabled intersection", "disabled intersections")}, shown as squares with a cross. Roads incident to them are excluded and shown as dashed cross-hatched lines.`,
      );
    }
    if (chokepointSummaries.length > 0) {
      parts.push(`${plural(chokepointSummaries.length, "chokepoint candidate", "chokepoint candidates")}, shown as numbered diamonds.`);
    }
    const selectedCandidate =
      selectedChokepointId === null ? undefined : chokepointSummaries.find((item) => item.intersectionId === selectedChokepointId);
    if (selectedCandidate !== undefined) parts.push(`Selected candidate: ${selectedCandidate.text}`);
    if (omissionText !== null) parts.push(omissionText);
    if (stressOmissionText !== null) parts.push(stressOmissionText);
    return parts.join(" ");
  }, [
    viewportIndex,
    indexes,
    counts,
    originId,
    destinationId,
    selectedGaugeId,
    baselineRoute,
    floodSafeRoute,
    overlay,
    omissionText,
    stressOmissionText,
    disabledIntersectionIds,
    chokepointSummaries,
    selectedChokepointId,
  ]);

  // ----- Keyboard equivalents of pointer actions ----------------------------

  const { onSelectIntersection, onSelectGauge, onSelectChokepoint } = props;

  const zoomIn = (): void => {
    controllerRef.current?.getMap()?.zoomIn();
    setControlStatus("Zoomed the map in.");
  };
  const zoomOut = (): void => {
    controllerRef.current?.getMap()?.zoomOut();
    setControlStatus("Zoomed the map out.");
  };
  const resetView = (): void => {
    controllerRef.current?.fitToBounds();
    setControlStatus("Map view reset to the full road network.");
  };

  /** Same selection as a map click, taken at the map center instead of the pointer. */
  const pickAtCenter = (role: "origin" | "destination"): void => {
    const map = controllerRef.current?.getMap();
    if (map === null || map === undefined || onSelectIntersection === undefined) return;
    const center = map.getCenter();
    const hit = selectNearestIntersection(indexes, center.lat, center.lng);
    if (hit === null) {
      setControlStatus("No intersection with a valid coordinate was found near the map center.");
      return;
    }
    onSelectIntersection(hit.id, role);
    const summary = summarizeIntersection(indexes, hit.id);
    setControlStatus(`${role === "origin" ? "Origin" : "Destination"} set to ${summary?.text ?? `intersection ${hit.id}`}`);
  };

  /**
   * Keyboard form of a map click outside pick mode: the same `onSelectIntersection(id, null)` callback
   * and identifier, which shows the intersection in the `Non_Map_Detail_Surface`.
   */
  const inspectAtCenter = (): void => {
    const map = controllerRef.current?.getMap();
    if (map === null || map === undefined || onSelectIntersection === undefined) return;
    const center = map.getCenter();
    const hit = selectNearestIntersection(indexes, center.lat, center.lng);
    if (hit === null) {
      setControlStatus("No intersection with a valid coordinate was found near the map center.");
      return;
    }
    onSelectIntersection(hit.id, null);
    const summary = summarizeIntersection(indexes, hit.id);
    setControlStatus(`Showing details for ${summary?.text ?? `intersection ${hit.id}`}`);
  };

  const pickGaugeAtCenter = (): void => {
    const map = controllerRef.current?.getMap();
    if (map === null || map === undefined || onSelectGauge === undefined) return;
    const center = map.getCenter();
    const hit = selectNearestGauge(viewportIndex, center.lat, center.lng);
    if (hit === null) {
      setControlStatus("No flood gauge with a valid location was found.");
      return;
    }
    onSelectGauge(hit.hwmId, "keyboard");
    const summary = summarizeGauge(indexes, hit.hwmId);
    setControlStatus(`Selected gauge ${summary?.text ?? hit.hwmId}`);
  };

  /**
   * Keyboard form of a candidate marker click: the same `onSelectChokepoint(id)` callback and the same
   * identifier. Steps walk the complete candidate list, so a candidate that cannot be drawn
   * (`coordinates unavailable`) is still reachable here and in the lists.
   */
  const selectCandidate = (id: IntersectionId | null): void => {
    if (id === null || onSelectChokepoint === undefined) return;
    onSelectChokepoint(id);
    const summary = chokepointSummaries.find((item) => item.intersectionId === id);
    setControlStatus(`Selected ${summary?.text ?? `chokepoint candidate at intersection ${id}`}`);
  };
  const stepCandidate = (step: ChokepointStep): void => {
    selectCandidate(stepChokepointSelection(chokepoints, selectedChokepointId, step));
  };
  const pickCandidateAtCenter = (): void => {
    const map = controllerRef.current?.getMap();
    if (map === null || map === undefined) return;
    const center = map.getCenter();
    const hit = selectNearestChokepoint(
      viewportIndex,
      chokepoints.map((item) => item.intersectionId),
      center.lat,
      center.lng,
    );
    if (hit === null) {
      setControlStatus("No chokepoint candidate with a valid coordinate was found.");
      return;
    }
    selectCandidate(hit.intersectionId);
  };

  return (
    <div
      ref={wrapperRef}
      className={className === undefined ? "map-view" : `map-view ${className}`}
      data-testid="map-view"
      data-pick-mode={pickMode ?? "none"}
    >
      <div
        ref={hostRef}
        className="map-host flood-map"
        data-testid="map-canvas"
        role="region"
        aria-label="Flood road network map"
        aria-describedby={`${instructionsId} ${summaryId}`}
        // Focusable so Leaflet's keyboard handler works: arrow keys pan, plus and minus zoom.
        tabIndex={0}
      />
      {showKeyboardControls ? (
        <div className="map-controls" data-testid="map-keyboard-controls" role="group" aria-label="Map view and selection controls">
          <div className="map-controls__row">
            <button type="button" className="map-controls__button" data-testid="map-zoom-in" aria-label="Zoom map in" title="Zoom in" onClick={zoomIn}>
              <span aria-hidden="true">+</span>
            </button>
            <button type="button" className="map-controls__button" data-testid="map-zoom-out" aria-label="Zoom map out" title="Zoom out" onClick={zoomOut}>
              <span aria-hidden="true">{"\u2212"}</span>
            </button>
            <button
              type="button"
              className="map-controls__button"
              data-testid="map-reset-view"
              aria-label="Reset map to full network"
              title="Reset map to full network"
              onClick={resetView}
            >
              <span aria-hidden="true">{"\u2922"}</span>
            </button>
          </div>
          {onSelectIntersection === undefined && onSelectGauge === undefined ? null : (
            <details className="map-controls__more" data-testid="map-center-tools">
              <summary className="map-controls__summary">Use map center</summary>
              <div className="map-controls__body">
                {onSelectIntersection === undefined ? null : (
                  <>
                    <button
                      type="button"
                      className="map-controls__button map-controls__button--wide"
                      data-testid="map-center-details"
                      onClick={inspectAtCenter}
                    >
                      Show details of nearest intersection to map center
                    </button>
                    <button
                      type="button"
                      className="map-controls__button map-controls__button--wide"
                      data-testid="map-center-origin"
                      onClick={() => pickAtCenter("origin")}
                    >
                      Use nearest intersection to map center as origin
                    </button>
                    <button
                      type="button"
                      className="map-controls__button map-controls__button--wide"
                      data-testid="map-center-destination"
                      onClick={() => pickAtCenter("destination")}
                    >
                      Use nearest intersection to map center as destination
                    </button>
                  </>
                )}
                {onSelectGauge === undefined ? null : (
                  <button
                    type="button"
                    className="map-controls__button map-controls__button--wide"
                    data-testid="map-center-gauge"
                    onClick={pickGaugeAtCenter}
                  >
                    Select nearest flood gauge to map center
                  </button>
                )}
              </div>
            </details>
          )}
          {chokepoints.length === 0 || onSelectChokepoint === undefined ? null : (
            <details className="map-controls__more" data-testid="map-candidate-tools">
              <summary className="map-controls__summary">Chokepoint candidates</summary>
              <div className="map-controls__body">
                <button
                  type="button"
                  className="map-controls__button map-controls__button--wide"
                  data-testid="map-candidate-first"
                  onClick={() => stepCandidate("first")}
                >
                  Select first chokepoint candidate
                </button>
                <button
                  type="button"
                  className="map-controls__button map-controls__button--wide"
                  data-testid="map-candidate-previous"
                  onClick={() => stepCandidate("previous")}
                >
                  Select previous chokepoint candidate
                </button>
                <button
                  type="button"
                  className="map-controls__button map-controls__button--wide"
                  data-testid="map-candidate-next"
                  onClick={() => stepCandidate("next")}
                >
                  Select next chokepoint candidate
                </button>
                <button
                  type="button"
                  className="map-controls__button map-controls__button--wide"
                  data-testid="map-candidate-center"
                  onClick={pickCandidateAtCenter}
                >
                  Select chokepoint candidate nearest map center
                </button>
              </div>
            </details>
          )}
        </div>
      ) : null}
      <p id={instructionsId} className="sr-only" data-testid="map-instructions">
        Keyboard: focus the map, then use the arrow keys to pan and the plus and minus keys to zoom. The map controls provide
        zoom, reset, and buttons that pick the intersection or flood gauge nearest the map center, and that step through the
        chokepoint candidates. Origin, destination, gauge, and candidate can also be chosen from the route selectors, the gauge
        ranking table, and the candidate lists.
      </p>
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="map-control-status">
        {controlStatus}
      </div>
      {omissionText === null && stressOmissionText === null ? null : (
        <div className="map-view__warnings">
          {omissionText === null ? null : (
            <p className="map-view__warning banner banner--warning" role="note" data-testid="map-warning">
              {omissionText}
            </p>
          )}
          {stressOmissionText === null ? null : (
            <p className="map-view__warning banner banner--warning" role="note" data-testid="map-stress-warning">
              {stressOmissionText}
            </p>
          )}
        </div>
      )}
      {configuredCartoKey() === "" ? (
        <p className="map-key-notice" role="note" data-testid="map-key-notice">
          Street map tiles need a free CARTO API key. Set <code>VITE_CARTO_API_KEY</code> (see <code>.env.example</code>). The flood
          layers still work.
        </p>
      ) : null}
      {showLegend ? <MapLegend showGraphMesh={showGraphMesh} onShowGraphMeshChange={setShowGraphMesh} /> : null}
      <div id={summaryId} className="sr-only" data-testid="map-summary">
        {summary}
      </div>
    </div>
  );
}
