/**
 * Detail builders for the map popups and the `Non_Map_Detail_Surface` (design, "Map descriptor,
 * popup, legend, and lifecycle design - popup safety"; Requirements 9.1-9.6, 10.1-10.10, 11.6, 16.1,
 * 16.4-16.5).
 *
 * `buildIntersectionDetailSurface(id, state, graph)`, `buildChokepointDetailSurface(id, state, graph)`,
 * and `buildGaugeDetail(id, state, ...)` are the typed builders; `detailViewFor` and
 * `nonMapDetailViews` turn them into the shared `DetailView` that both the Leaflet popup and the React
 * surface render. A gauge uses the reducer's `GaugeDetailSurface` (`buildGaugeDetailSurface`), never a
 * second model.
 *
 * Pure module: no React, Leaflet, or RelateDb imports. Reads only accepted state, never starts analysis.
 */
import { isRenderableCoordinate } from "../data/spatialGrid";
import type { IntersectionId } from "../data/graphTypes";
import type { ValidatedGraphSession } from "../data/validatedGraphSession";
import {
  chokepointDetailView,
  gaugeDetailView,
  intersectionDetailView,
  unavailableDetailView,
  type ChokepointDetailSurface,
  type ChokepointFacts,
  type DetailTarget,
  type DetailView,
  type IntersectionDetailSurface,
} from "../map/detailSurfaces";
import type { AppState, GaugeDetailSurface, GaugeId } from "./appState";
import { buildGaugeDetailSurface } from "./gaugeDetailSurface";
import { chokepointViewFor, type SelectedChokepointView } from "./selectors";

interface Located {
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly coordinatesAvailable: boolean;
}

function locate(graph: ValidatedGraphSession | null, id: IntersectionId): Located | null {
  if (graph === null || graph.disposed) return null;
  try {
    const node = graph.indexes.intersectionById.get(id);
    if (node === undefined) return null;
    const available = isRenderableCoordinate(node.lat, node.lon);
    return {
      latitude: available ? node.lat : null,
      longitude: available ? node.lon : null,
      coordinatesAvailable: available,
    };
  } catch {
    return null; // disposed between the check and the read
  }
}

function factsOf(view: SelectedChokepointView): ChokepointFacts {
  return {
    rank: view.rank,
    detachedCount: view.detachedCount,
    detachedPercentage: view.detachedPercentage,
    impactLabel: view.impact === null ? "unavailable" : view.impact.label,
    distanceDeltaM: view.impact === null ? null : view.impact.distanceDeltaM,
  };
}

/**
 * Detail of an intersection: identifier, coordinates or `coordinates unavailable`, scenario status,
 * disabled status, and chokepoint facts when it is a current candidate. Null for an id not in the graph.
 */
export function buildIntersectionDetailSurface(
  id: IntersectionId,
  state: AppState,
  graph: ValidatedGraphSession | null = state.graph,
): IntersectionDetailSurface | null {
  const located = locate(graph, id);
  if (located === null) return null;
  const candidate = chokepointViewFor(state, graph, id);
  return {
    kind: "intersection",
    intersectionId: id,
    ...located,
    scenarioStatus: state.scenario?.nodeState.get(id) ?? "unknown",
    disabled: state.floodLine.stress.disabledIntersectionSet.has(id),
    candidate: candidate === null ? null : factsOf(candidate),
  };
}

/** Detail of a chokepoint candidate of the current accepted result. Null when it is not one. */
export function buildChokepointDetailSurface(
  id: IntersectionId,
  state: AppState,
  graph: ValidatedGraphSession | null = state.graph,
): ChokepointDetailSurface | null {
  const view = chokepointViewFor(state, graph, id);
  if (view === null) return null;
  return {
    kind: "chokepoint",
    intersectionId: id,
    latitude: view.latitude,
    longitude: view.longitude,
    coordinatesAvailable: view.coordinatesAvailable,
    scenarioStatus: view.scenarioStatus,
    disabled: view.disabled,
    candidate: factsOf(view),
  };
}

/**
 * Gauge detail for map and ranking selection. The reducer's stored detail is returned when it is for
 * this gauge, so every surface reads the one reducer-built model; otherwise it is built from the
 * ranking row with the same builder. `selected` overrides the stored selection (a click that has just
 * dispatched the selection and whose state update has not rendered yet). Null without a ranking row.
 */
export function buildGaugeDetail(
  id: GaugeId,
  state: AppState,
  selected?: boolean,
): GaugeDetailSurface | null {
  const stored = state.floodLine.selectedGaugeDetail;
  const isSelected = selected ?? state.floodLine.selectedGaugeId === id;
  if (stored !== null && stored.gaugeId === id && stored.selected === isSelected) return stored;
  const row = state.ranking.find((candidate) => candidate.hwm_id === id);
  if (row === undefined || state.graph === null || state.graph.disposed || state.scenario === null) return null;
  return buildGaugeDetailSurface({
    row,
    indexes: state.graph.indexes,
    scenario: state.scenario,
    stress: state.floodLine.stress,
    selected: isSelected,
  });
}

/** The shared view of one target, or null when the target is not in the graph or the current results. */
export function detailViewFor(
  target: DetailTarget,
  state: AppState,
  graph: ValidatedGraphSession | null = state.graph,
): DetailView | null {
  switch (target.kind) {
    case "intersection": {
      const surface = buildIntersectionDetailSurface(target.id, state, graph);
      return surface === null ? null : intersectionDetailView(surface);
    }
    case "chokepoint": {
      const surface = buildChokepointDetailSurface(target.id, state, graph);
      return surface === null ? null : chokepointDetailView(surface);
    }
    case "gauge": {
      const surface = buildGaugeDetail(target.id, state, target.selected);
      return surface === null ? null : gaugeDetailView(surface);
    }
  }
}

/**
 * Views the `Non_Map_Detail_Surface` shows, in a fixed order: selected gauge, selected candidate,
 * inspected intersection. A selection that is no longer available is simply absent (the reducer already
 * clears and announces a gauge or candidate that left the current result). Every view is available
 * with or without a renderable coordinate.
 */
export function nonMapDetailViews(
  state: AppState,
  graph: ValidatedGraphSession | null = state.graph,
  inspectedIntersectionId: IntersectionId | null = null,
): readonly DetailView[] {
  const views: DetailView[] = [];
  const { selectedGaugeId, selectedCandidateId } = state.floodLine;
  if (selectedGaugeId !== null) {
    const view = detailViewFor({ kind: "gauge", id: selectedGaugeId }, state, graph);
    views.push(
      view ??
        unavailableDetailView(
          { kind: "gauge", id: selectedGaugeId },
          "Gauge details are unavailable until the gauge ranking for the current revisions is ready.",
        ),
    );
  }
  if (selectedCandidateId !== null) {
    const view = detailViewFor({ kind: "chokepoint", id: selectedCandidateId }, state, graph);
    if (view !== null) views.push(view);
  }
  if (inspectedIntersectionId !== null) {
    const view = detailViewFor({ kind: "intersection", id: inspectedIntersectionId }, state, graph);
    if (view !== null) views.push(view);
  }
  return views;
}
