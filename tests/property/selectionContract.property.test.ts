// @vitest-environment jsdom
/**
 * Property 12: Map, list, and gauge selection use one local contract.
 *
 * For any renderable or non-renderable gauge or candidate, every selection source delivers the same typed
 * identifier to the same callback and produces the same selected state, typed detail surface, accessible
 * names, semantic selected state (`aria-pressed`), and local-action contract, without starting analysis or
 * changing either revision:
 *
 * - gauges: map selection (the id `selectNearestGauge` resolves, the callback the map calls), the map's
 *   keyboard control (ids from `buildGaugeOptions`), and the real `GaugeRankingPanel` driven by a pointer
 *   click, Enter, Space, and ArrowDown navigation followed by Enter;
 * - candidates: a real `LeafletController` marker click, the map's keyboard steps
 *   (`stepChokepointSelection`), and the ids of the quick-list and full-list models. The quick-list and
 *   full-list controls are not built yet (task 8); their ids come from the selectors they will render and
 *   they call the same `FLOODLINE_SELECT_CANDIDATE` callback `App.tsx` passes to the map.
 *
 * The host component below wires the callbacks exactly as `App.tsx` does (`selectGauge`, `selectChokepoint`,
 * the production reducer, `NonMapDetailSurface`); a drift guard test reads `App.tsx` to keep that true.
 * jsdom does not synthesize a click from Enter or Space, so `pressKey` applies the native button rule: the
 * click happens only when keydown/keyup were not default-prevented.
 *
 * **Validates: Requirements 6.8, 8.6, 9.2, 9.5, 9.6, 10.1, 10.3, 10.4, 10.5, 10.8, 10.9**
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import * as fc from "fast-check";
import { createElement, useReducer } from "react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GaugeRankingRow } from "../../src/analysis/gaugeRanking";
import { appReducer, currentAnalysisKey } from "../../src/app/appReducer";
import type { AppAction, AppState, FloodLineAnalysisResult } from "../../src/app/appState";
import { detailViewFor, nonMapDetailViews } from "../../src/app/detailSelectors";
import {
  chokepointQuickList,
  gaugeRankingRows,
  isStale,
  selectedChokepointView,
  visibleChokepoints,
} from "../../src/app/selectors";
import { GaugeRankingPanel } from "../../src/features/gauges/GaugeRankingPanel";
import { NonMapDetailSurface } from "../../src/features/floodline/NonMapDetailSurface";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import { gaugeDetailView } from "../../src/map/detailSurfaces";
import { LeafletController } from "../../src/map/leafletController";
import type { MapControllerCallbacks } from "../../src/map/leafletController";
import { renderDetailView } from "../../src/map/leafletController";
import {
  buildGaugeOptions,
  formatCoordinates,
  selectNearestGauge,
  stepChokepointSelection,
  summarizeGauge,
} from "../../src/map/mapSelection";
import { buildViewportIndex } from "../../src/map/viewportIndex";
import type { ViewportIndex } from "../../src/map/viewportIndex";
import { createFloodLineFixtureSession, createGraphReadyState } from "../../src/testFixtures/floodlineFixtures";
import { createDeterministicFixture } from "../../src/testFixtures/floodlineHarness";
import type {
  ChokepointCandidate,
  RouteAwareImpact,
  RouteAwareImpactLabel,
  StateFreshnessKey,
} from "../../src/testFixtures/floodlineHarness";
import { buildGraphSnapshot, makeFloodLink, makeGauge, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";
import { floodlinePropertyConfig } from "./propertyTestHelpers";

afterEach(cleanup);

// ---------------------------------------------------------------------------
// Generated world: a small graph, ranking rows, candidates, closures, invalid coordinates
// ---------------------------------------------------------------------------

const INVALID_KINDS = ["nan-lat", "inf-lon", "lat-range", "lon-range"] as const;
type InvalidKind = (typeof INVALID_KINDS)[number];
const LABELS: readonly RouteAwareImpactLabel[] = [
  "hard_cut",
  "detour",
  "network_bridge",
  "no-significant-route-impact",
  "unavailable",
];

interface WorldSpec {
  readonly nodeCount: number;
  readonly invalid: readonly (InvalidKind | null)[];
  /** Node indexes that carry a gauge, in rank order (rank 1 first). */
  readonly gaugeNodes: readonly number[];
  readonly hwmSuffix: readonly number[];
  readonly lengths: readonly number[];
  /** Node indexes that are discovered candidates, in discovery order. */
  readonly candidateNodes: readonly number[];
  readonly labels: readonly RouteAwareImpactLabel[];
  readonly deltas: readonly number[];
  readonly disabled: readonly number[];
}

const worldSpecArbitrary: fc.Arbitrary<WorldSpec> = fc.integer({ min: 3, max: 8 }).chain((nodeCount) => {
  const indexes = Array.from({ length: nodeCount }, (_, index) => index);
  const perNode = <T>(arbitrary: fc.Arbitrary<T>) => fc.array(arbitrary, { minLength: nodeCount, maxLength: nodeCount });
  return fc.record({
    nodeCount: fc.constant(nodeCount),
    invalid: perNode(fc.option(fc.constantFrom(...INVALID_KINDS), { nil: null, freq: 3 })),
    gaugeNodes: fc.shuffledSubarray(indexes, { minLength: 1 }),
    hwmSuffix: perNode(fc.integer({ min: 1, max: 999 })),
    lengths: perNode(fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 20_000 }))),
    candidateNodes: fc.shuffledSubarray(indexes),
    labels: perNode(fc.constantFrom(...LABELS)),
    deltas: perNode(fc.integer({ min: 501, max: 5000 })),
    disabled: fc.subarray(indexes, { maxLength: 2 }),
  });
});

