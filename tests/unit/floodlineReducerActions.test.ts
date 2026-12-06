/**
 * FloodLine reducer actions (task 5.1): stage, stress, candidate, gauge, intent, reset, and the
 * State_Freshness_Key checks on analysis results. Task 5.4 extends this coverage.
 *
 * Requirements 1.2-1.6, 2.3-2.6, 6.1-6.8, 13.1-13.6, 15.1-15.6.
 */
import { describe, expect, it } from "vitest";

import { analysisIsOutdated, appReducer, currentAnalysisKey } from "../../src/app/appReducer";
import { createInitialAppState } from "../../src/app/appState";
import type { AppAction, AppState, FloodLineAnalysisResult, LatestResponse } from "../../src/app/appState";
import { analysisRequest, needsAnalysis } from "../../src/app/selectors";
import { DEFAULT_PRESET_ID } from "../../src/scenario/demoDefaults";
import { createFloodLineFixtureSession, createGraphReadyState } from "../../src/testFixtures/floodlineFixtures";
import {
  FLOODLINE_HARNESS_IDS,
  FixtureDriftError,
  createDeterministicFixture,
  createFloodLineHarness,
} from "../../src/testFixtures/floodlineHarness";
import type { FloodLineHarness } from "../../src/testFixtures/floodlineHarness";

const IDS = FLOODLINE_HARNESS_IDS;

/** A harness whose state has accepted analysis results for revision 1 / stress 0. */
async function analyzedHarness(): Promise<FloodLineHarness> {
  const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
  await harness.runAnalysis();
  return harness;
}

function response(overrides: Partial<LatestResponse> = {}): LatestResponse {
  return { commandText: "status", responseText: "Status: ok.", intentKind: "status", responseId: "r1", ...overrides };
}

function fixtureResult(harness: FloodLineHarness): FloodLineAnalysisResult {
  const analysis = harness.fixture.analysis;
  if (analysis === null) throw new FixtureDriftError(harness.fixture.kind, "no analysis");
  return analysis;
}

describe("FloodLineState shape and GRAPH_READY", () => {
  it("opens on Baseline with an empty revision-zero stress overlay and the single latestResponse field", () => {
    const state = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") }).initialState;
    const { floodLine } = state;
    expect(floodLine.stage).toBe("baseline");
    expect(floodLine.stress.revision).toBe(0);
    expect(floodLine.stress.disabledIntersectionIds).toEqual([]);
    expect(floodLine.latestResponse).toBeNull();
    expect(floodLine.pending).toBe(false);
    expect([...Object.keys(floodLine)].sort()).toEqual(
      [
        "candidates",
        "error",
        "impacts",
        "intentText",
        "latestResponse",
        "pending",
        "selectedCandidateId",
        "selectedGaugeDetail",
        "selectedGaugeId",
        "stage",
        "stress",
      ].sort(),
    );
    expect(Object.keys(state).filter((key) => /response|history|transcript|commandLog/i.test(key))).toEqual([]);
  });

  it("gives a fresh session its own empty overlay, not the previous session's", async () => {
    const harness = await analyzedHarness();
    const closed = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    expect(closed.floodLine.stress.revision).toBe(1);
    expect(createGraphReadyState(createFloodLineFixtureSession()).floodLine.stress.revision).toBe(0);
    harness.dispose();
  });
});

describe("stage selection", () => {
  it("changes only the stage and keeps every current-key result by reference", async () => {
    const harness = await analyzedHarness();
    const before = harness.getState();
    const after = harness.dispatch({ type: "FLOODLINE_SELECT_STAGE", stage: "discover" });
    expect(after.floodLine.stage).toBe("discover");
    expect(after.scenario).toBe(before.scenario);
    expect(after.floodLine.stress).toBe(before.floodLine.stress);
    expect([after.originId, after.destinationId]).toEqual([before.originId, before.destinationId]);
    for (const field of ["baselineRoute", "floodSafeRoute", "kpis", "ranking", "analysisKey"] as const) {
      expect(after[field]).toBe(before[field]);
    }
    expect(after.floodLine.candidates).toBe(before.floodLine.candidates);
    expect(after.floodLine.impacts).toBe(before.floodLine.impacts);
    expect(after.phase).toBe("ready");
    expect(harness.dispatch({ type: "FLOODLINE_SELECT_STAGE", stage: "discover" })).toBe(after);
    harness.dispose();
  });
});

