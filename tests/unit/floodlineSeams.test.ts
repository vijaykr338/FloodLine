/**
 * FloodLine seam test (task 1.1).
 *
 * Proves that FloodLine work enters through the repository's existing seams
 * (ValidatedGraphSession, GraphSnapshot, GraphIndexes, ScenarioOverlay,
 * routing, components, map selection, reducer, coordinator) rather than a
 * second graph or database boundary, and that the no-stress path keeps the
 * existing baseline behavior.
 *
 * Requirements 4.1, 4.2, 18.2.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { createAnalysisCoordinator } from "../../src/analysis/analysisCoordinator";
import type { AnalysisExecutor, AnalysisOutcome, AnalysisRequest } from "../../src/analysis/analysisCoordinator";
import { computeActiveComponents } from "../../src/analysis/connectedComponents";
import { computeLiveKpis } from "../../src/analysis/fragmentationKpis";
import { freshnessKeyOf } from "../../src/analysis/freshnessKey";
import { rankGauges } from "../../src/analysis/gaugeRanking";
import { createRoutingEngine, isNoRouteResult } from "../../src/analysis/routingEngine";
import { appReducer } from "../../src/app/appReducer";
import { createInitialAppState } from "../../src/app/appState";
import type { AppState } from "../../src/app/appState";
import { analysisRequest, controlsEnabled } from "../../src/app/selectors";
import { GraphSessionDisposedError } from "../../src/data/validatedGraphSession";
import { buildIntersectionOptions, buildGaugeOptions, selectNearestIntersection } from "../../src/map/mapSelection";
import { INCIDENT_ROADS_QUERY } from "../../src/data/readOnlyQueries";
import { DEFAULT_PRESET_ID } from "../../src/scenario/demoDefaults";
import {
  FLOODLINE_EMPTY_STRESS,
  FLOODLINE_FIXTURE_ENDPOINTS,
  FLOODLINE_FIXTURE_IDS,
  createFloodLineFixtureSession,
  createGraphReadyState,
  immediateYield,
  readStressOverlay,
  reduceActions,
} from "../../src/testFixtures/floodlineFixtures";

const SRC_ROOT = fileURLToPath(new URL("../../src", import.meta.url));
const REPO_ROOT = path.resolve(SRC_ROOT, "..");

/** Drives one analysis exactly as `App.tsx` does: analyze, dispatch STARTED, await, dispatch COMPLETED. */
async function analyzeState(
  state: AppState,
  executor?: AnalysisExecutor,
): Promise<{ readonly state: AppState; readonly outcome: AnalysisOutcome; readonly request: AnalysisRequest }> {
  const session = state.graph;
  if (session === null) throw new Error("state has no graph session");
  const request = analysisRequest(state);
  if (request === null) throw new Error("state needs no analysis");
  const coordinator = createAnalysisCoordinator({
    snapshot: session.snapshot,
    indexes: session.indexes,
    yieldFn: immediateYield,
    ...(executor === undefined ? {} : { executor }),
  });
  const pending = coordinator.analyze(request);
  const started = appReducer(state, {
    type: "ANALYSIS_STARTED",
    requestToken: coordinator.latestRequestToken,
    key: freshnessKeyOf(request),
  });
  const outcome = await pending;
  if (outcome.status === "fresh") {
    return {
      state: appReducer(started, { type: "ANALYSIS_COMPLETED", token: outcome.requestToken, result: outcome.result }),
      outcome,
      request,
    };
  }
  if (outcome.status === "error") {
    const failed = appReducer(started, {
      type: "ANALYSIS_FAILED",
      token: outcome.requestToken,
      key: outcome.key,
      error: { message: outcome.message },
    });
    return { state: failed, outcome, request };
  }
  return { state: started, outcome, request };
}

function clearConditionsWithEndpoints(state: AppState): AppState {
  return reduceActions(state, [
    { type: "CLEAR_CONDITIONS" },
    { type: "SELECT_ORIGIN", intersectionId: FLOODLINE_FIXTURE_ENDPOINTS.originId },
    { type: "SELECT_DESTINATION", intersectionId: FLOODLINE_FIXTURE_ENDPOINTS.destinationId },
  ]);
}

function listSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
  }
  return files;
}

function importSpecifiers(file: string): string[] {
  const source = fs.readFileSync(file, "utf8");
  const specifiers: string[] = [];
  for (const match of source.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)) {
    specifiers.push((match[1] ?? match[2]) as string);
  }
  return specifiers;
}