interface World {
  readonly spec: WorldSpec;
  /** State after `GRAPH_READY`, the closures, and one accepted analysis result. */
  readonly base: AppState;
  readonly viewportIndex: ViewportIndex;
  readonly rows: readonly GaugeRankingRow[];
  readonly candidateIds: readonly number[];
  readonly nodeId: (index: number) => number;
  readonly renderable: (intersectionId: number) => boolean;
}

const NODE_ID_BASE = 7000;
const fixtureTemplate = (() => {
  const analysis = createDeterministicFixture("graph-ready").analysis;
  if (analysis === null) throw new Error("graph-ready fixture has no analysis result");
  return analysis;
})();

function coordinatesOf(index: number, kind: InvalidKind | null): { lat: number; lon: number } {
  const lat = 35.5 + index * 0.01;
  const lon = -82.5 + index * 0.01;
  switch (kind) {
    case "nan-lat":
      return { lat: Number.NaN, lon };
    case "inf-lon":
      return { lat, lon: Number.POSITIVE_INFINITY };
    case "lat-range":
      return { lat: 91.5, lon };
    case "lon-range":
      return { lat, lon: -181.25 };
    case null:
      return { lat, lon };
  }
}

function buildWorld(spec: WorldSpec): World {
  const nodeId = (index: number): number => NODE_ID_BASE + index;
  const hwmOf = (index: number): number => (index + 1) * 1000 + (spec.hwmSuffix[index] as number);
  const ids = Array.from({ length: spec.nodeCount }, (_, index) => nodeId(index));
  const snapshot = buildGraphSnapshot({
    intersections: ids.map((id, index) =>
      makeIntersection(id, {
        ...coordinatesOf(index, spec.invalid[index] ?? null),
        is_flooded: index % 2 === 0,
        hwm_count: spec.gaugeNodes.includes(index) ? 1 : 0,
      }),
    ),
    gauges: spec.gaugeNodes.map((index) => makeGauge(hwmOf(index))),
    roads: ids.slice(1).map((id, index) => makeRoad(index, ids[index] as number, id, 100)),
    floods: spec.gaugeNodes.map((index) => makeFloodLink(hwmOf(index), nodeId(index))),
  });
  const session = createFloodLineFixtureSession({ snapshot });
  const indexes = buildGraphIndexes(snapshot);
  const viewportIndex = buildViewportIndex(snapshot.roads, indexes);

  // Closures first (each is a stress revision), then one accepted result for the final key.
  let state = createGraphReadyState(session);
  for (const index of spec.disabled) {
    state = appReducer(state, { type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: nodeId(index) });
  }
  const key = currentAnalysisKey(state) as StateFreshnessKey;
  state = appReducer(state, { type: "ANALYSIS_STARTED", requestToken: 1, key });

  const lengths = spec.gaugeNodes.map((index) => spec.lengths[index] as number).sort((a, b) => b - a);
  const rows: GaugeRankingRow[] = spec.gaugeNodes.map((index, position) => {
    const length = lengths[position] as number;
    const count = length === 0 ? 0 : 1 + (length % 4);
    return {
      rank: position + 1,
      hwm_id: hwmOf(index),
      intersectionId: nodeId(index),
      affected_count: 1,
      floodedRoadLengthM: length,
      floodedRoadCount: count,
      linkedIntersectionHwmCount: 1,
      impactKey: [length, count, 1, -hwmOf(index)] as const,
    };
  });

  const candidates: ChokepointCandidate[] = spec.candidateNodes.map((index, position) => {
    const detachedCount = 1 + ((index + position) % 4);
    return {
      intersectionId: nodeId(index),
      lccSize: spec.nodeCount,
      detachedCount,
      detachedPercentage: (100 * detachedCount) / Math.max(1, spec.nodeCount - 1),
      rankKey: [-detachedCount, nodeId(index)] as const,
      scenarioRevision: key.scenarioRevision,
      stressRevision: key.stressRevision,
    };
  });
  const impacts: RouteAwareImpact[] = candidates.map((candidate, position) => {
    const index = spec.candidateNodes[position] as number;
    const label = spec.labels[index] as RouteAwareImpactLabel;
    const detour = label === "detour";
    return {
      candidateId: candidate.intersectionId,
      label,
      currentDistanceM: detour ? 1000 : null,
      replacementDistanceM: detour ? 1000 + (spec.deltas[index] as number) : null,
      distanceDeltaM: detour ? (spec.deltas[index] as number) : null,
      detachedCount: candidate.detachedCount,
      detachedPercentage: candidate.detachedPercentage,
      reason: label === "unavailable" ? "no-current-flood-safe-route" : label === "hard_cut" ? "candidate-closure" : null,
      key,
    };
  });
  const result: FloodLineAnalysisResult = {
    ...fixtureTemplate,
    key,
    ranking: { scenarioRevision: key.scenarioRevision, stressRevision: key.stressRevision, rows },
    chokepoints: {
      key,
      lccId: String(nodeId(0)),
      lccSize: spec.nodeCount,
      candidates,
      status: candidates.length > 0 ? "available" : "empty",
      reason: candidates.length > 0 ? null : "no-articulation-candidates",
    },
    impacts: { key, impacts, complete: true },
  };
  state = appReducer(state, { type: "ANALYSIS_COMPLETED", token: 1, result });
  if (state.floodLine.candidates === null || state.ranking.length !== rows.length || state.phase !== "ready") {
    throw new Error("the generated world was not accepted by the reducer");
  }

  const renderableIds = new Set(ids.filter((_, index) => spec.invalid[index] === null));
  return {
    spec,
    base: state,
    viewportIndex,
    rows,
    candidateIds: candidates.map((candidate) => candidate.intersectionId),
    nodeId,
    renderable: (intersectionId) => renderableIds.has(intersectionId),
  };
}

