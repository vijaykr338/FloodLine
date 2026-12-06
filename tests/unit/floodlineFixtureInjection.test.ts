/**
 * FloodLine fixture-injection tests (task 1.4).
 *
 * Every required deterministic fixture kind is injected through the harness at reducer
 * initialization and at the `AnalysisExecutor` seam. The tests assert the fixed revisions,
 * endpoints, expected announcements, typed error or empty reasons, recovery actions, and that
 * injected state survives reducer and executor calls, without timers, network, map rendering,
 * or graph mutation.
 *
 * Requirements 18.3, 18.4, 18.5, 18.10, 18.11, 18.12.
 */
import { describe, expect, it } from "vitest";

import type { AnalysisExecutor, AnalysisRequest } from "../../src/analysis/analysisCoordinator";
import { isNoRouteResult } from "../../src/analysis/routingEngine";
import { appReducer } from "../../src/app/appReducer";
import { createInitialAppState } from "../../src/app/appState";
import type { AppState } from "../../src/app/appState";
import { isGraphLoadError } from "../../src/data/validatedGraphSession";
import {
  DETERMINISTIC_FIXTURE_KINDS,
  FIXTURE_CURRENT_KEY_ERROR_DETAIL,
  FIXTURE_PENDING_TOKEN,
  FIXTURE_PHASE_TIMINGS,
  FIXTURE_READY_SCENARIO_REVISION,
  FIXTURE_STALE_SEVERITY,
  FIXTURE_STRESS_REVISION,
  FLOODLINE_HARNESS_IDS,
  FixtureAnalysisError,
  FixtureDriftError,
  createDeterministicFixture,
  createFloodLineHarness,
  fixtureActions,
} from "../../src/testFixtures/floodlineHarness";
import type {
  DeterministicFixture,
  DeterministicFixtureKind,
  FixtureRecoveryAction,
  FloodLineAnalysisResult,
} from "../../src/testFixtures/floodlineHarness";

interface Expected {
  readonly scenarioRevision: number;
  readonly reason: string | null;
  readonly recovery: readonly FixtureRecoveryAction[];
  readonly hasSession: boolean;
}

/** Declared values written out independently of the harness so a silent edit there fails here. */
const EXPECTED: Readonly<Record<DeterministicFixtureKind, Expected>> = {
  "graph-unavailable": { scenarioRevision: 0, reason: "GRAPH_ASSET_FETCH_FAILED", recovery: ["reload"], hasSession: false },
  "graph-ready": { scenarioRevision: 1, reason: null, recovery: [], hasSession: true },
  "analysis-pending": { scenarioRevision: 1, reason: null, recovery: [], hasSession: true },
  "stale-retained-values": { scenarioRevision: 2, reason: null, recovery: [], hasSession: true },
  "current-key-error": { scenarioRevision: 1, reason: "ANALYSIS_FAILED", recovery: ["retry", "reload"], hasSession: true },
  "no-current-flood-safe-route": {
    scenarioRevision: 1,
    reason: "no-current-flood-safe-route",
    recovery: ["restore-all", "reset-demo"],
    hasSession: true,
  },
  "no-active-lcc": { scenarioRevision: 1, reason: "no-active-lcc", recovery: ["restore-all", "reset-demo"], hasSession: true },
  "no-articulation-candidate": {
    scenarioRevision: 1,
    reason: "no-articulation-candidates",
    recovery: [],
    hasSession: true,
  },
};

const ANALYZED_KINDS: readonly DeterministicFixtureKind[] = [
  "graph-ready",
  "no-current-flood-safe-route",
  "no-active-lcc",
  "no-articulation-candidate",
  "stale-retained-values",
];

function request(state: AppState): AnalysisRequest {
  if (state.scenario === null) throw new Error("state has no scenario");
  return {
    overlay: state.scenario,
    stress: state.floodLine.stress,
    originId: state.originId,
    destinationId: state.destinationId,
  };
}