describe("stress mutations", () => {
  it("accepts a closure: one revision step, results withdrawn, KPIs and ranking retained stale, pending announced", async () => {
    const harness = await analyzedHarness();
    const before = harness.getState();
    expect(before.floodLine.candidates).not.toBeNull();
    const after = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });

    expect(after.floodLine.stress.revision).toBe(1);
    expect(after.floodLine.stress.disabledIntersectionIds).toEqual([IDS.via]);
    expect(after.scenario).toBe(before.scenario);
    expect([after.originId, after.destinationId]).toEqual([before.originId, before.destinationId]);
    expect(after.baselineRoute).toBeNull();
    expect(after.floodSafeRoute).toBeNull();
    expect(after.diagnosis).toBeNull();
    expect(after.floodLine.candidates).toBeNull();
    expect(after.floodLine.impacts).toBeNull();
    expect(after.kpis).toBe(before.kpis);
    expect(after.ranking).toBe(before.ranking);
    expect(after.analysisKey).toBe(before.analysisKey);
    expect(after.phase).toBe("analysis");
    expect(after.floodLine.pending).toBe(true);
    expect(after.pendingAnalysis).toBeNull();
    expect(after.announcement).toContain("stress revision 1 is pending");
    harness.dispose();
  });

  it("keeps the prior overlay, revision, and every result for invalid and no-op operations", async () => {
    const harness = await analyzedHarness();
    const closed = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const settled = await (async () => {
      await harness.runAnalysis();
      return harness.getState();
    })();
    expect(settled.floodLine.stress.revision).toBe(1);

    const cases: readonly [AppAction, string][] = [
      [{ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via }, "ALREADY_DISABLED"],
      [{ type: "FLOODLINE_RESTORE_INTERSECTION", intersectionId: IDS.flooded }, "NOT_DISABLED"],
      [{ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: 999_999 }, "UNKNOWN_INTERSECTION"],
      [{ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: "12" }, "INVALID_INTERSECTION_ID"],
      [{ type: "FLOODLINE_RESTORE_INTERSECTION", intersectionId: 1.5 }, "INVALID_INTERSECTION_ID"],
    ];
    for (const [action, code] of cases) {
      const next = appReducer(settled, action);
      expect(next.floodLine.error?.code).toBe(code);
      expect(next.floodLine.stress).toBe(settled.floodLine.stress);
      expect(next.floodLine.candidates).toBe(settled.floodLine.candidates);
      expect(next.floodLine.impacts).toBe(settled.floodLine.impacts);
      for (const field of ["baselineRoute", "floodSafeRoute", "kpis", "ranking", "analysisKey", "scenario"] as const) {
        expect(next[field]).toBe(settled[field]);
      }
      expect(next.phase).toBe(settled.phase);
    }
    expect(closed.floodLine.stress.revision).toBe(1);
    harness.dispose();
  });

  it("restores one intersection with one revision step", async () => {
    const harness = await analyzedHarness();
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.detour });
    const after = harness.dispatch({ type: "FLOODLINE_RESTORE_INTERSECTION", intersectionId: IDS.via });
    expect(after.floodLine.stress.revision).toBe(3);
    expect(after.floodLine.stress.disabledIntersectionIds).toEqual([IDS.detour]);
    harness.dispose();
  });
});