// ---------------------------------------------------------------------------
// Host: the callbacks `App.tsx` wires, over the production reducer and the real components
// ---------------------------------------------------------------------------

interface Probe {
  state: AppState;
  /** Actions dispatched by selection callbacks, in order. Cleared by the test between sources. */
  dispatched: AppAction[];
  /** `panTo` calls the app would make. */
  pans: Array<{ lat: number; lon: number }>;
  rawDispatch: (action: AppAction) => void;
  selectGauge: (hwmId: number, source: "map" | "ranking" | "keyboard") => void;
  selectChokepoint: (intersectionId: number) => void;
}

function createProbe(initial: AppState): Probe {
  const gaugeOptionById = new Map(
    buildGaugeOptions((initial.graph as NonNullable<AppState["graph"]>).indexes).map((option) => [option.id, option] as const),
  );
  const probe: Probe = {
    state: initial,
    dispatched: [],
    pans: [],
    rawDispatch: () => undefined,
    // Mirrors `selectGauge` in src/app/App.tsx.
    selectGauge(hwmId, source) {
      const graph = probe.state.graph;
      if (graph === null) return;
      const send = (action: AppAction): void => {
        probe.dispatched.push(action);
        probe.rawDispatch(action);
      };
      send({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: hwmId, source });
      const option = gaugeOptionById.get(hwmId);
      if (option !== undefined && option.lat !== null && option.lon !== null) probe.pans.push({ lat: option.lat, lon: option.lon });
      if (probe.state.ranking.some((row) => row.hwm_id === hwmId)) {
        const summary = summarizeGauge(graph.indexes, hwmId);
        if (summary !== null) send({ type: "ANNOUNCE", message: `Selected ${summary.text}` });
      }
    },
    // Mirrors `selectChokepoint` in src/app/App.tsx.
    selectChokepoint(intersectionId) {
      const graph = probe.state.graph;
      if (graph === null) return;
      const action: AppAction = { type: "FLOODLINE_SELECT_CANDIDATE", intersectionId };
      probe.dispatched.push(action);
      probe.rawDispatch(action);
      const node = graph.indexes.intersectionById.get(intersectionId);
      if (node !== undefined && Number.isFinite(node.lat) && Number.isFinite(node.lon) && Math.abs(node.lat) <= 90 && Math.abs(node.lon) <= 180) {
        probe.pans.push({ lat: node.lat, lon: node.lon });
      }
    },
  };
  return probe;
}

function Host({ initial, probe }: { readonly initial: AppState; readonly probe: Probe }): ReactElement {
  const [state, dispatch] = useReducer(appReducer, initial);
  probe.state = state;
  probe.rawDispatch = dispatch;
  return createElement(
    "div",
    null,
    createElement(GaugeRankingPanel, {
      rows: gaugeRankingRows(state),
      selectedHwmId: state.floodLine.selectedGaugeId,
      onSelectGauge: (hwmId: number) => probe.selectGauge(hwmId, "ranking"),
      stale: isStale(state),
    }),
    createElement(NonMapDetailSurface, { views: nonMapDetailViews(state, state.graph) }),
  );
}

interface Harness {
  readonly probe: Probe;
  readonly container: HTMLElement;
  readonly unmount: () => void;
}

function mount(world: World): Harness {
  const probe = createProbe(world.base);
  const rendered = render(createElement(Host, { initial: world.base, probe }));
  return { probe, container: rendered.container, unmount: rendered.unmount };
}

/** Clears the selection through the reducer, outside the action log. */
function clearSelection(h: Harness): void {
  act(() => {
    h.probe.rawDispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: null, source: "ranking" });
    h.probe.rawDispatch({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId: null });
  });
  h.probe.dispatched.length = 0;
  h.probe.pans.length = 0;
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function gaugeButton(h: Harness, hwmId: number): HTMLButtonElement {
  const button = h.container.querySelector<HTMLButtonElement>(`[data-hwm-id="${hwmId}"] button.gauge-row__select`);
  if (button === null) throw new Error(`no selection button for gauge ${hwmId}`);
  return button;
}

/**
 * Native button activation by key: Enter clicks on keydown, Space clicks on keyup, and only when the page did
 * not call `preventDefault` on the event. jsdom does not do this itself.
 */
function pressKey(button: HTMLElement, key: "Enter" | "Space"): void {
  button.focus();
  const notPrevented = fireEvent.keyDown(button, { key: key === "Enter" ? "Enter" : " ", code: key });
  if (!notPrevented) return;
  if (key === "Enter") {
    fireEvent.click(button);
    return;
  }
  if (fireEvent.keyUp(button, { key: " ", code: "Space" })) fireEvent.click(button);
}

function surfaceTexts(container: HTMLElement, kind: "gauge" | "chokepoint" | "intersection"): string[][] {
  return Array.from(container.querySelectorAll(`[data-testid="detail-surface-${kind}"]`)).map((article) => [
    article.querySelector("h3")?.textContent ?? "",
    ...Array.from(article.querySelectorAll("li")).map((item) => item.textContent ?? ""),
  ]);
}