function floodLineResult(fixture: DeterministicFixture): FloodLineAnalysisResult {
  if (fixture.analysis === null) throw new Error(`fixture ${fixture.kind} has no analysis`);
  return fixture.analysis;
}

describe("fixture catalogue", () => {
  it("lists every required kind once, in requirement order", () => {
    expect([...DETERMINISTIC_FIXTURE_KINDS]).toEqual([
      "graph-unavailable",
      "graph-ready",
      "analysis-pending",
      "stale-retained-values",
      "current-key-error",
      "no-current-flood-safe-route",
      "no-active-lcc",
      "no-articulation-candidate",
    ]);
    expect(new Set(DETERMINISTIC_FIXTURE_KINDS).size).toBe(8);
    expect(Object.keys(EXPECTED).sort()).toEqual([...DETERMINISTIC_FIXTURE_KINDS].sort());
  });

  it.each(DETERMINISTIC_FIXTURE_KINDS)("declares fixed revisions, endpoints, reason, and recovery for %s", (kind) => {
    const expected = EXPECTED[kind];
    const fixture = createDeterministicFixture(kind);
    expect(fixture.kind).toBe(kind);
    expect(fixture.scenarioRevision).toBe(expected.scenarioRevision);
    expect(fixture.stressRevision).toBe(FIXTURE_STRESS_REVISION);
    expect(fixture.stressRevision).toBe(0);
    expect(fixture.expectedReason).toBe(expected.reason);
    expect([...fixture.expectedRecovery]).toEqual([...expected.recovery]);
    expect(fixture.expectedAnnouncement.length).toBeGreaterThan(0);
    expect(fixture.graphSession !== null).toBe(expected.hasSession);
    if (expected.hasSession) {
      expect(fixture.originId).toBe(FLOODLINE_HARNESS_IDS.origin);
      expect(fixture.destinationId).toBe(FLOODLINE_HARNESS_IDS.destination);
    } else {
      expect(fixture.originId).toBeNull();
      expect(fixture.destinationId).toBeNull();
    }
    expect(Object.isFrozen(fixture)).toBe(true);
    expect(Object.isFrozen(fixture.expectedRecovery)).toBe(true);
    fixture.graphSession?.dispose();
  });

  it("gives each creation a fresh session and equal declarations", () => {
    const first = createDeterministicFixture("graph-ready");
    const second = createDeterministicFixture("graph-ready");
    expect(first.graphSession).not.toBe(second.graphSession);
    expect(first.expectedAnnouncement).toBe(second.expectedAnnouncement);
    expect(first.scenarioRevision).toBe(second.scenarioRevision);
    first.graphSession?.dispose();
    second.graphSession?.dispose();
  });
});