describe("restore-all and reset-demo", () => {
  it("restore-all clears closures with one increment and keeps scenario and endpoints", async () => {
    const harness = await analyzedHarness();
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.detour });
    const before = harness.getState();
    const after = harness.dispatch({ type: "FLOODLINE_RESTORE_ALL" });
    expect(after.floodLine.stress.revision).toBe(before.floodLine.stress.revision + 1);
    expect(after.floodLine.stress.disabledIntersectionIds).toEqual([]);
    expect(after.scenario).toBe(before.scenario);
    expect([after.originId, after.destinationId]).toEqual([before.originId, before.destinationId]);
    expect(after.announcement).toContain("Restore all: removed 2 disabled intersections");
    harness.dispose();
  });

  it("restore-all with no closures is an identity transition with a polite announcement", async () => {
    const harness = await analyzedHarness();
    const before = harness.getState();
    const after = harness.dispatch({ type: "FLOODLINE_RESTORE_ALL" });
    expect({ ...after, announcement: "", announcementId: 0 }).toEqual({ ...before, announcement: "", announcementId: 0 });
    expect(after.floodLine).toBe(before.floodLine);
    expect(after.floodLine.stress.revision).toBe(0);
    expect(after.announcementPriority).toBe("polite");
    expect(after.announcement).toBe("Restore all: no disabled intersections were present. Nothing changed.");
    harness.dispose();
  });

  it("reset-demo restores the preset and endpoints, clears closures, selection, text, and latestResponse, and returns to Baseline", async () => {
    const harness = await analyzedHarness();
    const session = harness.getState().graph;
    harness.dispatch({ type: "FLOODLINE_SELECT_STAGE", stage: "decide" });
    harness.dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: IDS.gaugeHwmId, source: "ranking" });
    harness.dispatch({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId: IDS.origin });
    harness.dispatch({ type: "FLOODLINE_SET_INTENT_TEXT", text: "disable intersection 5" });
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    harness.dispatch({ type: "SET_SEVERITY", severity: 30 });
    harness.dispatch({ type: "SELECT_DESTINATION", intersectionId: IDS.detour });
    harness.dispatch({ type: "FLOODLINE_APPLY_INTENT", response: response() });
    const before = harness.getState();
    expect(before.floodLine.latestResponse).not.toBeNull();
    expect(before.floodLine.selectedGaugeDetail).not.toBeNull();

    const after = harness.dispatch({ type: "FLOODLINE_RESET_DEMO" });
    expect(after.graph).toBe(session);
    expect(after.scenario?.input.presetId).toBe(DEFAULT_PRESET_ID);
    expect(after.scenario?.input.severity).toBe(75);
    expect([after.originId, after.destinationId]).toEqual([IDS.origin, IDS.destination]);
    expect(after.floodLine.stress.disabledIntersectionIds).toEqual([]);
    expect(after.floodLine.stress.revision).toBe(before.floodLine.stress.revision + 1);
    expect(after.floodLine.stage).toBe("baseline");
    expect(after.floodLine.selectedCandidateId).toBeNull();
    expect(after.floodLine.selectedGaugeId).toBeNull();
    expect(after.floodLine.selectedGaugeDetail).toBeNull();
    expect(after.floodLine.latestResponse).toBeNull();
    expect(after.floodLine.intentText).toBe("");
    expect(after.floodLine.error).toBeNull();
    expect(after.baselineRoute).toBeNull();
    expect(after.floodLine.candidates).toBeNull();
    expect(after.phase).toBe("analysis");
    expect(after.announcement).toContain("latest response");
    expect(after.announcement).toContain("Reset demo");
    harness.dispose();
  });

  it("reset-demo on an already-demo state keeps the current results (same key)", async () => {
    const harness = await analyzedHarness();
    const before = harness.getState();
    const after = harness.dispatch({ type: "FLOODLINE_RESET_DEMO" });
    expect(after.scenario).toBe(before.scenario);
    expect(after.floodLine.stress).toBe(before.floodLine.stress);
    expect(after.floodLine.candidates).toBe(before.floodLine.candidates);
    expect(after.baselineRoute).toBe(before.baselineRoute);
    expect(after.phase).toBe("ready");
    harness.dispose();
  });

  it("reset-demo leaves an unresolved demo endpoint unset with a typed fallback and stays graph-ready", () => {
    // The seam fixture graph does not contain the documented demo endpoints.
    const state = createGraphReadyState(createFloodLineFixtureSession());
    const after = appReducer(state, { type: "FLOODLINE_RESET_DEMO" });
    expect(after.originId).toBeNull();
    expect(after.destinationId).toBeNull();
    expect(after.floodLine.error).toMatchObject({ code: "DEMO_ENDPOINT_UNAVAILABLE" });
    expect(["ready", "analysis"]).toContain(after.phase);
    expect(after.graph).toBe(state.graph);
    expect(after.announcement).toContain("left unset");
  });
});