const ANALYSIS_ACTION_TYPES: ReadonlySet<string> = new Set([
  "ANALYSIS_STARTED",
  "ANALYSIS_COMPLETED",
  "ANALYSIS_FAILED",
  "RETRY_ANALYSIS",
  "SET_SEVERITY",
  "SET_PARAMETERS",
  "SELECT_PRESET",
  "CLEAR_CONDITIONS",
  "SELECT_ORIGIN",
  "SELECT_DESTINATION",
  "FLOODLINE_DISABLE_INTERSECTION",
  "FLOODLINE_RESTORE_INTERSECTION",
  "FLOODLINE_RESTORE_ALL",
  "FLOODLINE_RESET_DEMO",
  "FLOODLINE_APPLY_INTENT",
]);

/** Local-action contract: only selection (and announcements) were dispatched; revisions and results are untouched. */
function expectLocalOnly(h: Harness, base: AppState, selectionType: AppAction["type"]): void {
  const types = h.probe.dispatched.map((action) => action.type);
  for (const type of types) expect(ANALYSIS_ACTION_TYPES.has(type)).toBe(false);
  expect(types.filter((type) => type !== "ANNOUNCE")).toEqual([selectionType]);
  const state = h.probe.state;
  expect(state.scenario?.revision).toBe(base.scenario?.revision);
  expect(state.floodLine.stress).toBe(base.floodLine.stress);
  expect(state.floodLine.stress.revision).toBe(base.floodLine.stress.revision);
  expect(state.analysisKey).toBe(base.analysisKey);
  expect(state.pendingAnalysis).toBeNull();
  expect(state.phase).toBe(base.phase);
  expect(state.ranking).toBe(base.ranking);
  expect(state.floodLine.candidates).toBe(base.floodLine.candidates);
  expect(state.floodLine.impacts).toBe(base.floodLine.impacts);
  expect(state.baselineRoute).toBe(base.baselineRoute);
  expect(state.floodSafeRoute).toBe(base.floodSafeRoute);
  expect(state.floodLine.error).toBeNull();
}

// ---------------------------------------------------------------------------
// Gauges
// ---------------------------------------------------------------------------

const GAUGE_SOURCES = [
  "map-click",
  "map-keyboard",
  "ranking-pointer",
  "ranking-enter",
  "ranking-space",
  "ranking-arrow-enter",
] as const;
type GaugeSource = (typeof GAUGE_SOURCES)[number];

const EXPECTED_GAUGE_SOURCE_TAG: Record<GaugeSource, "map" | "keyboard" | "ranking"> = {
  "map-click": "map",
  "map-keyboard": "keyboard",
  "ranking-pointer": "ranking",
  "ranking-enter": "ranking",
  "ranking-space": "ranking",
  "ranking-arrow-enter": "ranking",
};

function coordinateText(world: World, intersectionId: number): string {
  const node = (world.base.graph as NonNullable<AppState["graph"]>).indexes.intersectionById.get(intersectionId);
  return world.renderable(intersectionId) && node !== undefined ? formatCoordinates(node.lat, node.lon) : "coordinates unavailable";
}

function accessibleNames(h: Harness): string[] {
  return Array.from(h.container.querySelectorAll<HTMLElement>("button.gauge-row__select")).map(
    (button) => button.getAttribute("aria-label") ?? "",
  );
}

/** Everything that must be identical whichever source selected the gauge (sources differ only in the logged `source` tag). */
function gaugeSnapshot(h: Harness) {
  const state = h.probe.state;
  const rows = Array.from(h.container.querySelectorAll<HTMLElement>("tr.gauge-row"));
  return {
    selectedGaugeId: state.floodLine.selectedGaugeId,
    selectedCandidateId: state.floodLine.selectedCandidateId,
    detail: state.floodLine.selectedGaugeDetail,
    deliveredIds: h.probe.dispatched.flatMap((action) => (action.type === "FLOODLINE_SELECT_GAUGE" ? [action.gaugeId] : [])),
    pressed: Array.from(h.container.querySelectorAll<HTMLElement>('button.gauge-row__select[aria-pressed="true"]')).map(
      (button) => button.textContent,
    ),
    unpressedCount: h.container.querySelectorAll('button.gauge-row__select[aria-pressed="false"]').length,
    rowSelected: rows.filter((row) => row.dataset["selected"] === "true").map((row) => row.dataset["hwmId"]),
    rowMarked: rows.filter((row) => row.querySelector(".gauge-row__selected-mark") !== null).map((row) => row.dataset["hwmId"]),
    rowClass: rows.filter((row) => row.classList.contains("gauge-row--selected")).map((row) => row.dataset["hwmId"]),
    names: accessibleNames(h),
    hints: Array.from(h.container.querySelectorAll('.sr-only[id^="gauge-row-"]')).map((hint) => hint.textContent),
    surface: surfaceTexts(h.container, "gauge"),
    otherSurfaces: [surfaceTexts(h.container, "chokepoint"), surfaceTexts(h.container, "intersection")],
    pans: h.probe.pans,
  };
}

