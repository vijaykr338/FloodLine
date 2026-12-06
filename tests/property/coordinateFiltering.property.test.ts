/**
 * Property 11: Coordinate filtering isolates only map rendering.
 *
 * Every generated case is analyzed twice through the production reducer and the production
 * synchronous executor: once on a graph where a random subset of intersections has a missing,
 * non-finite, or out-of-range coordinate, and once on the same graph with those coordinates replaced
 * by valid ones (same ids, roads, gauges, scenario, closures, and endpoints). The two runs must agree
 * on everything except the map:
 * - the invalid graph omits exactly the map descriptors whose coordinate is invalid, and every
 *   descriptor it keeps equals the descriptor of the valid-coordinate graph;
 * - the list and keyboard models (`entries`, disabled options, chokepoint lists) keep every item, in
 *   the same order, and say `coordinates unavailable` only for the invalid ones;
 * - the shared Non_Map_Detail_Surface views carry identical facts, except that the coordinate row of an
 *   invalid item reads `coordinates unavailable`;
 * - routes, KPIs, components, gauge ranking, diagnosis, chokepoint order, and route-aware impacts are
 *   equal.
 *
 * **Validates: Requirements 9.5, 11.6, 11.8**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createSynchronousExecutor } from "../../src/analysis/analysisCoordinator";
import { computeActiveComponents } from "../../src/analysis/connectedComponents";
import { appReducer } from "../../src/app/appReducer";
import type { AppState } from "../../src/app/appState";
import { buildGaugeDetail, detailViewFor, nonMapDetailViews } from "../../src/app/detailSelectors";
import { disabledIntersectionOptions, visibleChokepoints } from "../../src/app/selectors";
import type { GraphSnapshot, IntersectionId } from "../../src/data/graphTypes";
import { isRenderableCoordinate } from "../../src/data/spatialGrid";
import { COORDINATES_UNAVAILABLE_TEXT, type DetailView } from "../../src/map/detailSurfaces";
import {
  buildChokepointDescriptors,
  buildDisabledIntersectionDescriptors,
  buildDisabledRoadDescriptors,
  buildMapProjection,
  COORDINATES_UNAVAILABLE,
  projectIncidentRoadOrdinals,
} from "../../src/map/mapLayers";
import { buildViewportIndex } from "../../src/map/viewportIndex";
import {
  createFloodLineFixtureSession,
  createGraphReadyState,
} from "../../src/testFixtures/floodlineFixtures";
import { buildGraphSnapshot } from "../../src/testFixtures/graphGenerators";
import { stressFixtureCaseArbitrary } from "../../src/testFixtures/scenarioGenerators";
import type { StressFixtureCase } from "../../src/testFixtures/scenarioGenerators";
import { deepEqualStructural, floodlinePropertyConfig } from "./propertyTestHelpers";

// Feature: floodline-stress-testing, Property 11: Coordinate filtering isolates only map rendering

const ascending = (values: Iterable<number>): number[] => [...values].sort((a, b) => a - b);

// ---------------------------------------------------------------------------
// Twin graphs
// ---------------------------------------------------------------------------

/** The same records with every non-renderable coordinate replaced by a valid one. */
function repairCoordinates(graph: GraphSnapshot): GraphSnapshot {
  const intersections = graph.intersections.map((node, position) =>
    isRenderableCoordinate(node.lat, node.lon)
      ? node
      : { ...node, lat: 35.2 + (position % 40) * 0.002, lon: -82.9 + Math.floor(position / 40) * 0.002 },
  );
  return buildGraphSnapshot({ intersections, gauges: graph.gauges, roads: graph.roads, floods: graph.floods });
}

interface Run {
  readonly graph: GraphSnapshot;
  readonly state: AppState;
  readonly components: ReturnType<typeof computeActiveComponents>;
  /** Intersections of this graph whose coordinate cannot be drawn. */
  readonly invalid: ReadonlySet<IntersectionId>;
}