describe("reducer injection reaches each declared state", () => {
  it.each(DETERMINISTIC_FIXTURE_KINDS)("%s: announcement, revision, and endpoints come from the production reducer", (kind) => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture(kind) });
    const { fixture, initialState: state } = harness;
    expect(state.announcement).toBe(fixture.expectedAnnouncement);
    expect(harness.getState()).toBe(state);
    if (fixture.graphSession !== null) {
      expect(state.graph).toBe(fixture.graphSession);
      expect(state.scenario?.revision).toBe(EXPECTED[kind].scenarioRevision);
      expect(state.originId).toBe(FLOODLINE_HARNESS_IDS.origin);
      expect(state.destinationId).toBe(FLOODLINE_HARNESS_IDS.destination);
    }
    harness.dispose();
  });

  it("graph-unavailable is a terminal typed load error with reload recovery and disabled graph", () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-unavailable") });
    const state = harness.initialState;
    expect(state.phase).toBe("error");
    expect(state.graph).toBeNull();
    expect(state.scenario).toBeNull();
    expect(state.error).toMatchObject({
      kind: "graph-load",
      code: "GRAPH_ASSET_FETCH_FAILED",
      recovery: "reload",
      critical: true,
    });
    expect(state.error?.code).toBe(harness.fixture.expectedReason);
    expect(state.announcementPriority).toBe("assertive");
    expect(state.announcement).toContain("Reload the page");
    expect(() => harness.coordinator).toThrow(/no graph session/);
  });

  it("graph-ready is operational and analysis-free", () => {
    const state = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") }).initialState;
    expect(state.phase).toBe("ready");
    expect(state.error).toBeNull();
    expect(state.analysisKey).toBeNull();
    expect(state.pendingAnalysis).toBeNull();
    expect(state.kpis).toBeNull();
  });

  it("analysis-pending holds the fixed token and revision and shows no results yet", () => {
    const state = createFloodLineHarness({ fixture: createDeterministicFixture("analysis-pending") }).initialState;
    expect(state.phase).toBe("analysis");
    expect(state.pendingAnalysis).toEqual({
      requestToken: FIXTURE_PENDING_TOKEN,
      scenarioRevision: FIXTURE_READY_SCENARIO_REVISION,
      stressRevision: FIXTURE_STRESS_REVISION,
      originId: FLOODLINE_HARNESS_IDS.origin,
      destinationId: FLOODLINE_HARNESS_IDS.destination,
    });
    expect(state.announcement).toBe("Analysis for scenario revision 1, stress revision 0 is pending.");
    expect(state.kpis).toBeNull();
    expect(state.baselineRoute).toBeNull();
  });

  it("stale-retained-values keeps the revision-1 KPIs and ranking and clears routes", () => {
    const fixture = createDeterministicFixture("stale-retained-values");
    const state = createFloodLineHarness({ fixture }).initialState;
    expect(state.scenario?.revision).toBe(2);
    expect(state.scenario?.input.severity).toBe(FIXTURE_STALE_SEVERITY);
    expect(state.analysisKey?.scenarioRevision).toBe(FIXTURE_READY_SCENARIO_REVISION);
    expect(state.analysisKey?.scenarioRevision).not.toBe(state.scenario?.revision);
    expect(state.phase).toBe("analysis");
    expect(state.kpis).not.toBeNull();
    expect(state.kpis).toEqual(
      fixture.analysis?.kpis.status === "available" ? fixture.analysis.kpis.value : "kpis unavailable",
    );
    expect(state.ranking).toBe(fixture.analysis?.ranking.rows);
    expect(state.baselineRoute).toBeNull();
    expect(state.floodSafeRoute).toBeNull();
    expect(state.diagnosis).toBeNull();
  });

  it("current-key-error is a typed, dismissible analysis error with retry and reload recovery", () => {
    const state = createFloodLineHarness({ fixture: createDeterministicFixture("current-key-error") }).initialState;
    expect(state.error).toMatchObject({ kind: "analysis", code: "ANALYSIS_FAILED", recovery: "retry", critical: false });
    expect(state.error?.technicalMessage).toContain(FIXTURE_CURRENT_KEY_ERROR_DETAIL);
    expect(state.failedAnalysisKey).toEqual({
      scenarioRevision: 1,
      stressRevision: 0,
      originId: FLOODLINE_HARNESS_IDS.origin,
      destinationId: FLOODLINE_HARNESS_IDS.destination,
    });
    expect(state.announcement).toContain("Retry the analysis or reload the page");
    // Recovery action "retry" is the production reducer's RETRY_ANALYSIS; it re-arms analysis.
    const retried = appReducer(state, { type: "RETRY_ANALYSIS" });
    expect(retried.failedAnalysisKey).toBeNull();
  });

  it("no-current-flood-safe-route has a baseline route, a no-route result, and a diagnosis", () => {
    const state = createFloodLineHarness({ fixture: createDeterministicFixture("no-current-flood-safe-route") }).initialState;
    expect(state.baselineRoute).not.toBeNull();
    expect(state.baselineRoute !== null && isNoRouteResult(state.baselineRoute)).toBe(false);
    expect(state.floodSafeRoute !== null && isNoRouteResult(state.floodSafeRoute)).toBe(true);
    expect(state.diagnosis).not.toBeNull();
    expect(state.analysisKey?.scenarioRevision).toBe(state.scenario?.revision);
  });

  it("no-active-lcc has a flooded origin diagnosis, and no-articulation-candidate has a route", () => {
    const noLcc = createFloodLineHarness({ fixture: createDeterministicFixture("no-active-lcc") }).initialState;
    expect(noLcc.floodSafeRoute !== null && isNoRouteResult(noLcc.floodSafeRoute)).toBe(true);
    expect(noLcc.diagnosis).not.toBeNull();
    expect(noLcc.kpis?.activeIntersections).toBe(0);

    const noCandidate = createFloodLineHarness({ fixture: createDeterministicFixture("no-articulation-candidate") })
      .initialState;
    expect(noCandidate.floodSafeRoute !== null && isNoRouteResult(noCandidate.floodSafeRoute)).toBe(false);
    expect(noCandidate.diagnosis).toBeNull();
    expect(noCandidate.kpis?.floodedIntersections).toBe(0);
  });

  it("reports drift instead of testing a different state when the declaration does not match", () => {
    const real = createDeterministicFixture("graph-ready");
    const drifted: DeterministicFixture = { ...real, expectedAnnouncement: "A different announcement." };
    expect(() => createFloodLineHarness({ fixture: drifted })).toThrow(FixtureDriftError);

    const wrongRevision: DeterministicFixture = { ...real, scenarioRevision: 9 };
    expect(() => createFloodLineHarness({ fixture: wrongRevision })).toThrow(/scenario revision 1 differs from 9/);

    const noSession: DeterministicFixture = { ...real, graphSession: null, kind: "analysis-pending" };
    expect(() => fixtureActions(noSession)).toThrow(FixtureDriftError);
  });

  it("defaults to the graph-ready fixture", () => {
    const harness = createFloodLineHarness();
    expect(harness.fixture.kind).toBe("graph-ready");
    expect(harness.initialState.phase).toBe("ready");
  });
});