describe("analysis freshness", () => {
  it("accepts only the pending token with a matching key, replacing every result field atomically", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("analysis-pending") });
    const analysis = fixtureResult(harness);
    const pending = harness.getState();
    expect(pending.pendingAnalysis).not.toBeNull();

    const wrongToken = appReducer(pending, { type: "ANALYSIS_COMPLETED", token: 99, result: analysis });
    expect(wrongToken).toBe(pending);
    for (const key of [
      { ...analysis.key, scenarioRevision: 2 },
      { ...analysis.key, stressRevision: 1 },
      { ...analysis.key, originId: IDS.via },
      { ...analysis.key, destinationId: null },
    ]) {
      const mismatched = appReducer(pending, {
        type: "ANALYSIS_COMPLETED",
        token: pending.pendingAnalysis?.requestToken ?? 0,
        result: { ...analysis, key },
      });
      expect(mismatched).toBe(pending);
    }

    const accepted = appReducer(pending, {
      type: "ANALYSIS_COMPLETED",
      token: pending.pendingAnalysis?.requestToken ?? 0,
      result: analysis,
    });
    expect(accepted.phase).toBe("ready");
    expect(accepted.pendingAnalysis).toBeNull();
    expect(accepted.analysisKey).toBe(analysis.key);
    expect(accepted.ranking).toBe(analysis.ranking.rows);
    expect(accepted.baselineRoute).toBe(analysis.baselineRoute);
    expect(accepted.floodSafeRoute).toBe(analysis.floodSafeRoute);
    expect(accepted.floodLine.candidates).toBe(analysis.chokepoints);
    expect(accepted.floodLine.impacts).toBe(analysis.impacts);
    expect(accepted.floodLine.pending).toBe(false);
    harness.dispose();
  });

  it("rejects a result whose stress revision was superseded while it was in flight", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("analysis-pending") });
    const analysis = fixtureResult(harness);
    const token = harness.getState().pendingAnalysis?.requestToken ?? 0;
    const closed = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    expect(closed.pendingAnalysis).toBeNull();
    const late = appReducer(closed, { type: "ANALYSIS_COMPLETED", token, result: analysis });
    expect(late).toBe(closed);
    expect(late.floodLine.candidates).toBeNull();
    harness.dispose();
  });

  it("keeps the last KPIs and ranking, withdraws everything else, and records the key on a failed analysis", async () => {
    const harness = await analyzedHarness();
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const before = harness.getState();
    const key = { scenarioRevision: 1, stressRevision: 1, originId: IDS.origin, destinationId: IDS.destination };
    const started = appReducer(before, { type: "ANALYSIS_STARTED", requestToken: 7, key });
    expect(started.pendingAnalysis).toEqual({ requestToken: 7, ...key });

    const mismatch = appReducer(started, { type: "ANALYSIS_FAILED", token: 7, key: { ...key, stressRevision: 0 }, error: { message: "x" } });
    expect(mismatch).toBe(started);

    const failed = appReducer(started, { type: "ANALYSIS_FAILED", token: 7, key, error: { message: "boom" } });
    expect(failed.failedAnalysisKey).toEqual(key);
    expect(failed.error).toMatchObject({ kind: "analysis", code: "ANALYSIS_FAILED" });
    expect(failed.kpis).toBe(before.kpis);
    expect(failed.ranking).toBe(before.ranking);
    expect(failed.baselineRoute).toBeNull();
    expect(failed.floodLine.candidates).toBeNull();
    expect(failed.floodLine.pending).toBe(false);
    harness.dispose();
  });

  it("reschedules analysis when endpoints change and change back before a result arrives", async () => {
    const harness = await analyzedHarness();
    const moved = harness.dispatch({ type: "SELECT_DESTINATION", intersectionId: IDS.detour });
    expect(moved.phase).toBe("analysis");
    const back = harness.dispatch({ type: "SELECT_DESTINATION", intersectionId: IDS.destination });
    expect(back.baselineRoute).toBeNull();
    // The accepted key matches again but the bundle was withdrawn, so analysis is still outstanding.
    expect(back.phase).toBe("analysis");
    harness.dispose();
  });

  it("ignores FloodLine and analysis actions before the graph is ready", () => {
    const booting = createInitialAppState();
    const actions: readonly AppAction[] = [
      { type: "FLOODLINE_SELECT_STAGE", stage: "stress" },
      { type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: 1 },
      { type: "FLOODLINE_RESTORE_ALL" },
      { type: "FLOODLINE_RESET_DEMO" },
      { type: "FLOODLINE_SET_INTENT_TEXT", text: "x" },
      { type: "FLOODLINE_APPLY_INTENT", response: response() },
    ];
    for (const action of actions) expect(appReducer(booting, action)).toBe(booting);
  });
});

describe("local selection", () => {
  it("selects a candidate only from the accepted result and never starts analysis or changes a revision", async () => {
    const harness = await analyzedHarness();
    const before = harness.getState();
    const selected = harness.dispatch({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId: IDS.origin });
    expect(selected.floodLine.selectedCandidateId).toBe(IDS.origin);
    expect(selected.scenario).toBe(before.scenario);
    expect(selected.floodLine.stress).toBe(before.floodLine.stress);
    expect(selected.phase).toBe("ready");
    expect(selected.pendingAnalysis).toBeNull();
    expect(selected.floodLine.candidates).toBe(before.floodLine.candidates);

    const unknown = harness.dispatch({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId: IDS.isolated });
    expect(unknown.floodLine.selectedCandidateId).toBe(IDS.origin);
    expect(unknown.floodLine.error?.code).toBe("CANDIDATE_UNAVAILABLE");
    expect(harness.dispatch({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId: null }).floodLine.selectedCandidateId).toBeNull();
    harness.dispose();
  });

  it("selects a gauge locally with one shared detail model and no revision or result change", async () => {
    const harness = await analyzedHarness();
    const before = harness.getState();
    const selected = harness.dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: IDS.gaugeHwmId, source: "map" });
    expect(selected.floodLine.selectedGaugeId).toBe(IDS.gaugeHwmId);
    expect(selected.floodLine.selectedGaugeDetail).toMatchObject({
      gaugeId: IDS.gaugeHwmId,
      linkedIntersectionId: IDS.flooded,
      rank: 1,
      scenarioStatus: "flooded",
      disabled: false,
      selected: true,
      coordinatesAvailable: true,
    });
    for (const field of ["scenario", "kpis", "ranking", "baselineRoute", "analysisKey", "pendingAnalysis"] as const) {
      expect(selected[field]).toBe(before[field]);
    }
    expect(selected.floodLine.stress).toBe(before.floodLine.stress);
    expect(selected.floodLine.candidates).toBe(before.floodLine.candidates);
    expect(selected.phase).toBe("ready");
    expect(harness.dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: IDS.gaugeHwmId, source: "keyboard" })).toBe(selected);

    // The detail's disabled flag follows an accepted closure of the linked intersection.
    const closed = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.flooded });
    expect(closed.floodLine.selectedGaugeDetail?.disabled).toBe(true);

    const missing = harness.dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: 4242, source: "ranking" });
    expect(missing.floodLine.selectedGaugeId).toBe(IDS.gaugeHwmId);
    expect(missing.floodLine.error?.code).toBe("GAUGE_UNAVAILABLE");
    harness.dispose();
  });

  it("clears the gauge selection with an unavailable announcement when a new result drops the row", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("analysis-pending") });
    harness.dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: IDS.gaugeHwmId, source: "ranking" });
    // No ranking yet, so the selection is refused until results arrive.
    expect(harness.getState().floodLine.selectedGaugeId).toBeNull();
    const analysis = fixtureResult(harness);
    const token = harness.getState().pendingAnalysis?.requestToken ?? 0;
    harness.dispatch({ type: "ANALYSIS_COMPLETED", token, result: analysis });
    harness.dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: IDS.gaugeHwmId, source: "ranking" });
    expect(harness.getState().floodLine.selectedGaugeId).toBe(IDS.gaugeHwmId);

    const closed = harness.dispatch({ type: "SET_SEVERITY", severity: 10 });
    const key = { scenarioRevision: closed.scenario?.revision ?? 0, stressRevision: 0, originId: IDS.origin, destinationId: IDS.destination };
    const started = harness.dispatch({ type: "ANALYSIS_STARTED", requestToken: 5, key });
    expect(started.pendingAnalysis?.requestToken).toBe(5);
    const withoutRow: FloodLineAnalysisResult = {
      ...analysis,
      key,
      chokepoints: { ...analysis.chokepoints, key },
      impacts: { ...analysis.impacts, key },
      ranking: { ...analysis.ranking, scenarioRevision: key.scenarioRevision, rows: [] },
    };
    const done = harness.dispatch({ type: "ANALYSIS_COMPLETED", token: 5, result: withoutRow });
    expect(done.floodLine.selectedGaugeId).toBeNull();
    expect(done.floodLine.selectedGaugeDetail).toBeNull();
    expect(done.announcement).toContain(`Gauge ${IDS.gaugeHwmId} is unavailable in the current ranking`);
    harness.dispose();
  });
});

