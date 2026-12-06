// @vitest-environment jsdom
/**
 * Property 14: Keyed map layers cannot survive clear or destruction
 * (floodline-stress-testing, task 6.7).
 *
 * A real `LeafletController` (jsdom, stub canvas, sized container, manual animation frames) is driven
 * together with the production reducer. Each generated sequence mixes disable, restore, restore-all,
 * reset-demo, scenario changes, accepted analyses, stale-result rejection, superseded requests,
 * marker clicks (popups), frame flushes, destruction, and late updates. After every step the layer-set
 * sizes and the visible marker DOM are compared with a small model of what the controller was last
 * fed:
 *
 * - a clear (empty disabled list, empty candidate list) empties its sets and DOM markers at once,
 *   without waiting for a frame;
 * - any change of the disabled list or the candidate list closes the popup;
 * - a flushed render makes the sets equal the fed lists;
 * - after `destroy()` every set, marker, popup, pane, and pending frame is gone, the Leaflet map was
 *   removed exactly once, and later updates, flushes, and frames change nothing and schedule nothing.
 *
 * **Validates: Requirements 5.7, 11.3, 11.4, 11.5, 11.8, 17.9**
 */
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { sameFreshnessKey } from "../../src/analysis/freshnessKey";
import type { StateFreshnessKey } from "../../src/analysis/freshnessKey";
import type { FloodLineAnalysisResult } from "../../src/analysis/floodLineResult";
import { currentAnalysisKey, appReducer } from "../../src/app/appReducer";
import type { AppAction, AppState } from "../../src/app/appState";
import { visibleChokepoints } from "../../src/app/selectors";
import type { IntersectionId } from "../../src/data/graphTypes";
import { LeafletController } from "../../src/map/leafletController";
import type { MapControllerCallbacks } from "../../src/map/leafletController";
import type { ChokepointDescriptorInput } from "../../src/map/mapLayers";
import { buildViewportIndex } from "../../src/map/viewportIndex";
import { createGraphReadyState } from "../../src/testFixtures/floodlineFixtures";
import { createDeterministicFixture, FLOODLINE_HARNESS_IDS } from "../../src/testFixtures/floodlineHarness";
import { floodlinePropertyComment, floodlinePropertyConfig } from "./propertyTestHelpers";

// ---------------------------------------------------------------------------
// Fixture graph and manual animation frames
// ---------------------------------------------------------------------------

const fixture = createDeterministicFixture("graph-ready");
const session = fixture.graphSession;
const baseAnalysis = fixture.analysis;
if (session === null || baseAnalysis === null) throw new Error("graph-ready fixture must carry a session and analysis");
const viewportIndex = buildViewportIndex(session.snapshot.roads, session.indexes);

const { origin, via, flooded, destination, detour, isolated } = FLOODLINE_HARNESS_IDS;
const GRAPH_IDS: readonly IntersectionId[] = [origin, via, flooded, destination, detour, isolated];
/** An id the graph does not contain: only the late-update operation feeds it. */
const UNKNOWN_ID = 777_000_001;

/**
 * The controller calls the global `requestAnimationFrame` at call time, so a manual queue lets the
 * test decide when a frame runs and see whether any frame is still scheduled. Leaflet keeps its own
 * reference to the original function.
 */
const frames = new Map<number, FrameRequestCallback>();
let nextFrameId = 1;

function drainFrames(): void {
  for (let guard = 0; frames.size > 0 && guard < 10; guard += 1) {
    const batch = [...frames.values()];
    frames.clear();
    for (const callback of batch) callback(0);
  }
}

beforeAll(() => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback): number => {
    const id = nextFrameId;
    nextFrameId += 1;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number): void => {
    frames.delete(id);
  });
  // jsdom has no 2D canvas. Leaflet's Canvas renderer only needs a context that accepts drawing calls.
  const noopContext = new Proxy({}, { get: () => () => undefined, set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(noopContext as unknown as CanvasRenderingContext2D);
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  session.dispose();
});

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

type Operation =
  | { readonly kind: "disable"; readonly id: IntersectionId }
  | { readonly kind: "restore"; readonly id: IntersectionId }
  | { readonly kind: "restoreAll" }
  | { readonly kind: "resetDemo" }
  | { readonly kind: "severity"; readonly severity: number }
  | { readonly kind: "origin"; readonly id: IntersectionId }
  | { readonly kind: "analyze" }
  | { readonly kind: "stale"; readonly id: IntersectionId }
  | { readonly kind: "superseded"; readonly first: IntersectionId; readonly second: IntersectionId; readonly acceptLatest: boolean }
  | { readonly kind: "flush" }
  | { readonly kind: "frame" }
  | { readonly kind: "click" }
  | { readonly kind: "destroy" }
  | { readonly kind: "late"; readonly disabled: readonly IntersectionId[]; readonly candidates: readonly IntersectionId[] };