function runGaugeSource(h: Harness, world: World, source: GaugeSource, target: GaugeRankingRow): void {
  const button = gaugeButton(h, target.hwm_id);
  switch (source) {
    case "map-click": {
      // The id the map's click handler resolves, delivered to the map's callback.
      const node = (world.base.graph as NonNullable<AppState["graph"]>).indexes.intersectionById.get(target.intersectionId);
      const hit = selectNearestGauge(world.viewportIndex, (node as { lat: number }).lat, (node as { lon: number }).lon);
      expect(hit?.hwmId).toBe(target.hwm_id);
      act(() => h.probe.selectGauge((hit as { hwmId: number }).hwmId, "map"));
      return;
    }
    case "map-keyboard": {
      const option = buildGaugeOptions((world.base.graph as NonNullable<AppState["graph"]>).indexes).find(
        (candidate) => candidate.id === target.hwm_id,
      );
      expect(option).toBeDefined();
      expect(option?.onMap).toBe(world.renderable(target.intersectionId));
      act(() => h.probe.selectGauge((option as { id: number }).id, "keyboard"));
      return;
    }
    case "ranking-pointer":
      fireEvent.click(button);
      return;
    case "ranking-enter":
      pressKey(button, "Enter");
      expect(document.activeElement).toBe(button);
      return;
    case "ranking-space":
      pressKey(button, "Space");
      expect(document.activeElement).toBe(button);
      return;
    case "ranking-arrow-enter": {
      const position = world.rows.findIndex((row) => row.hwm_id === target.hwm_id);
      const first = gaugeButton(h, (world.rows[0] as GaugeRankingRow).hwm_id);
      first.focus();
      for (let step = 0; step < position; step += 1) {
        const prevented = !fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown", code: "ArrowDown" });
        expect(prevented).toBe(true);
      }
      expect(document.activeElement).toBe(button);
      pressKey(button, "Enter");
      expect(document.activeElement).toBe(button);
      return;
    }
  }
}

/** Expected gauge facts, written from the world rather than read from the production detail builder. */
function expectedGaugeFacts(world: World, target: GaugeRankingRow): string[] {
  const state = world.base;
  const status = state.scenario?.nodeState.get(target.intersectionId) ?? "unknown";
  return [
    `Flood gauge ${target.hwm_id}`,
    `Intersection ${target.intersectionId}`,
    coordinateText(world, target.intersectionId),
    `Chokepoint rank ${target.rank}`,
    "Simulated impact:",
    `Scenario status: ${status}`,
    state.floodLine.stress.disabledIntersectionSet.has(target.intersectionId) ? "Disabled" : "Not disabled",
    "Selected",
  ];
}