describe("fixed analysis results", () => {
  it.each(ANALYZED_KINDS)("%s carries a key matching its fixed revisions and endpoints", (kind) => {
    const fixture = createDeterministicFixture(kind);
    const analysis = floodLineResult(fixture);
    expect(analysis.key).toEqual({
      scenarioRevision: FIXTURE_READY_SCENARIO_REVISION,
      stressRevision: FIXTURE_STRESS_REVISION,
      originId: FLOODLINE_HARNESS_IDS.origin,
      destinationId: FLOODLINE_HARNESS_IDS.destination,
    });
    expect(analysis.chokepoints.key).toEqual(analysis.key);
    expect(analysis.impacts.key).toEqual(analysis.key);
    expect(analysis.timings).toEqual({ executor: "synchronous", ...FIXTURE_PHASE_TIMINGS });
    fixture.graphSession?.dispose();
  });

  it("types the empty reasons in the chokepoint results", () => {
    const noLcc = floodLineResult(createDeterministicFixture("no-active-lcc")).chokepoints;
    expect(noLcc).toMatchObject({ status: "empty", reason: "no-active-lcc", lccId: null, lccSize: 0 });
    expect(noLcc.candidates).toEqual([]);

    const noCandidate = floodLineResult(createDeterministicFixture("no-articulation-candidate")).chokepoints;
    expect(noCandidate).toMatchObject({ status: "empty", reason: "no-articulation-candidates" });
    expect(noCandidate.candidates).toEqual([]);
    expect(noCandidate.lccSize).toBeGreaterThan(0);
  });

  it("types the unavailable route impact for no-current-flood-safe-route", () => {
    const analysis = floodLineResult(createDeterministicFixture("no-current-flood-safe-route"));
    expect(analysis.chokepoints.status).toBe("available");
    expect(analysis.impacts.complete).toBe(true);
    expect(analysis.impacts.impacts).toHaveLength(1);
    expect(analysis.impacts.impacts[0]).toMatchObject({
      label: "unavailable",
      reason: "no-current-flood-safe-route",
      currentDistanceM: null,
      replacementDistanceM: null,
    });
  });

  it("orders the graph-ready candidates by detached count and carries hard-cut impacts", () => {
    const analysis = floodLineResult(createDeterministicFixture("graph-ready"));
    const { candidates } = analysis.chokepoints;
    expect(candidates.map((c) => c.intersectionId)).toEqual([FLOODLINE_HARNESS_IDS.origin, FLOODLINE_HARNESS_IDS.detour]);
    expect(candidates.map((c) => c.rankKey)).toEqual([
      [-2, FLOODLINE_HARNESS_IDS.origin],
      [-1, FLOODLINE_HARNESS_IDS.detour],
    ]);
    // max(1, lccSize - 1) denominator: 2 of 3 others, 1 of 3 others.
    expect(candidates[0]?.detachedPercentage).toBeCloseTo(200 / 3, 10);
    expect(candidates[1]?.detachedPercentage).toBeCloseTo(100 / 3, 10);
    expect(analysis.impacts.impacts.map((impact) => impact.label)).toEqual(["hard_cut", "hard_cut"]);
  });
});