const idArbitrary = fc.constantFrom(...GRAPH_IDS);
const lateIdsArbitrary = fc.subarray<IntersectionId>([...GRAPH_IDS, UNKNOWN_ID]);

const operationArbitrary: fc.Arbitrary<Operation> = fc.oneof(
  { weight: 4, arbitrary: idArbitrary.map((id): Operation => ({ kind: "disable", id })) },
  { weight: 2, arbitrary: idArbitrary.map((id): Operation => ({ kind: "restore", id })) },
  { weight: 2, arbitrary: fc.constant<Operation>({ kind: "restoreAll" }) },
  { weight: 2, arbitrary: fc.constant<Operation>({ kind: "resetDemo" }) },
  { weight: 2, arbitrary: fc.integer({ min: 0, max: 100 }).map((severity): Operation => ({ kind: "severity", severity })) },
  { weight: 1, arbitrary: idArbitrary.map((id): Operation => ({ kind: "origin", id })) },
  { weight: 4, arbitrary: fc.constant<Operation>({ kind: "analyze" }) },
  { weight: 2, arbitrary: idArbitrary.map((id): Operation => ({ kind: "stale", id })) },
  {
    weight: 2,
    arbitrary: fc
      .tuple(idArbitrary, idArbitrary, fc.boolean())
      .map(([first, second, acceptLatest]): Operation => ({ kind: "superseded", first, second, acceptLatest })),
  },
  { weight: 3, arbitrary: fc.constant<Operation>({ kind: "flush" }) },
  { weight: 2, arbitrary: fc.constant<Operation>({ kind: "frame" }) },
  { weight: 3, arbitrary: fc.constant<Operation>({ kind: "click" }) },
  { weight: 1, arbitrary: fc.constant<Operation>({ kind: "destroy" }) },
  {
    weight: 2,
    arbitrary: fc
      .tuple(lateIdsArbitrary, lateIdsArbitrary)
      .map(([disabled, candidates]): Operation => ({ kind: "late", disabled, candidates })),
  },
);

const sequenceArbitrary = fc.record({
  operations: fc.array(operationArbitrary, { minLength: 1, maxLength: 20 }),
  /** Always finish with destruction followed by late updates, so every case covers the destroy path. */
  endWithDestroy: fc.boolean(),
  endingDisabled: fc.subarray([...GRAPH_IDS], { minLength: 1 }),
});

// ---------------------------------------------------------------------------
// Model and driver
// ---------------------------------------------------------------------------

interface FedInputs {
  readonly disabled: readonly IntersectionId[];
  readonly candidates: readonly ChokepointDescriptorInput[];
}

function candidateInput(intersectionId: IntersectionId, index: number): ChokepointDescriptorInput {
  return { intersectionId, rank: index + 1, detachedCount: 2, detachedPercentage: 50, impactLabel: null, distanceDeltaM: null };
}