describe("Property 12: Map, list, and gauge selection use one local contract", () => {
  // Feature: floodline-stress-testing, Property 12: Map, list, and gauge selection use one local contract
  it("every gauge selection source delivers one id and yields identical state, detail, names, aria-pressed, and local actions", () => {
    fc.assert(
      fc.property(
        worldSpecArbitrary,
        fc.array(fc.record({ pick: fc.nat(), otherPick: fc.nat() }), { minLength: 1, maxLength: 2 }),
        fc.shuffledSubarray([...GAUGE_SOURCES], { minLength: GAUGE_SOURCES.length }),
        (spec, picks, sources) => {
          const world = buildWorld(spec);
          const h = mount(world);
          try {
            // Retained, deterministic rank order with one selection button per gauge (Requirement 10.1).
            const ids = Array.from(h.container.querySelectorAll<HTMLElement>("button.gauge-row__select")).map((b) => Number(b.textContent));
            expect(ids).toEqual(world.rows.map((row) => row.hwm_id));
            const namesBefore = accessibleNames(h);
            expect(namesBefore).toEqual(world.rows.map((row) => `Select gauge ${row.hwm_id}`));
            for (const button of h.container.querySelectorAll<HTMLButtonElement>("button.gauge-row__select")) {
              expect(button.tagName).toBe("BUTTON");
              expect(button.type).toBe("button");
              expect(button.disabled).toBe(false);
              expect(button.tabIndex).toBeGreaterThanOrEqual(0);
              expect(button.getAttribute("aria-pressed")).toBe("false");
              const hint = h.container.querySelector(`#${button.getAttribute("aria-describedby")}`);
              expect(hint?.textContent).toMatch(/^Rank \d+\./u);
            }

            // The map selects gauges only where a descriptor exists; keyboard and list reach every gauge.
            const options = buildGaugeOptions((world.base.graph as NonNullable<AppState["graph"]>).indexes);
            expect(options.map((option) => option.id).sort((a, b) => a - b)).toEqual(
              world.rows.map((row) => row.hwm_id).sort((a, b) => a - b),
            );

            for (const { pick, otherPick } of picks) {
              const targetIndex = pick % world.rows.length;
              const target = world.rows[targetIndex] as GaugeRankingRow;
              const renderable = world.renderable(target.intersectionId);
              expect(world.viewportIndex.gaugeHwmIds.includes(target.hwm_id)).toBe(renderable);
              const other =
                world.rows.length > 1
                  ? (world.rows[(targetIndex + 1 + (otherPick % (world.rows.length - 1))) % world.rows.length] as GaugeRankingRow)
                  : null;

              let baseline: ReturnType<typeof gaugeSnapshot> | null = null;
              for (const source of sources) {
                if (source === "map-click" && !renderable) continue;
                clearSelection(h);
                expect(accessibleNames(h)).toEqual(namesBefore);
                // Start from a different selection so the move of the selected state is part of the contract.
                if (other !== null) {
                  act(() => h.probe.selectGauge(other.hwm_id, "ranking"));
                  h.probe.dispatched.length = 0;
                  h.probe.pans.length = 0;
                }

                runGaugeSource(h, world, source, target);

                const snapshot = gaugeSnapshot(h);
                // Same typed identifier at the callback, tagged with the source that made the selection.
                expect(snapshot.deliveredIds).toEqual([target.hwm_id]);
                const logged = h.probe.dispatched.find((action) => action.type === "FLOODLINE_SELECT_GAUGE");
                expect(logged).toMatchObject({ gaugeId: target.hwm_id, source: EXPECTED_GAUGE_SOURCE_TAG[source] });
                expectLocalOnly(h, world.base, "FLOODLINE_SELECT_GAUGE");

                // Selected state: exactly this gauge, by aria-pressed, a non-color mark, and words.
                expect(snapshot.selectedGaugeId).toBe(target.hwm_id);
                expect(snapshot.pressed).toEqual([String(target.hwm_id)]);
                expect(snapshot.unpressedCount).toBe(world.rows.length - 1);
                expect(snapshot.rowSelected).toEqual([String(target.hwm_id)]);
                expect(snapshot.rowMarked).toEqual([String(target.hwm_id)]);
                expect(snapshot.rowClass).toEqual([String(target.hwm_id)]);
                expect(snapshot.hints.filter((hint) => hint?.includes("Selected."))).toHaveLength(1);
                // The accessible name never changes with selection; aria-pressed carries it.
                expect(snapshot.names).toEqual(namesBefore);

                // Typed detail surface: one reducer-built model, shown identically by the panel path and the map popup path.
                const detail = h.probe.state.floodLine.selectedGaugeDetail;
                expect(detail).toMatchObject({
                  gaugeId: target.hwm_id,
                  linkedIntersectionId: target.intersectionId,
                  rank: target.rank,
                  simulatedImpact: target.floodedRoadLengthM,
                  selected: true,
                  coordinatesAvailable: renderable,
                });
                const view = gaugeDetailView(detail as NonNullable<typeof detail>);
                const expectedSurface = [view.rows.map((row) => row.text)];
                expect(snapshot.surface).toEqual(expectedSurface);
                const expected = expectedGaugeFacts(world, target);
                const shown = snapshot.surface[0] as string[];
                expected.forEach((text, position) => {
                  if (text === "Simulated impact:") expect(shown[position]?.startsWith(text)).toBe(true);
                  else expect(shown[position]).toBe(text);
                });
                const popup = detailViewFor({ kind: "gauge", id: target.hwm_id, selected: true }, h.probe.state);
                expect(popup?.rows.map((row) => row.text)).toEqual(view.rows.map((row) => row.text));
                const popupNode = renderDetailView(popup as NonNullable<typeof popup>);
                expect(Array.from(popupNode.children).map((child) => child.textContent)).toEqual(view.rows.map((row) => row.text));
                expect(snapshot.otherSurfaces).toEqual([[], []]);

                // Map pan only where the coordinate is renderable.
                expect(snapshot.pans).toEqual(
                  renderable
                    ? [
                        {
                          lat: (world.base.graph as NonNullable<AppState["graph"]>).indexes.intersectionById.get(target.intersectionId)?.lat,
                          lon: (world.base.graph as NonNullable<AppState["graph"]>).indexes.intersectionById.get(target.intersectionId)?.lon,
                        },
                      ]
                    : [],
                );

                // Every source yields the same observable outcome.
                if (baseline === null) baseline = snapshot;
                else expect(snapshot).toEqual(baseline);
              }
            }
          } finally {
            h.unmount();
          }
        },
      ),
      floodlinePropertyConfig(12),
    );
  });
});

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

const CANDIDATE_SOURCES = ["map-marker", "map-keyboard-next", "map-keyboard-previous", "quick-list", "full-list"] as const;

function candidateSnapshot(h: Harness) {
  const state = h.probe.state;
  const list = visibleChokepoints(state);
  const quick = chokepointQuickList(state);
  return {
    selectedCandidateId: state.floodLine.selectedCandidateId,
    selectedGaugeId: state.floodLine.selectedGaugeId,
    deliveredIds: h.probe.dispatched.flatMap((action) => (action.type === "FLOODLINE_SELECT_CANDIDATE" ? [action.intersectionId] : [])),
    view: selectedChokepointView(state),
    listSelectedId: list.selectedCandidateId,
    fullListSelected: list.all.filter((item) => item.selected).map((item) => item.intersectionId),
    quickListSelected: quick.items.filter((item) => item.selected).map((item) => item.intersectionId),
    surface: surfaceTexts(h.container, "chokepoint"),
    otherSurfaces: [surfaceTexts(h.container, "gauge"), surfaceTexts(h.container, "intersection")],
    pans: h.probe.pans,
  };
}