describe("executor injection", () => {
  it("returns the fixed result re-stamped with the request's token, revision, and endpoints", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    const outcome = await harness.runAnalysis();
    expect(outcome.status).toBe("fresh");
    if (outcome.status !== "fresh") return;
    const result = outcome.result;
    expect(outcome.requestToken).toBe(harness.coordinator.latestRequestToken);
    expect(result.key.scenarioRevision).toBe(FIXTURE_READY_SCENARIO_REVISION);
    expect(result.key).toEqual({
      scenarioRevision: 1,
      stressRevision: 0,
      originId: FLOODLINE_HARNESS_IDS.origin,
      destinationId: FLOODLINE_HARNESS_IDS.destination,
    });
    expect(result.chokepoints.key).toEqual(result.key);
    expect(harness.executor.calls).toHaveLength(1);
    expect(harness.executor.calls[0]?.token).toBe(1);
    expect(harness.executor.calls[0]?.request.overlay).toBe(harness.initialState.scenario);
    expect(harness.getState().phase).toBe("ready");
    expect(harness.getState().analysisKey).toEqual({
      scenarioRevision: 1,
      stressRevision: 0,
      originId: FLOODLINE_HARNESS_IDS.origin,
      destinationId: FLOODLINE_HARNESS_IDS.destination,
    });
    harness.dispose();
  });

  it("exposes the selected executor and phase timings", async () => {
    const sync = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    expect(sync.executorKind).toBe("synchronous");
    expect(sync.executor.kind).toBe("synchronous");
    expect(sync.phaseTimings).toEqual([]);
    await sync.runAnalysis();
    expect(sync.phaseTimings).toEqual([{ executor: "synchronous", ...FIXTURE_PHASE_TIMINGS }]);

    const worker = createFloodLineHarness({
      fixture: createDeterministicFixture("graph-ready"),
      executorKind: "worker",
    });
    expect(worker.executor.kind).toBe("worker");
    const direct = worker.executor.run(request(worker.initialState), 7);
    expect(typeof (direct as PromiseLike<FloodLineAnalysisResult>).then).toBe("function");
    await worker.runAnalysis();
    expect(worker.phaseTimings.every((timing) => timing.executor === "worker")).toBe(true);
    expect(worker.phaseTimings).toHaveLength(2);
    sync.dispose();
    worker.dispose();
  });

  it("throws the typed graph-unavailable error without a graph session", () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-unavailable") });
    const base = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    const failing = () => harness.executor.run(request(base.initialState), 1);
    expect(failing).toThrow(FixtureAnalysisError);
    try {
      failing();
    } catch (error) {
      expect(error).toBeInstanceOf(FixtureAnalysisError);
      expect(error).toMatchObject({ kind: "graph-unavailable", code: "GRAPH_ASSET_FETCH_FAILED" });
    }
    expect(harness.executor.calls).toHaveLength(2);
    base.dispose();
  });

  it("turns the current-key-error executor failure into an error outcome the reducer keeps", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("current-key-error") });
    const outcome = await harness.runAnalysis();
    expect(outcome.status).toBe("error");
    if (outcome.status === "error") {
      expect(outcome.message).toBe(`Analysis failed: ${FIXTURE_CURRENT_KEY_ERROR_DETAIL}`);
      expect(outcome.key.scenarioRevision).toBe(1);
    }
    const state = harness.getState();
    expect(state.error).toMatchObject({ kind: "analysis", code: "ANALYSIS_FAILED", recovery: "retry" });
    expect(state.kpis).toBeNull();
    expect(state.analysisKey).toBeNull();
    expect(harness.phaseTimings).toEqual([]);
    harness.dispose();
  });

  it("stays pending until released, without timers", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("analysis-pending") });
    let settled = false;
    const running = harness.runAnalysis().then((outcome) => {
      settled = true;
      return outcome;
    });
    // Let every microtask drain; nothing but release() may complete the run.
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(settled).toBe(false);
    expect(harness.executor.calls).toHaveLength(1);
    expect(harness.getState().pendingAnalysis).not.toBeNull();
    expect(harness.getState().kpis).toBeNull();

    harness.releasePending();
    const outcome = await running;
    expect(settled).toBe(true);
    expect(outcome.status).toBe("fresh");
    expect(harness.getState().pendingAnalysis).toBeNull();
    expect(harness.getState().kpis).not.toBeNull();
    expect(harness.phaseTimings).toHaveLength(1);
    harness.dispose();
  });

  it("releasePending is a no-op for non-pending fixtures", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    harness.releasePending();
    expect((await harness.runAnalysis()).status).toBe("fresh");
    harness.dispose();
  });

  it("uses an injected executor in place of the fixture executor and records its calls", async () => {
    const base = createDeterministicFixture("graph-ready");
    const injected: AnalysisExecutor = {
      kind: "synchronous",
      run(req, token) {
        throw new Error(`injected failure at ${String(token)} for ${String(req.overlay.revision)}`);
      },
    };
    const harness = createFloodLineHarness({ fixture: base, analysisExecutor: injected });
    const outcome = await harness.runAnalysis();
    expect(outcome).toMatchObject({ status: "error", message: "Analysis failed: injected failure at 1 for 1" });
    expect(harness.executor.calls).toHaveLength(1);
    harness.dispose();
  });

  it.each(["no-current-flood-safe-route", "no-active-lcc", "no-articulation-candidate"] as const)(
    "%s keeps its empty reason and no-route result through an executor run",
    async (kind) => {
      const harness = createFloodLineHarness({ fixture: createDeterministicFixture(kind) });
      const before = harness.fixture.analysis?.chokepoints;
      const outcome = await harness.runAnalysis();
      expect(outcome.status).toBe("fresh");
      if (outcome.status !== "fresh") return;
      const after = outcome.result.chokepoints;
      expect(after.status).toBe(before?.status);
      expect(after.reason).toBe(before?.reason);
      expect(after.candidates).toEqual(before?.candidates);
      harness.dispose();
    },
  );
});