function sameOrderedIds(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function candidateSignature(list: readonly ChokepointDescriptorInput[]): string {
  return list
    .map((c) => `${c.intersectionId}:${c.rank}:${c.detachedCount}:${c.detachedPercentage ?? ""}:${c.impactLabel ?? ""}:${c.distanceDeltaM ?? ""}`)
    .join("|");
}

/** The fixture analysis re-stamped with `key`, as the coordinator does for one request. */
function stampedResult(key: StateFreshnessKey): FloodLineAnalysisResult {
  const analysis = baseAnalysis as FloodLineAnalysisResult;
  return {
    ...analysis,
    key,
    ranking: { ...analysis.ranking, scenarioRevision: key.scenarioRevision, stressRevision: key.stressRevision },
    chokepoints: { ...analysis.chokepoints, key },
    impacts: { ...analysis.impacts, key },
  };
}

const knownIds = new Set<IntersectionId>(GRAPH_IDS);

/** Distinct roads with an endpoint in `ids`, counted from the snapshot records. */
function incidentRoadCount(ids: ReadonlySet<IntersectionId>): number {
  const ordinals = new Set<number>();
  for (const road of session!.snapshot.roads) {
    if (ids.has(road.fromId) || ids.has(road.toId)) ordinals.add(road.ordinal);
  }
  return ordinals.size;
}

/** Counts of the situations the generator reached, so the property cannot pass on empty maps. */
const coverage = { candidateMarkers: 0, disabledMarkers: 0, openPopups: 0, destroyedWithLayers: 0, staleRejected: 0, supersededRejected: 0 };

interface SequenceInput {
  readonly operations: readonly Operation[];
  readonly endWithDestroy: boolean;
  readonly endingDisabled: readonly IntersectionId[];
}

function runSequence(input: SequenceInput): void {
  frames.clear();
  const callbacks: MapControllerCallbacks = {};
  const container = document.createElement("div");
  // jsdom lays nothing out; give the map a real size so the viewport covers the fixture.
  Object.defineProperty(container, "clientWidth", { value: 800 });
  Object.defineProperty(container, "clientHeight", { value: 600 });
  document.body.appendChild(container);
  const controller = new LeafletController({
    container,
    viewportIndex,
    indexes: (session as NonNullable<typeof session>).indexes,
    getCallbacks: () => callbacks,
    performanceRecorder: null,
  });
  const map = controller.getMap();
  const removeSpy = vi.spyOn(map as NonNullable<typeof map>, "remove");

  // What the controller was last fed, and what its sets hold (drawn intersections only).
  let fed: FedInputs = { disabled: [], candidates: [] };
  let rendered = { disabled: new Set<IntersectionId>(), candidates: new Set<IntersectionId>() };
  let popupOpen = false;
  let destroyed = false;
  let state: AppState = createGraphReadyState(session as NonNullable<typeof session>);
  let token = 100;

  const framesBefore = (): number => frames.size;

  const feed = (next: FedInputs): void => {
    const disabledChanged = !sameOrderedIds(fed.disabled, next.disabled);
    const candidatesChanged = candidateSignature(fed.candidates) !== candidateSignature(next.candidates);
    fed = {
      disabled: disabledChanged ? next.disabled : fed.disabled,
      candidates: candidatesChanged ? next.candidates : fed.candidates,
    };
    if (!destroyed) {
      if (disabledChanged && next.disabled.length === 0) rendered = { ...rendered, disabled: new Set() };
      if (candidatesChanged && next.candidates.length === 0) rendered = { ...rendered, candidates: new Set() };
      if (disabledChanged || candidatesChanged) popupOpen = false;
    }
    const pendingBefore = framesBefore();
    controller.update({ disabledIntersectionIds: next.disabled, chokepoints: next.candidates });
    if (destroyed) expect(framesBefore()).toBe(pendingBefore);
  };

  const feedFromState = (): void => {
    feed({
      disabled: state.floodLine.stress.disabledIntersectionIds,
      candidates: visibleChokepoints(state).all,
    });
  };

  const dispatch = (action: AppAction): void => {
    state = appReducer(state, action);
    feedFromState();
  };

  const renderNow = (): void => {
    if (!destroyed) {
      rendered = {
        disabled: new Set(fed.disabled.filter((id) => knownIds.has(id))),
        candidates: new Set(fed.candidates.map((c) => c.intersectionId).filter((id) => knownIds.has(id))),
      };
    }
  };
  const flush = (): void => {
    controller.flush();
    renderNow();
  };
  const frame = (): void => {
    drainFrames();
    renderNow();
  };

  const domCandidateIds = (): number[] =>
    Array.from(container.querySelectorAll<HTMLElement>('[data-testid="chokepoint-marker"]'))
      .map((element) => Number(element.dataset["intersectionId"]))
      .sort((a, b) => a - b);
  const domDisabledCount = (): number => container.querySelectorAll(".flood-map-disabled-icon").length;
  const sorted = (ids: ReadonlySet<number>): number[] => [...ids].sort((a, b) => a - b);

  const verify = (label: string): void => {
    const diagnostics = controller.getDiagnostics();
    const sets = diagnostics.layerSets;
    const at = `after ${label}`;

    // Hard clear invariants, independent of the model: an empty feed leaves no marker, cue, or popup.
    if (fed.disabled.length === 0) {
      expect(sets.disabledIntersections, `${at}: disabled markers with an empty disabled list`).toBe(0);
      expect(sets.disabledRoads, `${at}: excluded-road cues with an empty disabled list`).toBe(0);
      expect(domDisabledCount(), `${at}: disabled marker DOM with an empty disabled list`).toBe(0);
    }
    if (fed.candidates.length === 0) {
      expect(sets.discoveredChokepoints, `${at}: candidate markers with an empty candidate list`).toBe(0);
      expect(domCandidateIds(), `${at}: candidate marker DOM with an empty candidate list`).toEqual([]);
    }
    expect(sets.popups).toBeLessThanOrEqual(1);

    if (destroyed) {
      expect(diagnostics.destroyed, at).toBe(true);
      expect(Object.values(sets).every((size) => size === 0), `${at}: layer sets after destroy ${JSON.stringify(sets)}`).toBe(true);
      expect(controller.getMap(), at).toBeNull();
      expect(frames.size, `${at}: frames still scheduled after destroy`).toBe(0);
      expect(container.querySelectorAll(".leaflet-pane, .leaflet-marker-icon, .leaflet-popup").length, `${at}: Leaflet DOM after destroy`).toBe(0);
      expect(domCandidateIds(), at).toEqual([]);
      expect(domDisabledCount(), at).toBe(0);
      return;
    }

    expect(diagnostics.destroyed, at).toBe(false);
    if (rendered.candidates.size > 0) coverage.candidateMarkers += 1;
    if (rendered.disabled.size > 0) coverage.disabledMarkers += 1;
    if (popupOpen) coverage.openPopups += 1;
    expect(sets.disabledIntersections, `${at}: disabled markers`).toBe(rendered.disabled.size);
    expect(sets.disabledRoads, `${at}: excluded-road cues`).toBe(incidentRoadCount(rendered.disabled));
    expect(sets.discoveredChokepoints, `${at}: candidate markers`).toBe(rendered.candidates.size);
    expect(sets.popups, `${at}: popups`).toBe(popupOpen ? 1 : 0);
    expect(domCandidateIds(), `${at}: candidate marker DOM`).toEqual(sorted(rendered.candidates));
    expect(domDisabledCount(), `${at}: disabled marker DOM`).toBe(rendered.disabled.size);
    expect(container.querySelectorAll(".leaflet-popup").length, `${at}: popup DOM`).toBe(popupOpen ? 1 : 0);
  };

  const keyNow = (): StateFreshnessKey => {
    const key = currentAnalysisKey(state);
    if (key === null) throw new Error("the ready state must have a current freshness key");
    return key;
  };

  const start = (key: StateFreshnessKey): number => {
    token += 1;
    dispatch({ type: "ANALYSIS_STARTED", requestToken: token, key });
    return token;
  };

  /** Starts and completes a request for the current key, as the app does for an uncontended analysis. */
  const analyze = (): void => {
    const key = keyNow();
    const requestToken = start(key);
    dispatch({ type: "ANALYSIS_COMPLETED", token: requestToken, result: stampedResult(key) });
  };

  /** Disables `id`, or restores it when disabled: always an applied change, so the stress revision moves. */
  const toggle = (id: IntersectionId): void => {
    const disabled = state.floodLine.stress.disabledIntersectionIds.includes(id);
    dispatch(
      disabled
        ? { type: "FLOODLINE_RESTORE_INTERSECTION", intersectionId: id }
        : { type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: id },
    );
  };

  const apply = (operation: Operation): void => {
    switch (operation.kind) {
      case "disable":
        dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: operation.id });
        return;
      case "restore":
        dispatch({ type: "FLOODLINE_RESTORE_INTERSECTION", intersectionId: operation.id });
        return;
      case "restoreAll":
        dispatch({ type: "FLOODLINE_RESTORE_ALL" });
        // Restore-all leaves no disabled intersection, so no marker or cue may remain, with no frame run.
        expect(state.floodLine.stress.disabledIntersectionIds).toEqual([]);
        return;
      case "resetDemo":
        dispatch({ type: "FLOODLINE_RESET_DEMO" });
        // An unchanged demo (default preset, no closures) keeps its current-key results; otherwise the
        // reducer clears them. Either way the map must follow `visibleChokepoints`, which `verify` checks.
        expect(state.floodLine.stress.disabledIntersectionIds).toEqual([]);
        return;
      case "severity":
        dispatch({ type: "SET_SEVERITY", severity: operation.severity });
        return;
      case "origin":
        dispatch({ type: "SELECT_ORIGIN", intersectionId: operation.id });
        return;
      case "analyze":
        analyze();
        return;
      case "stale": {
        // A result for the current key is accepted and drawn.
        analyze();
        flush();
        verify("stale: accepted result rendered");
        // A new request starts, then the key moves on: the candidates of the old key must go at once.
        const staleKey = keyNow();
        const staleToken = start(staleKey);
        toggle(operation.id);
        expect(sameFreshnessKey(staleKey, keyNow())).toBe(false);
        expect(fed.candidates, "candidates for the old key reached the map").toEqual([]);
        verify("stale: key changed");
        // The late result for the old key is rejected and cannot bring the markers back.
        const before = state;
        dispatch({ type: "ANALYSIS_COMPLETED", token: staleToken, result: stampedResult(staleKey) });
        expect(state).toBe(before);
        expect(fed.candidates).toEqual([]);
        coverage.staleRejected += 1;
        flush();
        return;
      }
      case "superseded": {
        analyze();
        flush();
        verify("superseded: accepted result rendered");
        toggle(operation.first);
        const firstKey = keyNow();
        const firstToken = start(firstKey);
        toggle(operation.second);
        const secondKey = keyNow();
        const secondToken = start(secondKey);
        expect(sameFreshnessKey(firstKey, secondKey)).toBe(false);
        expect(fed.candidates).toEqual([]);
        verify("superseded: second request started");
        const before = state;
        dispatch({ type: "ANALYSIS_COMPLETED", token: firstToken, result: stampedResult(firstKey) });
        expect(state).toBe(before);
        expect(fed.candidates, "a superseded result reached the map").toEqual([]);
        coverage.supersededRejected += 1;
        verify("superseded: first result rejected");
        if (operation.acceptLatest) {
          dispatch({ type: "ANALYSIS_COMPLETED", token: secondToken, result: stampedResult(secondKey) });
          flush();
        }
        return;
      }
      case "flush":
        flush();
        return;
      case "frame":
        frame();
        return;
      case "click": {
        const marker = container.querySelector<HTMLElement>('[data-testid="chokepoint-marker"]');
        if (marker === null) return;
        marker.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        if (!destroyed) popupOpen = true;
        return;
      }
      case "destroy":
        if (!destroyed && (rendered.candidates.size > 0 || rendered.disabled.size > 0 || popupOpen)) coverage.destroyedWithLayers += 1;
        controller.destroy();
        destroyed = true;
        rendered = { disabled: new Set(), candidates: new Set() };
        popupOpen = false;
        return;
      case "late":
        feed({
          disabled: operation.disabled,
          candidates: operation.candidates.map((id, index) => candidateInput(id, index)),
        });
        return;
    }
  };

  try {
    verify("creation");
    const operations: Operation[] = [...input.operations];
    if (input.endWithDestroy) {
      operations.push(
        { kind: "disable", id: input.endingDisabled[0] as IntersectionId },
        { kind: "analyze" },
        { kind: "flush" },
        { kind: "destroy" },
        { kind: "late", disabled: input.endingDisabled, candidates: [...GRAPH_IDS] },
        { kind: "flush" },
        { kind: "frame" },
        { kind: "click" },
        { kind: "analyze" },
        { kind: "restoreAll" },
      );
    }
    operations.forEach((operation, index) => {
      apply(operation);
      verify(`#${index} ${JSON.stringify(operation)}`);
    });
    // Destroying twice stays safe, and the map is removed exactly once.
    controller.destroy();
    controller.destroy();
    destroyed = true;
    rendered = { disabled: new Set(), candidates: new Set() };
    popupOpen = false;
    verify("final destroy");
    expect(removeSpy).toHaveBeenCalledTimes(1);
  } finally {
    controller.destroy();
    container.remove();
    frames.clear();
  }
}

describe("Property 14: Keyed map layers cannot survive clear or destruction", () => {
  // Feature: floodline-stress-testing, Property 14: Keyed map layers cannot survive clear or destruction
  it("clears, resets, stale or superseded results, and destruction leave no obsolete layer, popup, or frame", () => {
    expect(floodlinePropertyComment(14)).toContain("Property 14");
    fc.assert(
      fc.property(sequenceArbitrary, (input) => {
        runSequence(input);
      }),
      floodlinePropertyConfig(14),
    );
    // The generator must reach drawn markers, open popups, rejected results, and destruction with layers.
    expect(coverage.candidateMarkers).toBeGreaterThan(0);
    expect(coverage.disabledMarkers).toBeGreaterThan(0);
    expect(coverage.openPopups).toBeGreaterThan(0);
    expect(coverage.destroyedWithLayers).toBeGreaterThan(0);
    expect(coverage.staleRejected).toBeGreaterThan(0);
    expect(coverage.supersededRejected).toBeGreaterThan(0);
  }, 300_000);
});