describe("Property 12: candidate selection from map, keyboard, quick list, and full list", () => {
  let container: HTMLElement;

  beforeEach(() => {
    // jsdom has no 2D canvas; Leaflet's Canvas renderer only needs a context that accepts drawing calls.
    const noopContext = new Proxy({}, { get: () => () => undefined, set: () => true });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(noopContext as unknown as CanvasRenderingContext2D);
    container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 800 });
    Object.defineProperty(container, "clientHeight", { value: 600 });
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
  });

  // Feature: floodline-stress-testing, Property 12: Map, list, and gauge selection use one local contract
  it("every candidate selection source delivers one id and yields identical state, detail, selected flags, and local actions", () => {
    fc.assert(
      fc.property(
        worldSpecArbitrary.filter((spec) => spec.candidateNodes.length > 0),
        fc.array(fc.nat(), { minLength: 1, maxLength: 2 }),
        fc.shuffledSubarray([...CANDIDATE_SOURCES], { minLength: CANDIDATE_SOURCES.length }),
        (spec, picks, sources) => {
          const world = buildWorld(spec);
          const h = mount(world);
          const graph = world.base.graph as NonNullable<AppState["graph"]>;
          const callbacks: MapControllerCallbacks = {
            onSelectChokepoint: (id) => h.probe.selectChokepoint(id),
            resolveDetail: (target) => detailViewFor(target, h.probe.state),
          };
          const controller = new LeafletController({
            container,
            viewportIndex: world.viewportIndex,
            indexes: graph.indexes,
            getCallbacks: () => callbacks,
            performanceRecorder: null,
          });
          try {
            const all = visibleChokepoints(world.base).all;
            expect(all.map((item) => item.intersectionId)).toEqual(world.candidateIds);
            controller.update({ chokepoints: all });
            controller.flush();
            const markerIds = (): string[] =>
              Array.from(container.querySelectorAll<HTMLElement>('[data-testid="chokepoint-marker"]')).map(
                (marker) => marker.dataset["intersectionId"] ?? "",
              );
            // The map draws only candidates with a renderable coordinate; the lists keep all of them.
            expect(markerIds().sort()).toEqual(
              world.candidateIds.filter((id) => world.renderable(id)).map(String).sort(),
            );

            for (const pick of picks) {
              const index = pick % all.length;
              const targetId = world.candidateIds[index] as number;
              const renderable = world.renderable(targetId);
              let baseline: ReturnType<typeof candidateSnapshot> | null = null;

              for (const source of sources) {
                if (source === "map-marker" && !renderable) continue;
                if (source === "quick-list" && index >= chokepointQuickList(world.base).items.length) continue;
                clearSelection(h);

                switch (source) {
                  case "map-marker": {
                    const marker = Array.from(container.querySelectorAll<HTMLElement>('[data-testid="chokepoint-marker"]')).find(
                      (element) => element.dataset["intersectionId"] === String(targetId),
                    );
                    expect(marker).toBeDefined();
                    act(() => {
                      (marker as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
                    });
                    break;
                  }
                  case "map-keyboard-next": {
                    const previous = index === 0 ? null : (all[index - 1] as { intersectionId: number }).intersectionId;
                    const id = stepChokepointSelection(all, previous, "next");
                    expect(id).toBe(targetId);
                    act(() => h.probe.selectChokepoint(id as number));
                    break;
                  }
                  case "map-keyboard-previous": {
                    const next = (all[(index + 1) % all.length] as { intersectionId: number }).intersectionId;
                    const id = stepChokepointSelection(all, next, "previous");
                    expect(id).toBe(targetId);
                    act(() => h.probe.selectChokepoint(id as number));
                    break;
                  }
                  case "quick-list": {
                    const item = chokepointQuickList(world.base).items[index];
                    expect(item?.intersectionId).toBe(targetId);
                    act(() => h.probe.selectChokepoint((item as { intersectionId: number }).intersectionId));
                    break;
                  }
                  case "full-list": {
                    const item = all[index];
                    expect(item?.intersectionId).toBe(targetId);
                    act(() => h.probe.selectChokepoint((item as { intersectionId: number }).intersectionId));
                    break;
                  }
                }

                const snapshot = candidateSnapshot(h);
                expect(snapshot.deliveredIds).toEqual([targetId]);
                expectLocalOnly(h, world.base, "FLOODLINE_SELECT_CANDIDATE");

                // Selected state is the same in the reducer and in both list models.
                expect(snapshot.selectedCandidateId).toBe(targetId);
                expect(snapshot.selectedGaugeId).toBeNull();
                expect(snapshot.listSelectedId).toBe(targetId);
                expect(snapshot.fullListSelected).toEqual([targetId]);
                expect(snapshot.quickListSelected).toEqual(index < chokepointQuickList(h.probe.state).items.length ? [targetId] : []);

                // The map shows the same selection where the candidate has a descriptor.
                act(() => {
                  controller.update({ selectedChokepointId: h.probe.state.floodLine.selectedCandidateId });
                  controller.flush();
                });
                const selectedMarkers = Array.from(container.querySelectorAll<HTMLElement>('[data-testid="chokepoint-marker"]'))
                  .filter((marker) => marker.dataset["selected"] === "true")
                  .map((marker) => marker.dataset["intersectionId"]);
                expect(selectedMarkers).toEqual(renderable ? [String(targetId)] : []);

                // Typed detail surface, including `coordinates unavailable` for an omitted descriptor.
                const view = snapshot.view as NonNullable<typeof snapshot.view>;
                expect(view.intersectionId).toBe(targetId);
                expect(view.rank).toBe(index + 1);
                expect(view.coordinatesAvailable).toBe(renderable);
                const node = graph.indexes.intersectionById.get(targetId) as { lat: number; lon: number };
                const detail = detailViewFor({ kind: "chokepoint", id: targetId }, h.probe.state);
                const rows = (detail as NonNullable<typeof detail>).rows.map((row) => row.text);
                expect(snapshot.surface).toEqual([rows]);
                expect(rows[0]).toBe(`Chokepoint candidate ${index + 1}`);
                expect(rows[1]).toBe(`Intersection ${targetId}`);
                expect(rows[2]).toBe(renderable ? formatCoordinates(node.lat, node.lon) : "coordinates unavailable");
                expect(rows[4]).toBe(world.base.floodLine.stress.disabledIntersectionSet.has(targetId) ? "Disabled" : "Not disabled");
                expect(rows.some((row) => row.startsWith("Detaches "))).toBe(true);
                // The intersection popup of the same entity carries the same candidate facts.
                const asIntersection = detailViewFor({ kind: "intersection", id: targetId }, h.probe.state);
                const candidateRows = (asIntersection as NonNullable<typeof asIntersection>).rows
                  .filter((row) => ["detached", "route-impact", "route-delta", "detour-policy"].includes(row.id))
                  .map((row) => row.text);
                expect(candidateRows).toEqual(rows.slice(5));
                expect(snapshot.otherSurfaces).toEqual([[], []]);

                // The popup the map opens shows the same rows as the non-map surface.
                if (source === "map-marker") {
                  const popup = container.querySelector(".chokepoint-popup");
                  expect(popup).not.toBeNull();
                  expect(Array.from((popup as Element).children).map((child) => child.textContent)).toEqual(rows);
                }

                expect(snapshot.pans).toEqual(renderable ? [{ lat: node.lat, lon: node.lon }] : []);

                if (baseline === null) baseline = snapshot;
                else expect(snapshot).toEqual(baseline);
              }
            }
          } finally {
            controller.destroy();
            h.unmount();
          }
        },
      ),
      floodlinePropertyConfig("12: candidates"),
    );
  });
});

