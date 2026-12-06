/**
 * FloodLine test fixtures: the seam-level pieces every FloodLine test builds on.
 *
 * - `createFloodLineFixtureSession` returns a real `ValidatedGraphSession`
 *   (built by the production `createValidatedGraphSession`, not a stand-in
 *   object) over a six-intersection graph with known routes. FloodLine
 *   fixtures therefore enter through the same typed boundary as the loaded
 *   production graph: there is no database handle and no second graph source.
 * - `createGraphReadyState` runs the production reducer through `GRAPH_READY`,
 *   so the state under test is whatever the app would hold for a fresh session.
 * - `FLOODLINE_EMPTY_STRESS` describes the revision-zero stress overlay a fresh
 *   session must start with, and `readStressOverlay` reads the reducer's own
 *   value from `AppState.floodLine.stress` (`source === "reducer"`).
 *
 * Deterministic fixture kinds and `createFloodLineHarness` are added by task 1.3 in this file.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import { appReducer } from "../app/appReducer";
import { createInitialAppState } from "../app/appState";
import type { AppAction, AppState } from "../app/appState";
import { GRAPH_ASSET_SCHEMA_VERSION } from "../data/graphContract";
import type { GraphManifest } from "../data/graphAssetTypes";
import { buildGraphIndexes } from "../data/graphIndexes";
import type { GraphSnapshot, IntersectionId } from "../data/graphTypes";
import { createValidatedGraphSession } from "../data/validatedGraphSession";
import type { ValidatedGraphSession } from "../data/validatedGraphSession";
import {
  buildGraphSnapshot,
  contractForSnapshot,
  makeFloodLink,
  makeGauge,
  makeIntersection,
  makeRoad,
} from "./graphGenerators";

// ---------------------------------------------------------------------------
// Fixed graph
// ---------------------------------------------------------------------------

/**
 * Fixed identifiers of the seam graph.
 *
 * ```text
 *   A --100-- B --100-- C(flooded, gauge 1) --100-- D
 *   |                                               |
 *   +-------------200-- E --------200---------------+      F (isolated)
 * ```
 *
 * Every road exists in both directions. With no flooding the shortest A->D
 * route is A,B,C,D (300 m); the only route that avoids C is A,E,D (400 m).
 */
export const FLOODLINE_FIXTURE_IDS = Object.freeze({
  a: 1001,
  b: 1002,
  c: 1003,
  d: 1004,
  e: 1005,
  isolated: 1006,
  gaugeHwmId: 1,
});

/** Origin and destination used by seam tests. */
export const FLOODLINE_FIXTURE_ENDPOINTS = Object.freeze({
  originId: FLOODLINE_FIXTURE_IDS.a,
  destinationId: FLOODLINE_FIXTURE_IDS.d,
});

export function createFloodLineFixtureSnapshot(): GraphSnapshot {
  const { a, b, c, d, e, isolated, gaugeHwmId } = FLOODLINE_FIXTURE_IDS;
  const at = (index: number) => ({ lat: 35.5 + index * 0.01, lon: -82.5 + index * 0.01 });
  return buildGraphSnapshot({
    intersections: [
      makeIntersection(a, { ...at(0) }),
      makeIntersection(b, { ...at(1) }),
      makeIntersection(c, { ...at(2), is_flooded: true, hwm_count: 2 }),
      makeIntersection(d, { ...at(3) }),
      makeIntersection(e, { ...at(4) }),
      makeIntersection(isolated, { ...at(5), component_id: 1, is_lcc: false }),
    ],
    gauges: [makeGauge(gaugeHwmId)],
    roads: [
      makeRoad(0, a, b, 100),
      makeRoad(1, b, a, 100),
      makeRoad(2, b, c, 100),
      makeRoad(3, c, b, 100),
      makeRoad(4, c, d, 100),
      makeRoad(5, d, c, 100),
      makeRoad(6, a, e, 200),
      makeRoad(7, e, d, 200),
      makeRoad(8, d, e, 200),
      makeRoad(9, e, a, 200),
    ],
    floods: [makeFloodLink(gaugeHwmId, c)],
  });
}

function fixtureManifest(snapshot: GraphSnapshot): GraphManifest {
  const counts = {
    intersections: snapshot.inventory.intersections,
    gauges: snapshot.inventory.gauges,
    roads: snapshot.inventory.roads,
    floods: snapshot.inventory.floods,
  };
  return {
    sourceSha256: "0".repeat(64),
    relateVersion: "1.5.0",
    packageVersion: "1.5.0",
    schemaVersion: GRAPH_ASSET_SCHEMA_VERSION,
    counts,
    coordinateBounds: snapshot.inventory.coordinateBounds,
    recordCounts: counts,
    componentCount: snapshot.inventory.componentCount,
  };
}

export interface FloodLineFixtureSessionOptions {
  /** Graph to wrap; defaults to `createFloodLineFixtureSnapshot()`. */
  readonly snapshot?: GraphSnapshot;
  /** Called once, on the first `dispose()`. */
  readonly onRelease?: () => void;
}

/** A validated session built by the production factory over a fixture snapshot. */
export function createFloodLineFixtureSession(options: FloodLineFixtureSessionOptions = {}): ValidatedGraphSession {
  const snapshot = options.snapshot ?? createFloodLineFixtureSnapshot();
  const indexes = buildGraphIndexes(snapshot);
  return createValidatedGraphSession(
    {
      snapshot,
      indexes,
      manifest: fixtureManifest(snapshot),
      validation: {
        ok: true,
        expected: contractForSnapshot(snapshot),
        actual: snapshot.inventory,
        mismatches: [],
      },
    },
    options.onRelease ?? (() => undefined),
  );
}

// ---------------------------------------------------------------------------
// Reducer state
// ---------------------------------------------------------------------------

/** Applies `actions` in order with the production reducer. */
export function reduceActions(state: AppState, actions: readonly AppAction[]): AppState {
  return actions.reduce(appReducer, state);
}

/** The state a fresh page holds after the loader produced `session` (`GRAPH_READY` only). */
export function createGraphReadyState(session: ValidatedGraphSession = createFloodLineFixtureSession()): AppState {
  return appReducer(createInitialAppState(), { type: "GRAPH_READY", session });
}

// ---------------------------------------------------------------------------
// Stress overlay expectation
// ---------------------------------------------------------------------------

/** What a fresh graph-ready session must hold as its stress overlay (design: revision 0, no disabled IDs). */
export const FLOODLINE_EMPTY_STRESS = Object.freeze({
  revision: 0,
  disabledIntersectionIds: Object.freeze([]) as readonly IntersectionId[],
});

export interface ReadStressOverlay {
  readonly revision: number;
  readonly disabledIntersectionIds: readonly IntersectionId[];
  /** Always `reducer`: the value is `AppState.floodLine.stress`, never a documented fallback. */
  readonly source: "reducer";
}

/** Reads the stress overlay from reducer state (`AppState.floodLine.stress`). */
export function readStressOverlay(state: AppState): ReadStressOverlay {
  const { stress } = state.floodLine;
  return { revision: stress.revision, disabledIntersectionIds: stress.disabledIntersectionIds, source: "reducer" };
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

/** `YieldFn` that resolves at once, so coordinator tests do not wait for `setTimeout`. */
export const immediateYield = (): Promise<void> => Promise.resolve();