describe("ValidatedGraphSession boundary", () => {
  it("gives FloodLine typed data only, with no database handle, and runs only allowlisted read-only queries", async () => {
    const session = createFloodLineFixtureSession();
    const own = Object.getOwnPropertyNames(session);
    const proto = Object.getOwnPropertyNames(Object.getPrototypeOf(session) as object);
    const surface = new Set([...own, ...proto].filter((name) => name !== "constructor"));
    expect([...surface].filter((name) => !name.startsWith("parts") && !name.startsWith("release")).sort()).toEqual(
      ["disposed", "dispose", "indexes", "inventory", "live", "manifest", "mapWarnings", "runReadOnlyQuery", "snapshot", "validation"].sort(),
    );
    for (const forbidden of ["db", "adapter", "handle", "query", "execute", "run"]) {
      expect(surface.has(forbidden)).toBe(false);
    }
    expect(session.validation.ok).toBe(true);
    await expect(session.runReadOnlyQuery("MATCH (n) DETACH DELETE n", {})).rejects.toThrow(RangeError);
    const detached = createFloodLineFixtureSession();
    await expect(detached.runReadOnlyQuery(INCIDENT_ROADS_QUERY, { disabled: [] })).rejects.toThrow(/no database attached/);
    expect(session.inventory).toBe(session.snapshot.inventory);
    expect(session.mapWarnings).toBe(session.indexes.mapWarnings);
  });

  it("releases once and refuses reads after dispose, and the reducer treats it as unusable", () => {
    let releases = 0;
    const session = createFloodLineFixtureSession({ onRelease: () => (releases += 1) });
    const ready = createGraphReadyState(session);
    expect(controlsEnabled(ready)).toBe(true);

    session.dispose();
    session.dispose();
    expect(releases).toBe(1);
    expect(session.disposed).toBe(true);
    expect(() => session.snapshot).toThrow(GraphSessionDisposedError);
    expect(controlsEnabled(ready)).toBe(false);

    const booting = createInitialAppState();
    expect(appReducer(booting, { type: "GRAPH_READY", session })).toBe(booting);
  });

  it("is the only graph entry point: no module outside the loader imports the database layer", () => {
    const forbidden = /(^|\/)(relateDbAdapter|graphLoader|graphAssetSource|contractValidator)(\.ts)?$|@relate\/relate-wasm/;
    const scanned = ["app", "scenario", "analysis", "map", "features", "ui", "testFixtures", "basemap", "geometry", "performance"];
    const offenders: string[] = [];
    for (const directory of scanned) {
      const root = path.join(SRC_ROOT, directory);
      if (!fs.existsSync(root)) continue;
      for (const file of listSourceFiles(root)) {
        for (const specifier of importSpecifiers(file)) {
          if (!forbidden.test(specifier)) continue;
          // `App.tsx` is the one composition root that starts the loader.
          const isLoaderRoot = path.basename(file) === "App.tsx" && /graphLoader$/.test(specifier);
          if (!isLoaderRoot) offenders.push(`${path.relative(REPO_ROOT, file)} -> ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the preflight script and seam on the shared snapshot, indexes, classifier, components, and routing seams", () => {
    const strip = (specifier: string): string => specifier.replace(/\.ts$/, "");
    const script = importSpecifiers(path.join(REPO_ROOT, "scripts", "preflightChokepoints.ts")).map(strip);
    // The CLI builds the snapshot and indexes, then delegates to the UI-independent preflight seam.
    for (const seam of ["../src/data/graphSnapshot", "../src/data/graphIndexes", "../src/analysis/preflightAnalysis"]) {
      expect(script).toContain(seam);
    }
    const seamImports = importSpecifiers(path.join(SRC_ROOT, "analysis", "preflightAnalysis.ts")).map(strip);
    for (const seam of ["../scenario/classifyScenario", "./analysisCoordinator", "./routeImpact", "./chokepointDiscovery"]) {
      expect(seamImports).toContain(seam);
    }
    for (const specifiers of [script, seamImports]) {
      expect(specifiers.some((specifier) => /relateDbAdapter|relate-wasm|graphLoader/.test(specifier))).toBe(false);
    }
  });
});

describe("fresh graph-ready session", () => {
  it("holds the session by reference with its snapshot, indexes, and one ScenarioOverlay", () => {
    const session = createFloodLineFixtureSession();
    const state = createGraphReadyState(session);

    expect(state.phase).toBe("ready");
    expect(state.graph).toBe(session);
    expect(state.graph?.snapshot).toBe(session.snapshot);
    expect(state.graph?.indexes).toBe(session.indexes);
    expect(state.scenarioState?.overlay).toBe(state.scenario);
    // Opens on the default preset through one ordinary transition.
    expect(state.scenario?.input.presetId).toBe(DEFAULT_PRESET_ID);
    expect(state.scenario?.revision).toBe(1);
    expect(state.analysisKey).toBeNull();
    expect(state.pendingAnalysis).toBeNull();
    expect(state.baselineRoute).toBeNull();
    expect(state.ranking).toEqual([]);
    // The fixture graph does not contain the demo endpoints, so none are preselected.
    expect(state.originId).toBeNull();
    expect(state.destinationId).toBeNull();
  });

  it("creates an empty revision-zero stress overlay and leaves the scenario overlay untouched", () => {
    const state = createGraphReadyState();
    const stress = readStressOverlay(state);
    // Read from the reducer (`AppState.floodLine.stress`), not a documented fallback.
    expect(stress.source).toBe("reducer");
    expect(stress.revision).toBe(FLOODLINE_EMPTY_STRESS.revision);
    expect(stress.disabledIntersectionIds).toEqual([]);
    expect(state.floodLine.stress.revision).toBe(0);
    expect(state.floodLine.stress.disabledIntersectionSet.size).toBe(0);
    expect(state.floodLine.stage).toBe("baseline");

    // Scenario overlay keeps its own revision and flood state; stress never rewrites it.
    expect(state.scenario?.nodeState.get(FLOODLINE_FIXTURE_IDS.a)).toBe("active");
    expect(Object.keys(state.scenario ?? {})).not.toContain("disabledIntersectionIds");
  });

  it("gives a second session its own empty stress overlay", () => {
    const first = createGraphReadyState();
    const second = createGraphReadyState();
    expect(readStressOverlay(first)).toEqual(readStressOverlay(second));
    expect(first.graph).not.toBe(second.graph);
  });
});

describe("no-stress analysis path", () => {
  it("passes the reducer's ScenarioOverlay and endpoints to the coordinator and executor seam", async () => {
    const state = clearConditionsWithEndpoints(createGraphReadyState());
    const seen: AnalysisRequest[] = [];
    const delegating: AnalysisExecutor = {
      kind: "synchronous",
      run(request, token) {
        seen.push(request);
        throw new Error(`stop at token ${String(token)}`);
      },
    };
    const { outcome, request } = await analyzeState(state, delegating);

    expect(request.overlay).toBe(state.scenario);
    expect(request.originId).toBe(FLOODLINE_FIXTURE_ENDPOINTS.originId);
    expect(request.destinationId).toBe(FLOODLINE_FIXTURE_ENDPOINTS.destinationId);
    expect(seen).toEqual([request]);
    expect(seen[0]?.overlay).toBe(state.scenario);
    expect(outcome.status).toBe("error");
  });

  it("matches the production KPI, ranking, component, and routing functions on the same overlay", async () => {
    const session = createFloodLineFixtureSession();
    const ready = createGraphReadyState(session);
    // Helene Historic Peak, as the app opens: endpoints chosen through the reducer.
    const state = reduceActions(ready, [
      { type: "SELECT_ORIGIN", intersectionId: FLOODLINE_FIXTURE_ENDPOINTS.originId },
      { type: "SELECT_DESTINATION", intersectionId: FLOODLINE_FIXTURE_ENDPOINTS.destinationId },
    ]);
    const before = JSON.stringify(session.snapshot);
    const { state: done, outcome } = await analyzeState(state);

    expect(outcome.status).toBe("fresh");
    const overlay = state.scenario;
    if (overlay === null) throw new Error("no overlay");
    const components = computeActiveComponents(session.snapshot, overlay);
    const expectedKpis = computeLiveKpis(session.snapshot, overlay, components);
    const query = {
      originId: FLOODLINE_FIXTURE_ENDPOINTS.originId,
      destinationId: FLOODLINE_FIXTURE_ENDPOINTS.destinationId,
      scenario: overlay,
    };
    const pair = createRoutingEngine(session.indexes).computeRoutes(query);
    // The app's request carries the (empty) stress overlay, which only adds the stress revision stamp.
    const stressedPair = createRoutingEngine(session.indexes).computeRoutes({ ...query, stress: state.floodLine.stress });

    expect(expectedKpis.status).toBe("available");
    expect(done.kpis).toEqual(expectedKpis.status === "available" ? expectedKpis.value : null);
    expect(done.ranking).toEqual(rankGauges(session.indexes, overlay));
    expect(done.baselineRoute).toEqual(stressedPair.baseline);
    expect(done.floodSafeRoute).toEqual(stressedPair.floodSafe);
    // Apart from that stamp the routes are exactly the no-stress results.
    expect({ ...done.baselineRoute, stressRevision: undefined }).toEqual({ ...pair.baseline, stressRevision: undefined });
    expect({ ...done.floodSafeRoute, stressRevision: undefined }).toEqual({ ...pair.floodSafe, stressRevision: undefined });
    expect(done.analysisKey).toEqual({
      scenarioRevision: overlay.revision,
      stressRevision: 0,
      originId: FLOODLINE_FIXTURE_ENDPOINTS.originId,
      destinationId: FLOODLINE_FIXTURE_ENDPOINTS.destinationId,
    });
    // Analysis never mutates the graph or replaces the overlay.
    expect(done.scenario).toBe(overlay);
    expect(done.graph).toBe(session);
    expect(JSON.stringify(session.snapshot)).toBe(before);
  });

  it("keeps the existing baseline results on Clear Conditions (pinned fixture values)", async () => {
    const session = createFloodLineFixtureSession();
    const state = clearConditionsWithEndpoints(createGraphReadyState(session));
    expect(state.scenario?.revision).toBe(2);
    expect(state.scenario?.floodedIntersectionIds).toEqual([]);

    const { state: done, outcome } = await analyzeState(state);
    expect(outcome.status).toBe("fresh");

    expect(done.kpis).toMatchObject({
      totalIntersections: 6,
      floodedIntersections: 0,
      activeIntersections: 6,
      // {A,B,C,D,E} and the isolated intersection.
      activeComponentCount: 2,
      largestActiveComponentSize: 5,
      floodedRoadCount: 0,
      floodedRoadLengthM: 0,
    });
    for (const route of [done.baselineRoute, done.floodSafeRoute]) {
      expect(route).not.toBeNull();
      if (route === null || isNoRouteResult(route)) throw new Error("expected a route");
      expect(route.intersectionIds).toEqual([
        FLOODLINE_FIXTURE_IDS.a,
        FLOODLINE_FIXTURE_IDS.b,
        FLOODLINE_FIXTURE_IDS.c,
        FLOODLINE_FIXTURE_IDS.d,
      ]);
      expect(route.totalDistanceM).toBe(300);
      expect(route.scenarioRevision).toBe(2);
    }
    // The diagnosis exists only for a no-route flood-safe outcome.
    expect(done.diagnosis).toBeNull();
    expect(done.ranking).toHaveLength(1);
    expect(done.ranking[0]?.rank).toBe(1);
  });

  it("clears routes at once when an endpoint changes and rejects results for the old key", async () => {
    const state = clearConditionsWithEndpoints(createGraphReadyState());
    const { state: done } = await analyzeState(state);
    expect(done.baselineRoute).not.toBeNull();

    const moved = appReducer(done, { type: "SELECT_DESTINATION", intersectionId: FLOODLINE_FIXTURE_IDS.e });
    expect(moved.baselineRoute).toBeNull();
    expect(moved.floodSafeRoute).toBeNull();
    expect(moved.diagnosis).toBeNull();
    expect(moved.phase).toBe("analysis");
    // KPIs and ranking stay visible (stale) while the new request is outstanding.
    expect(moved.kpis).toBe(done.kpis);
    expect(moved.ranking).toBe(done.ranking);
  });
});

describe("component, map-selection, and reducer seams", () => {
  it("selects endpoints from map clicks and option lists over the same GraphIndexes", () => {
    const session = createFloodLineFixtureSession();
    const node = session.indexes.intersectionById.get(FLOODLINE_FIXTURE_IDS.c);
    if (node === undefined) throw new Error("fixture intersection missing");

    const hit = selectNearestIntersection(session.indexes, node.lat + 0.0001, node.lon - 0.0001);
    expect(hit?.id).toBe(FLOODLINE_FIXTURE_IDS.c);

    expect(buildIntersectionOptions(session.indexes).map((option) => option.id)).toEqual([
      1001, 1002, 1003, 1004, 1005, 1006,
    ]);
    expect(buildGaugeOptions(session.indexes).map((option) => option.id)).toEqual([FLOODLINE_FIXTURE_IDS.gaugeHwmId]);

    const selected = appReducer(createGraphReadyState(session), {
      type: "SELECT_ORIGIN",
      intersectionId: hit?.id ?? null,
    });
    expect(selected.originId).toBe(FLOODLINE_FIXTURE_IDS.c);
  });

  it("rejects an unknown intersection id through the reducer and keeps the prior endpoints", () => {
    const state = clearConditionsWithEndpoints(createGraphReadyState());
    const rejected = appReducer(state, { type: "SELECT_ORIGIN", intersectionId: 999_999 });
    expect(rejected.originId).toBe(FLOODLINE_FIXTURE_ENDPOINTS.originId);
    expect(rejected.endpointError).not.toBeNull();
    expect(rejected.announcementPriority).toBe("assertive");
  });

  it("builds weak components from the snapshot and ScenarioOverlay only", () => {
    const session = createFloodLineFixtureSession();
    const cleared = clearConditionsWithEndpoints(createGraphReadyState(session));
    const components = computeActiveComponents(session.snapshot, cleared.scenario ?? failMissing());
    expect(components.componentCount).toBe(2);
    expect(components.largestComponentSize).toBe(5);
    expect(components.componentIdByIntersection.get(FLOODLINE_FIXTURE_IDS.isolated)).toBe(
      String(FLOODLINE_FIXTURE_IDS.isolated),
    );
  });
});

function failMissing(): never {
  throw new Error("expected a scenario overlay");
}