describe("command text and intent application", () => {
  it("stores command text locally and replaces latestResponse atomically with no history", async () => {
    const harness = await analyzedHarness();
    const typed = harness.dispatch({ type: "FLOODLINE_SET_INTENT_TEXT", text: "status" });
    expect(typed.floodLine.intentText).toBe("status");
    expect(harness.dispatch({ type: "FLOODLINE_SET_INTENT_TEXT", text: "status" })).toBe(typed);

    const first = harness.dispatch({ type: "FLOODLINE_APPLY_INTENT", response: response() });
    expect(first.floodLine.latestResponse).toEqual(response());
    expect(first.floodLine.intentText).toBe("");
    const second = harness.dispatch({
      type: "FLOODLINE_APPLY_INTENT",
      response: response({ commandText: "route", responseText: "Route: none.", intentKind: "route", responseId: "r2" }),
    });
    expect(second.floodLine.latestResponse).toEqual({
      commandText: "route",
      responseText: "Route: none.",
      intentKind: "route",
      responseId: "r2",
    });
    expect(JSON.stringify(second)).not.toContain("r1");
    harness.dispose();
  });

  it("runs a mutation through the same transition as the visible control, then sets latestResponse", async () => {
    const harness = await analyzedHarness();
    const viaButton = appReducer(harness.getState(), { type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const viaCommand = harness.dispatch({
      type: "FLOODLINE_APPLY_INTENT",
      response: response({ commandText: `disable intersection ${IDS.via}`, intentKind: "disable-intersection" }),
      mutation: { kind: "disable-intersection", intersectionId: IDS.via },
    });
    expect(viaCommand.floodLine.stress.disabledIntersectionIds).toEqual(viaButton.floodLine.stress.disabledIntersectionIds);
    expect(viaCommand.floodLine.stress.revision).toBe(viaButton.floodLine.stress.revision);
    expect(viaCommand.announcement).toBe(viaButton.announcement);
    expect(viaCommand.floodLine.latestResponse?.intentKind).toBe("disable-intersection");

    const reset = harness.dispatch({
      type: "FLOODLINE_APPLY_INTENT",
      response: response({ commandText: "reset demo", intentKind: "reset-demo" }),
      mutation: { kind: "reset-demo" },
    });
    expect(reset.floodLine.latestResponse).toBeNull();
    expect(reset.floodLine.stress.disabledIntersectionIds).toEqual([]);
    harness.dispose();
  });
});

// ---------------------------------------------------------------------------
// Task 5.4 extensions
// ---------------------------------------------------------------------------

const FLOODLINE_STATE_KEYS = [
  "candidates",
  "error",
  "impacts",
  "intentText",
  "latestResponse",
  "pending",
  "selectedCandidateId",
  "selectedGaugeDetail",
  "selectedGaugeId",
  "stage",
  "stress",
];

describe("latestResponse sole-field invariant", () => {
  it("keeps exactly one response field, named latestResponse, through every kind of transition", async () => {
    const harness = await analyzedHarness();
    const actions: readonly AppAction[] = [
      { type: "FLOODLINE_SELECT_STAGE", stage: "stress" },
      { type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via },
      { type: "FLOODLINE_SET_INTENT_TEXT", text: "status" },
      { type: "FLOODLINE_APPLY_INTENT", response: response() },
      { type: "FLOODLINE_RESTORE_ALL" },
      { type: "SET_SEVERITY", severity: 20 },
      { type: "FLOODLINE_APPLY_INTENT", response: response({ responseId: "r2" }), mutation: { kind: "reset-demo" } },
    ];
    for (const action of actions) {
      const state = harness.dispatch(action);
      expect(Object.keys(state.floodLine).sort()).toEqual([...FLOODLINE_STATE_KEYS].sort());
      const parallel = [...Object.keys(state), ...Object.keys(state.floodLine)].filter(
        (key) => key !== "latestResponse" && key !== "intentText" && /response|history|transcript|log|command/i.test(key),
      );
      expect(parallel).toEqual([]);
      const latest = state.floodLine.latestResponse;
      expect(latest === null || (!Array.isArray(latest) && typeof latest === "object")).toBe(true);
    }
    harness.dispose();
  });

  it("stores the pair with exactly the four LatestResponse fields", async () => {
    const harness = await analyzedHarness();
    const state = harness.dispatch({ type: "FLOODLINE_APPLY_INTENT", response: response() });
    expect(Object.keys(state.floodLine.latestResponse ?? {}).sort()).toEqual(
      ["commandText", "intentKind", "responseId", "responseText"],
    );
    harness.dispose();
  });
});

describe("stage prerequisites and presentation-only stage changes", () => {
  it("ignores an unknown stage value and a repeated stage by returning the same state", async () => {
    const harness = await analyzedHarness();
    const before = harness.getState();
    expect(harness.dispatch({ type: "FLOODLINE_SELECT_STAGE", stage: "baseline" })).toBe(before);
    expect(harness.dispatch({ type: "FLOODLINE_SELECT_STAGE", stage: "unknown" as never })).toBe(before);
    harness.dispose();
  });

  it("selects any stage before analysis finishes without starting analysis or changing a revision", () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("analysis-pending") });
    const before = harness.getState();
    for (const stage of ["stress", "discover", "decide", "baseline"] as const) {
      const after = harness.dispatch({ type: "FLOODLINE_SELECT_STAGE", stage });
      expect(after.floodLine.stage).toBe(stage);
      expect(after.pendingAnalysis).toBe(before.pendingAnalysis);
      expect(after.scenario).toBe(before.scenario);
      expect(after.floodLine.stress).toBe(before.floodLine.stress);
      expect(after.phase).toBe("analysis");
      expect(after.floodLine.candidates).toBeNull();
    }
    harness.dispose();
  });
});