/** Reduces the case into app state with the production reducer and accepts one production analysis result. */
function run(graph: GraphSnapshot, fixture: StressFixtureCase): Run {
  const session = createFloodLineFixtureSession({ snapshot: graph });
  let state = createGraphReadyState(session);
  const dispatch = (action: Parameters<typeof appReducer>[1]): void => {
    state = appReducer(state, action);
  };
  if (fixture.scenario.presetId !== "custom") dispatch({ type: "SELECT_PRESET", presetId: fixture.scenario.presetId });
  dispatch({ type: "SET_SEVERITY", severity: fixture.scenario.severity });
  dispatch({
    type: "SET_PARAMETERS",
    change: { nodeIntensity: fixture.scenario.nodeIntensity, roadIntensity: fixture.scenario.roadIntensity },
  });
  for (const id of fixture.disabledIds) dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: id });
  dispatch({ type: "SELECT_ORIGIN", intersectionId: fixture.originId });
  dispatch({ type: "SELECT_DESTINATION", intersectionId: fixture.destinationId });

  const scenario = state.scenario;
  if (scenario === null) throw new Error("graph-ready state has no scenario overlay");
  const request = {
    overlay: scenario,
    stress: state.floodLine.stress,
    originId: state.originId,
    destinationId: state.destinationId,
  };
  const executor = createSynchronousExecutor({ snapshot: graph, indexes: session.indexes, now: () => 0 });
  const token = 1;
  const key = {
    scenarioRevision: scenario.revision,
    stressRevision: request.stress.revision,
    originId: request.originId,
    destinationId: request.destinationId,
  };
  dispatch({ type: "ANALYSIS_STARTED", requestToken: token, key });
  const result = executor.run(request, token);
  if (!("key" in result)) throw new Error("the synchronous executor returned a promise");
  dispatch({ type: "ANALYSIS_COMPLETED", token, result });

  // Local selections the detail surfaces read; neither starts analysis nor changes a revision.
  const firstCandidate = state.floodLine.candidates?.candidates[0]?.intersectionId ?? null;
  dispatch({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId: firstCandidate });
  const firstGauge = state.ranking[0]?.hwm_id ?? null;
  dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: firstGauge, source: "ranking" });

  const invalid = new Set(
    graph.intersections.filter((node) => !isRenderableCoordinate(node.lat, node.lon)).map((node) => node.id),
  );
  return {
    graph,
    state,
    components: computeActiveComponents(graph, { scenario, stress: state.floodLine.stress }),
    invalid,
  };
}

// ---------------------------------------------------------------------------
// Map side
// ---------------------------------------------------------------------------

interface MapSide {
  readonly disabledIds: readonly IntersectionId[];
  readonly incidentOrdinals: readonly number[];
  readonly candidates: ReturnType<typeof visibleChokepoints>["all"];
  readonly disabledIntersections: ReturnType<typeof buildDisabledIntersectionDescriptors>;
  readonly disabledRoads: ReturnType<typeof buildDisabledRoadDescriptors>;
  readonly chokepoints: ReturnType<typeof buildChokepointDescriptors>;
  readonly projection: ReturnType<typeof buildMapProjection>;
}

function mapSide(r: Run): MapSide {
  const session = r.state.graph;
  if (session === null) throw new Error("graph session missing");
  const indexes = session.indexes;
  const index = buildViewportIndex(r.graph.roads, indexes);
  const scenario = r.state.scenario;
  const disabledIds = r.state.floodLine.stress.disabledIntersectionIds;
  const incidentOrdinals = projectIncidentRoadOrdinals(disabledIds, indexes);
  const candidates = visibleChokepoints(r.state).all;
  const selectedChokepointId = r.state.floodLine.selectedCandidateId;
  return {
    disabledIds,
    incidentOrdinals,
    candidates,
    disabledIntersections: buildDisabledIntersectionDescriptors(disabledIds, index),
    disabledRoads: buildDisabledRoadDescriptors(incidentOrdinals, index, scenario),
    chokepoints: buildChokepointDescriptors(candidates, index, selectedChokepointId),
    projection: buildMapProjection({
      index,
      overlay: scenario,
      roadOrdinals: [],
      intersectionIds: [],
      gaugeHwmIds: [],
      originId: r.state.originId,
      destinationId: r.state.destinationId,
      disabledIntersectionIds: disabledIds,
      incidentRoadOrdinals: incidentOrdinals,
      chokepoints: candidates,
      selectedChokepointId,
    }),
  };
}

// ---------------------------------------------------------------------------
// Detail side
// ---------------------------------------------------------------------------

/** Rows and flags of a view with the coordinate row removed. */
function withoutCoordinates(view: DetailView) {
  return { kind: view.kind, key: view.key, title: view.title, rows: view.rows.filter((row) => row.id !== "coordinates") };
}