// ---------------------------------------------------------------------------
// Fixed checks that the generated cases rely on
// ---------------------------------------------------------------------------

describe("Property 12: contract anchors", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("App.tsx passes the same callbacks and dispatches the same actions the host mirrors", () => {
    const app = readFileSync(resolve(process.cwd(), "src/app/App.tsx"), "utf8");
    expect(app).toContain('dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: hwmId, source })');
    // The Command Center has no gauge table; gauge selection reaches the reducer from the map only.
    expect(app).not.toContain("GaugeRankingPanel");
    expect(app).toContain("onSelectGauge={selectGaugeFromMap}");
    expect(app).toContain('dispatch({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId })');
    expect(app).toContain("onSelectChokepoint={selectChokepoint}");
    const mapView = readFileSync(resolve(process.cwd(), "src/map/MapView.tsx"), "utf8");
    expect(mapView).toContain('props.onSelectGauge?.(hwmId, "map")');
    expect(mapView).toContain("onSelectChokepoint: props.onSelectChokepoint");
  });

  it("gauge buttons keep the global visible focus ring and no rule removes it", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles/emergency.css"), "utf8");
    const focusRule = /button:focus-visible[^{]*\{[^}]*outline:\s*var\(--focus-ring-width\) solid var\(--color-focus\)/u;
    expect(css).toMatch(focusRule);
    const rules = css.match(/[^{}]+\{[^}]*\}/gu) ?? [];
    const removing = rules.filter(
      (rule) => /gauge-row__select/u.test(rule.split("{")[0] ?? "") && /outline\s*:\s*(none|0)\b/u.test(rule),
    );
    expect(removing).toEqual([]);
    // Selection is also shown without color: a text mark beside the rank and a thicker marker on the row edge.
    expect(css).toContain(".gauge-row--selected th:first-child");
    expect(css).toContain(".gauge-row__selected-mark");
  });

  it("a gauge selected elsewhere scrolls only the ranking region, never the page", () => {
    const rows: GaugeRankingRow[] = Array.from({ length: 12 }, (_, position) => ({
      rank: position + 1,
      hwm_id: position + 1,
      intersectionId: 100 + position,
      affected_count: 1,
      floodedRoadLengthM: 1000 - position,
      floodedRoadCount: 1,
      linkedIntersectionHwmCount: 1,
      impactKey: [1000 - position, 1, 1, -(position + 1)] as const,
    }));
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    const stored = new WeakMap<object, number>();
    Object.defineProperty(HTMLElement.prototype, "scrollTop", {
      configurable: true,
      get(this: HTMLElement) {
        return stored.get(this) ?? 0;
      },
      set(this: HTMLElement, value: number) {
        stored.set(this, value);
      },
    });
    const box = (top: number, bottom: number): DOMRect =>
      ({ top, bottom, left: 0, right: 10, width: 10, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    // Region 0..100 with a 20px header; row 9 sits below the region, row 2 sits under the header.
    const rects: Record<string, DOMRect> = { "gauge-region": box(0, 100), thead: box(0, 20), "9": box(150, 180), "2": box(5, 25) };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("gauge-region")) return rects["gauge-region"] as DOMRect;
      if (this.tagName === "THEAD") return rects["thead"] as DOMRect;
      return rects[this.dataset["hwmId"] ?? ""] ?? box(0, 0);
    });
    try {
      const { container, rerender } = render(createElement(GaugeRankingPanel, { rows, selectedHwmId: null }));
      const region = container.querySelector<HTMLElement>(".gauge-region") as HTMLElement;
      region.scrollTop = 50;
      rerender(createElement(GaugeRankingPanel, { rows, selectedHwmId: 9 }));
      expect(region.scrollTop).toBe(50 + (180 - 100));
      rerender(createElement(GaugeRankingPanel, { rows, selectedHwmId: 2 }));
      expect(region.scrollTop).toBe(130 - (0 + 20 - 5));
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(scrollTo).not.toHaveBeenCalled();
    } finally {
      delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop;
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });
});