describe("restore-all versus reset-demo scope", () => {
  it("restore-all keeps a customized scenario, endpoints, stage, gauge selection, and latestResponse; reset-demo clears them", async () => {
    const harness = await analyzedHarness();
    harness.dispatch({ type: "SET_SEVERITY", severity: 30 });
    harness.dispatch({ type: "SELECT_DESTINATION", intersectionId: IDS.detour });
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    harness.dispatch({ type: "FLOODLINE_SELECT_STAGE", stage: "stress" });
    harness.dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: IDS.gaugeHwmId, source: "ranking" });
    harness.dispatch({ type: "FLOODLINE_APPLY_INTENT", response: response() });
    const before = harness.getState();

    const restored = appReducer(before, { type: "FLOODLINE_RESTORE_ALL" });
    expect(restored.scenario).toBe(before.scenario);
    expect(restored.scenario?.input.severity).toBe(30);
    expect([restored.originId, restored.destinationId]).toEqual([IDS.origin, IDS.detour]);
    expect(restored.floodLine.stress.disabledIntersectionIds).toEqual([]);
    expect(restored.floodLine.stage).toBe("stress");
    expect(restored.floodLine.selectedGaugeId).toBe(IDS.gaugeHwmId);
    expect(restored.floodLine.latestResponse).toBe(before.floodLine.latestResponse);
    expect(restored.graph).toBe(before.graph);
    expect(restored.announcement).toContain("The current scenario and endpoints are unchanged");

    const reset = appReducer(before, { type: "FLOODLINE_RESET_DEMO" });
    expect(reset.scenario?.input.severity).toBe(75);
    expect([reset.originId, reset.destinationId]).toEqual([IDS.origin, IDS.destination]);
    expect(reset.floodLine.stage).toBe("baseline");
    expect(reset.floodLine.selectedGaugeId).toBeNull();
    expect(reset.floodLine.latestResponse).toBeNull();
    expect(reset.graph).toBe(before.graph);
    harness.dispose();
  });

  it("clears latestResponse on reset-demo even when nothing else changes, and never keeps a typed reset command", async () => {
    const harness = await analyzedHarness();
    harness.dispatch({ type: "FLOODLINE_APPLY_INTENT", response: response() });
    harness.dispatch({ type: "FLOODLINE_SET_INTENT_TEXT", text: "reset demo" });
    const after = harness.dispatch({ type: "FLOODLINE_RESET_DEMO" });
    expect(after.floodLine.latestResponse).toBeNull();
    expect(after.floodLine.intentText).toBe("");
    expect(after.announcement).toContain("latest response");
    harness.dispose();
  });
});