function coordinateRow(view: DetailView): string | undefined {
  return view.rows.find((row) => row.id === "coordinates")?.text;
}

/** Every detail the Non_Map_Detail_Surface can show for this state, keyed by the entity it describes. */
function detailViews(r: Run, inspected: IntersectionId | null): Map<string, DetailView | null> {
  const { state } = r;
  const out = new Map<string, DetailView | null>();
  const ids = ascending(
    new Set<number>([
      ...state.floodLine.stress.disabledIntersectionIds,
      ...(state.floodLine.candidates?.candidates.map((candidate) => candidate.intersectionId) ?? []),
      ...(inspected === null ? [] : [inspected]),
    ]),
  );
  for (const id of ids) {
    out.set(`intersection:${id}`, detailViewFor({ kind: "intersection", id }, state));
    out.set(`chokepoint:${id}`, detailViewFor({ kind: "chokepoint", id }, state));
  }
  for (const row of state.ranking) out.set(`gauge:${row.hwm_id}`, detailViewFor({ kind: "gauge", id: row.hwm_id }, state));
  for (const view of nonMapDetailViews(state, state.graph, inspected)) out.set(`surface:${view.key}`, view);
  return out;
}

/** Intersection an item belongs to, for deciding whether its coordinate is invalid. */
function ownerOf(key: string, r: Run, valid: Run): IntersectionId | null {
  const [kind, rawId] = key.split(":") as [string, string];
  const id = Number(rawId);
  if (kind === "gauge") {
    return valid.graph.floods.find((link) => link.hwm_id === id)?.intersectionId ?? null;
  }
  if (kind === "surface") {
    // `surface:<viewKey>` where the view key is `<kind>:<id>`.
    const [, viewKind, viewId] = key.split(":") as [string, string, string];
    return ownerOf(`${viewKind}:${viewId}`, r, valid);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Property
// ---------------------------------------------------------------------------

describe("Property 11: Coordinate filtering isolates only map rendering", () => {
  it("invalid coordinates omit only their map descriptors and change no list, detail, or analysis value", () => {
    let withInvalid = 0;
    let withInvalidDisabled = 0;
    let withInvalidCandidate = 0;
    let withInvalidGauge = 0;
    fc.assert(
      fc.property(stressFixtureCaseArbitrary(), fc.nat(10_000), (fixture, inspectRaw) => {
        const repaired = repairCoordinates(fixture.graph);
        const bad = run(fixture.graph, fixture);
        const good = run(repaired, fixture);
        const { invalid } = bad;
        expect(good.invalid.size).toBe(0);
        if (invalid.size > 0) withInvalid += 1;

        // --- Analysis values are untouched ---------------------------------------------------
        const a = bad.state;
        const b = good.state;
        expect(deepEqualStructural(a.baselineRoute, b.baselineRoute)).toBe(true);
        expect(deepEqualStructural(a.floodSafeRoute, b.floodSafeRoute)).toBe(true);
        expect(deepEqualStructural(a.diagnosis, b.diagnosis)).toBe(true);
        expect(deepEqualStructural(a.kpis, b.kpis)).toBe(true);
        expect(deepEqualStructural(a.ranking, b.ranking)).toBe(true);
        expect(deepEqualStructural(bad.components, good.components)).toBe(true);
        expect(deepEqualStructural(a.floodLine.candidates, b.floodLine.candidates)).toBe(true);
        expect(deepEqualStructural(a.floodLine.impacts, b.floodLine.impacts)).toBe(true);
        expect(a.analysisKey).toEqual(b.analysisKey);
        expect(a.scenario?.revision).toBe(b.scenario?.revision);
        expect(a.floodLine.stress.revision).toBe(b.floodLine.stress.revision);
        expect(a.floodLine.stress.disabledIntersectionIds).toEqual(b.floodLine.stress.disabledIntersectionIds);

        // --- List and keyboard models keep every item, in order ------------------------------
        const badList = visibleChokepoints(a);
        const goodList = visibleChokepoints(b);
        expect(badList).toEqual(goodList);
        expect(badList.all.map((item) => item.intersectionId)).toEqual(
          (a.floodLine.candidates?.candidates ?? []).map((candidate) => candidate.intersectionId),
        );

        const badOptions = disabledIntersectionOptions(a);
        const goodOptions = disabledIntersectionOptions(b);
        expect(badOptions.map((option) => option.intersectionId)).toEqual(
          goodOptions.map((option) => option.intersectionId),
        );
        expect(badOptions.map((option) => option.intersectionId)).toEqual([...fixture.disabledIds]);
        badOptions.forEach((option, position) => {
          const peer = goodOptions[position]!;
          expect(option.scenarioStatus).toBe(peer.scenarioStatus);
          expect(option.restoreLabel).toBe(peer.restoreLabel);
          expect(option.coordinatesAvailable).toBe(!invalid.has(option.intersectionId));
          expect(peer.coordinatesAvailable).toBe(true);
          if (invalid.has(option.intersectionId)) {
            expect(option.coordinateText).toBe(COORDINATES_UNAVAILABLE);
            expect(option.label).toContain(COORDINATES_UNAVAILABLE);
          } else {
            expect(option).toEqual(peer);
          }
        });

        // --- Map descriptors: only the invalid ones are omitted ------------------------------
        const mapBad = mapSide(bad);
        const mapGood = mapSide(good);
        expect(mapBad.disabledIds).toEqual(mapGood.disabledIds);
        expect(mapBad.incidentOrdinals).toEqual(mapGood.incidentOrdinals);
        expect(mapBad.candidates).toEqual(mapGood.candidates);

        // Disabled intersections
        const expectedDisabledOmitted = mapBad.disabledIds.filter((id) => invalid.has(id));
        expect(mapGood.disabledIntersections.skipped).toBe(0);
        expect(mapBad.disabledIntersections.omitted).toEqual(expectedDisabledOmitted);
        expect(mapBad.disabledIntersections.skipped).toBe(expectedDisabledOmitted.length);
        expect(mapBad.disabledIntersections.entries.map((entry) => entry.id)).toEqual(
          mapGood.disabledIntersections.entries.map((entry) => entry.id),
        );
        for (const entry of mapBad.disabledIntersections.entries) {
          expect(entry.onMap).toBe(!invalid.has(entry.id));
          if (invalid.has(entry.id)) expect(entry.coordinates).toBe(COORDINATES_UNAVAILABLE);
        }
        expect(mapBad.disabledIntersections.descriptors).toEqual(
          mapGood.disabledIntersections.descriptors.filter((descriptor) => !invalid.has(descriptor.intersectionId)),
        );
        if (expectedDisabledOmitted.length > 0) withInvalidDisabled += 1;

        // Excluded incident roads
        const roadByOrdinal = new Map(fixture.graph.roads.map((road) => [road.ordinal, road] as const));
        const undrawable = (ordinal: number): boolean => {
          const road = roadByOrdinal.get(ordinal)!;
          return invalid.has(road.fromId) || invalid.has(road.toId);
        };
        const expectedRoadsOmitted = mapBad.incidentOrdinals.filter(undrawable);
        expect(mapGood.disabledRoads.skipped).toBe(0);
        expect(mapBad.disabledRoads.omitted).toEqual(expectedRoadsOmitted);
        expect(mapBad.disabledRoads.entries.map((entry) => entry.id)).toEqual(
          mapGood.disabledRoads.entries.map((entry) => entry.id),
        );
        for (const entry of mapBad.disabledRoads.entries) expect(entry.onMap).toBe(!undrawable(entry.id));
        expect(mapBad.disabledRoads.descriptors).toEqual(
          mapGood.disabledRoads.descriptors.filter((descriptor) => !undrawable(descriptor.ordinal)),
        );
        // The exclusion cue never replaces the flood status.
        for (const descriptor of mapBad.disabledRoads.descriptors) {
          expect(descriptor.scenarioStatus).toBe(a.scenario?.roadState.get(descriptor.ordinal));
        }

        // Chokepoint candidates keep discovery order in both entries and descriptors
        const expectedCandidatesOmitted = mapBad.candidates
          .map((item) => item.intersectionId)
          .filter((id) => invalid.has(id));
        expect(mapGood.chokepoints.skipped).toBe(0);
        expect(mapBad.chokepoints.omitted).toEqual(expectedCandidatesOmitted);
        expect(mapBad.chokepoints.entries.map((entry) => entry.id)).toEqual(
          mapBad.candidates.map((item) => item.intersectionId),
        );
        expect(mapBad.chokepoints.entries.map((entry) => entry.rank)).toEqual(
          mapGood.chokepoints.entries.map((entry) => entry.rank),
        );
        for (const entry of mapBad.chokepoints.entries) {
          expect(entry.onMap).toBe(!invalid.has(entry.id));
          if (invalid.has(entry.id)) expect(entry.coordinates).toBe(COORDINATES_UNAVAILABLE);
        }
        expect(mapBad.chokepoints.descriptors).toEqual(
          mapGood.chokepoints.descriptors.filter((descriptor) => !invalid.has(descriptor.intersectionId)),
        );
        if (expectedCandidatesOmitted.length > 0) withInvalidCandidate += 1;

        // Whole projection: counts and entries agree with the individual builders
        expect(mapBad.projection.stressOmissions).toEqual({
          disabledIntersections: expectedDisabledOmitted.length,
          disabledRoads: expectedRoadsOmitted.length,
          chokepoints: expectedCandidatesOmitted.length,
          total: expectedDisabledOmitted.length + expectedRoadsOmitted.length + expectedCandidatesOmitted.length,
        });
        expect(mapGood.projection.stressOmissions.total).toBe(0);
        expect(mapBad.projection.stressEntries.disabledIntersections).toEqual(mapBad.disabledIntersections.entries);
        expect(mapBad.projection.stressEntries.disabledRoads).toEqual(mapBad.disabledRoads.entries);
        expect(mapBad.projection.stressEntries.chokepoints).toEqual(mapBad.chokepoints.entries);

        // --- Shared Non_Map_Detail_Surface facts ---------------------------------------------
        const inspectedPool = bad.graph.intersections.map((node) => node.id);
        const inspected = inspectedPool.length === 0 ? null : (inspectedPool[inspectRaw % inspectedPool.length] ?? null);
        const badViews = detailViews(bad, inspected);
        const goodViews = detailViews(good, inspected);
        expect([...badViews.keys()]).toEqual([...goodViews.keys()]);
        for (const [key, badView] of badViews) {
          const goodView = goodViews.get(key) ?? null;
          // Availability: a detail exists with and without valid coordinates.
          expect(badView === null).toBe(goodView === null);
          if (badView === null || goodView === null) continue;
          const owner = ownerOf(key, bad, good);
          const ownerInvalid = owner !== null && invalid.has(owner);
          // Facts: everything except the coordinate row is identical.
          expect(withoutCoordinates(badView)).toEqual(withoutCoordinates(goodView));
          expect(badView.coordinatesAvailable).toBe(!ownerInvalid && goodView.coordinatesAvailable);
          if (ownerInvalid) {
            if (badView.kind === "gauge") withInvalidGauge += 1;
            expect(coordinateRow(badView)).toBe(COORDINATES_UNAVAILABLE_TEXT);
            expect(coordinateRow(goodView)).not.toBe(COORDINATES_UNAVAILABLE_TEXT);
          } else {
            expect(badView).toEqual(goodView);
          }
        }
        // The selected gauge detail is a reducer-owned model whose facts match too.
        const gaugeId = a.floodLine.selectedGaugeId;
        expect(gaugeId).toBe(b.floodLine.selectedGaugeId);
        if (gaugeId !== null) {
          const badGauge = buildGaugeDetail(gaugeId, a);
          const goodGauge = buildGaugeDetail(gaugeId, b);
          expect(badGauge).not.toBeNull();
          expect(goodGauge).not.toBeNull();
          if (badGauge !== null && goodGauge !== null) {
            const { latitude: _la, longitude: _lo, coordinatesAvailable: _ca, ...badFacts } = badGauge;
            const { latitude: _la2, longitude: _lo2, coordinatesAvailable: _ca2, ...goodFacts } = goodGauge;
            expect(badFacts).toEqual(goodFacts);
            expect(badGauge.coordinatesAvailable).toBe(!invalid.has(badGauge.linkedIntersectionId));
          }
        }
      }),
      floodlinePropertyConfig(11),
    );
    // The generators must actually exercise invalid coordinates on every kind of item.
    expect(withInvalid).toBeGreaterThan(0);
    expect(withInvalidDisabled).toBeGreaterThan(0);
    expect(withInvalidCandidate).toBeGreaterThan(0);
    expect(withInvalidGauge).toBeGreaterThan(0);
  });
});