describe("preservation of injected state across reducer and executor calls", () => {
  it("leaves the injected initial state, fixture, session, and fixed analysis untouched by executor runs", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("stale-retained-values") });
    const { fixture, initialState } = harness;
    const session = fixture.graphSession;
    const analysis = fixture.analysis;
    const analysisBefore = JSON.stringify(analysis);
    const snapshotBefore = JSON.stringify(session?.snapshot);
    const initialBefore = { ...initialState };

    await harness.runAnalysis();

    expect(harness.fixture).toBe(fixture);
    expect(harness.fixture.graphSession).toBe(session);
    expect(harness.fixture.analysis).toBe(analysis);
    expect(JSON.stringify(analysis)).toBe(analysisBefore);
    expect(JSON.stringify(session?.snapshot)).toBe(snapshotBefore);
    expect({ ...harness.initialState }).toEqual(initialBefore);
    expect(harness.initialState).toBe(initialState);
    expect(harness.getState()).not.toBe(initialState);
    expect(harness.getState().graph).toBe(session);
    expect(harness.getState().scenario?.revision).toBe(2);
    expect(harness.getState().analysisKey?.scenarioRevision).toBe(2);
    expect(harness.getState().originId).toBe(initialState.originId);
    harness.dispose();
  });

  it("keeps retained KPIs and ranking by reference through unrelated reducer actions", () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("stale-retained-values") });
    const { kpis, ranking, analysisKey } = harness.initialState;
    harness.dispatch({ type: "ANNOUNCE", message: "Unrelated announcement." });
    harness.dispatch({ type: "DISMISS_ERROR" });
    const state = harness.getState();
    expect(state.kpis).toBe(kpis);
    expect(state.ranking).toBe(ranking);
    expect(state.analysisKey).toBe(analysisKey);
    expect(state.announcement).toBe("Unrelated announcement.");
    expect(harness.initialState.announcement).toBe(harness.fixture.expectedAnnouncement);
    harness.dispose();
  });

  it("keeps the failed key and typed error through unrelated actions, and clears them only on retry", () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("current-key-error") });
    const { error, failedAnalysisKey } = harness.initialState;
    harness.dispatch({ type: "ANNOUNCE", message: "Unrelated announcement." });
    expect(harness.getState().error).toBe(error);
    expect(harness.getState().failedAnalysisKey).toBe(failedAnalysisKey);
    harness.dispatch({ type: "RETRY_ANALYSIS" });
    expect(harness.getState().failedAnalysisKey).toBeNull();
    expect(harness.initialState.failedAnalysisKey).toBe(failedAnalysisKey);
    harness.dispose();
  });

  it("keeps a terminal graph-unavailable error through later graph actions", () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-unavailable") });
    const { error } = harness.initialState;
    const ready = createDeterministicFixture("graph-ready");
    const after = harness.dispatch({ type: "GRAPH_READY", session: ready.graphSession as NonNullable<typeof ready.graphSession> });
    expect(after.phase).toBe("error");
    expect(after.error).toBe(error);
    expect(after.graph).toBeNull();
    harness.dispatch({ type: "DISMISS_ERROR" });
    expect(harness.getState().error).toBe(error);
    ready.graphSession?.dispose();
  });

  it("replays the same fixture actions to equal states, with no timers, network, or mutation", () => {
    for (const kind of DETERMINISTIC_FIXTURE_KINDS) {
      const harness = createFloodLineHarness({ fixture: createDeterministicFixture(kind) });
      // The same actions over the same fixture reproduce the same observable state.
      let rebuilt: AppState = createInitialAppState();
      for (const action of fixtureActions(harness.fixture)) rebuilt = appReducer(rebuilt, action);
      expect(rebuilt.announcement).toBe(harness.initialState.announcement);
      expect(rebuilt.phase).toBe(harness.initialState.phase);
      expect(rebuilt.scenario?.revision).toBe(harness.initialState.scenario?.revision);
      expect(rebuilt.analysisKey).toEqual(harness.initialState.analysisKey);
      expect(rebuilt.error?.code).toBe(harness.initialState.error?.code);
      harness.dispose();
    }
  });

  it("recognizes the graph-unavailable load error as a typed GraphLoadError source", () => {
    const actions = fixtureActions(createDeterministicFixture("graph-unavailable"));
    const failed = actions.find((action) => action.type === "GRAPH_FAILED");
    expect(failed?.type === "GRAPH_FAILED" && isGraphLoadError(failed.error)).toBe(true);
  });
});