describe("atomic result replacement", () => {
  it("keeps the earlier KPI comparison base for an endpoint-only recompute and rolls it forward on a revision change", async () => {
    const harness = await analyzedHarness();
    const first = harness.getState();
    expect(first.previousKpis).toBeNull();

    harness.dispatch({ type: "SELECT_DESTINATION", intersectionId: IDS.detour });
    const endpointOnly = await harness.runAnalysis().then(() => harness.getState());
    expect(endpointOnly.previousKpis).toBeNull();
    expect(endpointOnly.analysisKey?.destinationId).toBe(IDS.detour);

    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const afterClosure = await harness.runAnalysis().then(() => harness.getState());
    expect(afterClosure.previousKpis).toBe(endpointOnly.kpis);
    expect(afterClosure.analysisKey?.stressRevision).toBe(1);
    harness.dispose();
  });

  it("replaces every result field together and drops the pending request, failed key, and analysis error", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("current-key-error") });
    const failed = harness.getState();
    expect(failed.failedAnalysisKey).not.toBeNull();
    expect(failed.error?.kind).toBe("analysis");
    const retry = harness.dispatch({ type: "RETRY_ANALYSIS" });
    expect(retry.failedAnalysisKey).toBeNull();
    expect(retry.error).toBeNull();
    harness.dispose();

    const ok = createFloodLineHarness({ fixture: createDeterministicFixture("analysis-pending") });
    const analysis = fixtureResult(ok);
    const token = ok.getState().pendingAnalysis?.requestToken ?? 0;
    const done = ok.dispatch({ type: "ANALYSIS_COMPLETED", token, result: analysis });
    expect(done.pendingAnalysis).toBeNull();
    expect(done.failedAnalysisKey).toBeNull();
    expect(done.error).toBeNull();
    expect(done.kpis).toBe(analysis.kpis.status === "available" ? analysis.kpis.value : null);
    expect(done.diagnosis).toBe(analysis.diagnosis);
    expect(done.lastAnalysisDurationMs).toBe(analysis.durationMs);
    expect(analysisIsOutdated(done)).toBe(false);
    expect(done.analysisKey).toEqual(currentAnalysisKey(done));
    // The same result delivered twice is rejected: the request is no longer pending.
    expect(appReducer(done, { type: "ANALYSIS_COMPLETED", token, result: analysis })).toBe(done);
    ok.dispose();
  });

  it("keeps a selected candidate present in the new result and clears one that is absent", async () => {
    const harness = await analyzedHarness();
    const candidates = harness.getState().floodLine.candidates?.candidates ?? [];
    const candidateId = candidates[0]?.intersectionId;
    expect(candidateId).toBeDefined();
    harness.dispatch({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId: candidateId ?? null });
    // A closure withdraws the bundle and the selection with it.
    expect(harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.isolated }).floodLine.selectedCandidateId).toBeNull();
    await harness.runAnalysis();
    expect(harness.getState().floodLine.selectedCandidateId).toBeNull();

    // Selecting after the new result is accepted works, and a result without the candidate drops it.
    harness.dispatch({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId: candidateId ?? null });
    const state = harness.getState();
    const selected = state.floodLine.selectedCandidateId;
    expect(selected).toBe(candidateId);
    const analysis = fixtureResult(harness);
    const key = state.analysisKey;
    if (key === null) throw new Error("expected an accepted key");
    const nextKey = { ...key, destinationId: IDS.via };
    const moved = harness.dispatch({ type: "SELECT_DESTINATION", intersectionId: IDS.via });
    expect(moved.floodLine.selectedCandidateId).toBeNull();
    const started = harness.dispatch({ type: "ANALYSIS_STARTED", requestToken: 11, key: nextKey });
    expect(started.pendingAnalysis?.requestToken).toBe(11);
    const withoutCandidates: FloodLineAnalysisResult = {
      ...analysis,
      key: nextKey,
      chokepoints: { ...analysis.chokepoints, key: nextKey, candidates: [], status: "empty", reason: "no-articulation-candidates" },
      impacts: { ...analysis.impacts, key: nextKey, impacts: [] },
    };
    const done = harness.dispatch({ type: "ANALYSIS_COMPLETED", token: 11, result: withoutCandidates });
    expect(done.floodLine.selectedCandidateId).toBeNull();
    expect(done.floodLine.candidates).toBe(withoutCandidates.chokepoints);
    harness.dispose();
  });
});

describe("analysis errors", () => {
  it("withholds automatic analysis for a failed key until retry, then re-arms the same key", () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("current-key-error") });
    const failed = harness.getState();
    expect(failed.phase).toBe("ready");
    expect(needsAnalysis(failed)).toBe(false);
    expect(analysisRequest(failed)).toBeNull();
    expect(failed.baselineRoute).toBeNull();
    expect(failed.floodLine.candidates).toBeNull();

    const retried = harness.dispatch({ type: "RETRY_ANALYSIS" });
    expect(retried.phase).toBe("analysis");
    expect(needsAnalysis(retried)).toBe(true);
    expect(analysisRequest(retried)).toMatchObject({ stress: retried.floodLine.stress, originId: IDS.origin, destinationId: IDS.destination });
    // Retry with nothing failed is a no-op.
    const other = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    const settled = other.getState();
    expect(appReducer(settled, { type: "RETRY_ANALYSIS" })).toBe(settled);
    other.dispose();
    harness.dispose();
  });

  it("announces a failure assertively, keeps stale KPIs and ranking, and ignores a failure for a superseded key", async () => {
    const harness = await analyzedHarness();
    const before = harness.getState();
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const key = { scenarioRevision: 1, stressRevision: 1, originId: IDS.origin, destinationId: IDS.destination };
    harness.dispatch({ type: "ANALYSIS_STARTED", requestToken: 3, key });
    // A newer change supersedes the request before the failure arrives.
    const superseded = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.detour });
    expect(superseded.pendingAnalysis).toBeNull();
    const ignored = appReducer(superseded, { type: "ANALYSIS_FAILED", token: 3, key, error: { message: "late" } });
    expect(ignored).toBe(superseded);
    expect(ignored.failedAnalysisKey).toBeNull();

    const current = { ...key, stressRevision: 2 };
    harness.dispatch({ type: "ANALYSIS_STARTED", requestToken: 4, key: current });
    const failed = harness.dispatch({ type: "ANALYSIS_FAILED", token: 4, key: current, error: { message: "boom" } });
    expect(failed.announcementPriority).toBe("assertive");
    expect(failed.announcement).toContain("Analysis failed");
    expect(failed.kpis).toBe(before.kpis);
    expect(failed.ranking).toBe(before.ranking);
    expect(failed.error?.technicalMessage).toBe("boom");

    const dismissed = harness.dispatch({ type: "DISMISS_ERROR" });
    expect(dismissed.error).toBeNull();
    // Dismissing hides the message but does not re-arm analysis for the failed key.
    expect(dismissed.failedAnalysisKey).toEqual(current);
    harness.dispose();
  });

  it("clears the typed FloodLine error when a later accepted change succeeds", async () => {
    const harness = await analyzedHarness();
    const rejected = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: 999_999 });
    expect(rejected.floodLine.error?.code).toBe("UNKNOWN_INTERSECTION");
    const accepted = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    expect(accepted.floodLine.error).toBeNull();
    harness.dispose();
  });
});

describe("analysis flow through the coordinator", () => {
  it("rejects a coordinator-fresh result when a stress change lands before it is delivered, then accepts the rescheduled one", async () => {
    const harness = await analyzedHarness();
    harness.dispatch({ type: "SET_SEVERITY", severity: 40 });
    const pending = harness.runAnalysis();
    // The closure is accepted while the request for stress revision 0 is in flight.
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const outcome = await pending;
    expect(outcome.status).toBe("fresh");
    const afterLate = harness.getState();
    expect(afterLate.analysisKey?.scenarioRevision).toBe(1);
    expect(afterLate.baselineRoute).toBeNull();
    expect(afterLate.floodLine.candidates).toBeNull();
    expect(analysisIsOutdated(afterLate)).toBe(true);

    await harness.runAnalysis();
    const settled = harness.getState();
    expect(settled.analysisKey).toEqual(currentAnalysisKey(settled));
    expect(settled.analysisKey?.stressRevision).toBe(1);
    expect(settled.floodLine.candidates).not.toBeNull();
    harness.dispose();
  });

  it("dispatches nothing for a coordinator-stale outcome and keeps the newest request's result", async () => {
    const harness = await analyzedHarness();
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const first = harness.runAnalysis();
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.detour });
    const second = harness.runAnalysis();
    const [firstOutcome, secondOutcome] = [await first, await second];
    expect(firstOutcome.status).toBe("stale");
    expect(secondOutcome.status).toBe("fresh");
    const state: AppState = harness.getState();
    expect(state.analysisKey?.stressRevision).toBe(2);
    expect(state.floodLine.stress.disabledIntersectionIds).toEqual([IDS.via, IDS.detour].sort((a, b) => a - b));
    expect(state.phase).toBe("ready");
    harness.dispose();
  });
});
