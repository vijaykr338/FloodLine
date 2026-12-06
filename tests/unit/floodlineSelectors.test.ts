/**
 * FloodLine selectors and announcements (task 5.3): view model, disabled options, chokepoint
 * disclosure and quick lists, selected-candidate detail, stale detection, gauge summary, and the
 * grounded snapshot. Task 5.4 extends this coverage.
 *
 * Requirements 1.3-1.6, 2.3-2.6, 8.1-8.8, 10.1-10.10, 13.2-13.5, 15.3-15.6, 16.1-16.5.
 */
import { describe, expect, it } from "vitest";

import { appReducer } from "../../src/app/appReducer";
import { createInitialAppState } from "../../src/app/appState";
import type { AppState } from "../../src/app/appState";
import type { ChokepointCandidate } from "../../src/analysis/chokepointDiscovery";
import type { GaugeRankingRow } from "../../src/analysis/gaugeRanking";
import {
  analysisRetryAnnouncement,
  analysisStaleAnnouncement,
  chokepointUnavailableReason,
  detourPolicyText,
  disclosureText,
  floodLineStatusText,
  floodLineUnavailableAnnouncement,
  gaugeRankingUnavailableReason,
  resultCountText,
  routeImpactText,
  stageStatusText,
} from "../../src/app/announcements";
import {
  CHOKEPOINT_DISCLOSURE_LIMIT,
  chokepointQuickList,
  disabledIntersectionOptions,
  floodLineIsStale,
  floodLineView,
  gaugeSummary,
  groundedStateSnapshot,
  selectedChokepointView,
  statusMessage,
  visibleChokepoints,
} from "../../src/app/selectors";
import {
  FLOODLINE_HARNESS_IDS,
  createDeterministicFixture,
  createFloodLineHarness,
} from "../../src/testFixtures/floodlineHarness";
import type { DeterministicFixtureKind, FloodLineHarness } from "../../src/testFixtures/floodlineHarness";

const IDS = FLOODLINE_HARNESS_IDS;

async function analyzed(kind: DeterministicFixtureKind = "graph-ready"): Promise<FloodLineHarness> {
  const harness = createFloodLineHarness({ fixture: createDeterministicFixture(kind) });
  await harness.runAnalysis();
  return harness;
}

describe("floodLineView", () => {
  it("is unavailable, with every stage disabled and a stated reason, before the graph is ready", () => {
    const view = floodLineView(createInitialAppState());
    expect(view.enabled).toBe(false);
    expect(view.status).toBe("unavailable");
    expect(view.stages.map((stage) => stage.stage)).toEqual(["baseline", "stress", "discover", "decide"]);
    expect(view.stages.every((stage) => stage.disabled && stage.status === "unavailable")).toBe(true);
    expect(view.stages[0]?.selected).toBe(true);
    expect(view.actions.disableIntersection).toBe(false);
    expect(view.disabledReason).toContain("Controls are disabled");
  });

  it("reports pending, then current, with separately labelled revisions", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    const pending = floodLineView(harness.getState());
    expect(pending.status).toBe("pending");
    expect(pending.pending).toBe(true);
    expect(pending.revisionBadge).toEqual({ scenario: "Scenario revision 1", stress: "Stress revision 0" });
    expect(pending.stages.find((stage) => stage.stage === "discover")?.status).toBe("pending");
    expect(pending.stages.find((stage) => stage.stage === "discover")?.disabled).toBe(false);

    await harness.runAnalysis();
    const current = floodLineView(harness.getState());
    expect(current.status).toBe("current");
    expect(current.statusText).toBe("Results are current for scenario revision 1, stress revision 0.");
    expect(current.stages.find((stage) => stage.stage === "baseline")?.status).toBe("current");
    expect(current.stages.find((stage) => stage.stage === "decide")?.status).toBe("complete");
    harness.dispose();
  });

  it("keeps a selected stage visible when its prerequisite is unmet and disables only that stage", async () => {
    const harness = await analyzed("no-articulation-candidate");
    harness.dispatch({ type: "FLOODLINE_SELECT_STAGE", stage: "decide" });
    const view = floodLineView(harness.getState());
    const decide = view.stages.find((stage) => stage.stage === "decide");
    expect(decide).toMatchObject({ selected: true, status: "unavailable", disabled: true });
    expect(decide?.prerequisite).toContain("removing any single intersection");
    expect(view.stages.filter((stage) => stage.disabled).map((stage) => stage.stage)).toEqual(["decide"]);
    // An empty result is an answer for Discover: it carries the explicit reason and is not disabled.
    expect(view.stages.find((stage) => stage.stage === "discover")?.disabled).toBe(false);
    harness.dispose();
  });

  it("marks retained values stale and pending after a scenario change (stale-retained-values fixture)", () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("stale-retained-values") });
    const view = floodLineView(harness.getState());
    expect(view).toMatchObject({ status: "pending", stale: true, scenarioWideStale: true });
    expect(view.shownRevisions).toEqual({ scenarioRevision: 1, stressRevision: 0 });
    expect(view.statusText).toContain("out of date");
    harness.dispose();
  });

  it("marks a failed current key with retry and reload recovery", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("current-key-error") });
    const view = floodLineView(harness.getState());
    expect(view.status).toBe("failed");
    expect(view.failed).toBe(true);
    expect(view.actions.recovery).toEqual(["retry", "reload"]);
    expect(view.actions.retry).toBe(true);
    // Nothing was accepted before the failure, so nothing is retained to be stale.
    expect(view.stale).toBe(false);
    expect(view.statusText).toContain("No metrics are available");
    expect(view.stages.find((stage) => stage.stage === "discover")).toMatchObject({ status: "unavailable", disabled: true });
    const retried = harness.dispatch({ type: "RETRY_ANALYSIS" });
    expect(retried.announcement).toBe(analysisRetryAnnouncement(retried.scenario?.revision ?? 0, 0));
    expect(retried.announcementPriority).toBe("polite");
    harness.dispose();
  });
});

describe("floodLineIsStale", () => {
  it("is false before any result, true when a revision or endpoint moves past the accepted key, false when current", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    expect(floodLineIsStale(harness.getState())).toBe(false);
    await harness.runAnalysis();
    expect(floodLineIsStale(harness.getState())).toBe(false);

    expect(floodLineIsStale(harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via }))).toBe(true);
    await harness.runAnalysis();
    expect(floodLineIsStale(harness.getState())).toBe(false);

    expect(floodLineIsStale(harness.dispatch({ type: "SELECT_DESTINATION", intersectionId: IDS.detour }))).toBe(true);
    harness.dispose();
  });

  it("reports retained KPI values from another revision as stale in the view but not for an endpoint-only change", async () => {
    const harness = await analyzed();
    expect(floodLineView(harness.dispatch({ type: "SELECT_DESTINATION", intersectionId: IDS.detour })).scenarioWideStale).toBe(false);
    const closed = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const view = floodLineView(closed);
    expect(view.scenarioWideStale).toBe(true);
    expect(view.statusText).toContain(analysisStaleAnnouncement({ scenarioRevision: 1, stressRevision: 0 }, { scenarioRevision: 1, stressRevision: 1 }));
    harness.dispose();
  });
});

describe("disabledIntersectionOptions", () => {
  it("lists disabled IDs ascending with disabled text, scenario status, coordinates, and restore names", async () => {
    const harness = await analyzed();
    expect(disabledIntersectionOptions(harness.getState())).toEqual([]);
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.detour });
    const state = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const options = disabledIntersectionOptions(state, state.graph);
    expect(options.map((option) => option.intersectionId)).toEqual([IDS.via, IDS.detour]);
    expect(options[0]).toMatchObject({ disabled: true, statusText: "Disabled", restoreLabel: `Restore intersection ${IDS.via}` });
    expect(options[0]?.coordinateText).toMatch(/^-?\d+\.\d{5}, -?\d+\.\d{5}$/);
    expect(options[0]?.label).toContain("disabled");
    harness.dispose();
  });
});

describe("chokepoint selectors", () => {
  it("discloses candidates in discovery order with a quick list, count text, and no reordering", async () => {
    const harness = await analyzed("no-current-flood-safe-route");
    const state = harness.getState();
    const list = visibleChokepoints(state);
    const source = state.floodLine.candidates?.candidates ?? [];
    expect(list.status).toBe("current");
    expect(list.all.map((item) => item.intersectionId)).toEqual(source.map((candidate) => candidate.intersectionId));
    expect(list.visible).toHaveLength(Math.min(CHOKEPOINT_DISCLOSURE_LIMIT, source.length));
    expect(list.hasMore).toBe(false);
    const quick = chokepointQuickList(state);
    expect(quick.items.length).toBeLessThanOrEqual(3);
    expect(quick.resultCount).toBe(source.length);
    expect(quick.countText).toContain(String(source.length));
    harness.dispose();
  });

  it("states explicit empty reasons and never fabricates a quick-list item", async () => {
    const harness = await analyzed("no-articulation-candidate");
    const list = visibleChokepoints(harness.getState());
    expect(list).toMatchObject({ status: "empty", total: 0, hasMore: false });
    expect(list.reason).toContain("removing any single intersection");
    const quick = chokepointQuickList(harness.getState());
    expect(quick.items).toEqual([]);
    expect(quick.countText).toBe(list.reason);

    const noLcc = createFloodLineHarness({ fixture: createDeterministicFixture("no-active-lcc") });
    await noLcc.runAnalysis();
    expect(visibleChokepoints(noLcc.getState()).reason).toContain("no active largest connected component");
    harness.dispose();
    noLcc.dispose();
  });

  it("withholds the list while analysis is pending and after it fails, each with its own reason", () => {
    const pending = createFloodLineHarness({ fixture: createDeterministicFixture("analysis-pending") });
    expect(visibleChokepoints(pending.getState())).toMatchObject({ status: "pending", total: 0 });
    expect(visibleChokepoints(pending.getState()).reason).toContain("pending");
    const failed = createFloodLineHarness({ fixture: createDeterministicFixture("current-key-error") });
    expect(visibleChokepoints(failed.getState())).toMatchObject({ status: "unavailable", total: 0 });
    expect(visibleChokepoints(failed.getState()).reason).toContain("analysis failed");
    pending.dispose();
    failed.dispose();
  });

  it("builds the selected candidate detail with status, coordinates, impact, and the 500-meter policy", async () => {
    const harness = await analyzed();
    const first = visibleChokepoints(harness.getState()).all[0];
    expect(first).toBeDefined();
    expect(selectedChokepointView(harness.getState())).toBeNull();
    harness.dispatch({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId: first?.intersectionId ?? null });
    const state = harness.getState();
    const detail = selectedChokepointView(state, state.graph);
    expect(detail).toMatchObject({
      intersectionId: first?.intersectionId,
      rank: 1,
      source: "articulation",
      disabled: false,
      disabledText: "Not disabled",
      scenarioRevision: 1,
      stressRevision: 0,
    });
    expect(detail?.scenarioStatus).not.toBe("");
    expect(detail?.coordinateText).toMatch(/\d/);
    expect(detail?.detourPolicy).toBe(detourPolicyText());
    expect(detail?.detourPolicy).toContain("500 meters");
    expect(detail?.impact?.text).toContain("Hard cut");

    // A closure withdraws the accepted results, so the selection and its detail disappear.
    const closed = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    expect(selectedChokepointView(closed)).toBeNull();
    harness.dispose();
  });
});

describe("gaugeSummary", () => {
  it("keeps every ranking row, lists the top rows, and flags retained rows stale", async () => {
    const harness = await analyzed();
    const current = gaugeSummary(harness.getState());
    expect(current.status).toBe("current");
    expect(current.rows).toBe(harness.getState().ranking);
    expect(current.totalRows).toBe(harness.getState().ranking.length);
    expect(current.topThree.length).toBeLessThanOrEqual(3);
    expect(current.topThree[0]?.label).toContain(`gauge ${IDS.gaugeHwmId}`);

    const stale = gaugeSummary(harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via }));
    expect(stale.status).toBe("stale");
    expect(stale.stale).toBe(true);
    expect(stale.rows).toBe(current.rows);
    harness.dispose();
  });

  it("states why there is no ranking instead of inventing rows", () => {
    expect(gaugeSummary(createInitialAppState())).toMatchObject({ status: "unavailable", totalRows: 0, topThree: [] });
    const pending = createFloodLineHarness({ fixture: createDeterministicFixture("analysis-pending") });
    expect(gaugeSummary(pending.getState()).reason).toContain("pending");
    pending.dispose();
  });
});

describe("groundedStateSnapshot", () => {
  it("is unavailable, with no IDs and explicit reasons, before the graph is ready", () => {
    const snapshot = groundedStateSnapshot(createInitialAppState(), null);
    expect(snapshot.available).toBe(false);
    expect(snapshot.unavailableReason).toContain("Controls are disabled");
    expect(snapshot.validIntersectionIds).toEqual([]);
    expect(snapshot.chokepoints.status).toBe("unavailable");
  });

  it("is plain serializable data with the valid intersection IDs, shared per session, and deterministic", async () => {
    const harness = await analyzed();
    const state = harness.getState();
    const first = groundedStateSnapshot(state, state.graph);
    const second = groundedStateSnapshot(state, state.graph);
    expect(first.validIntersectionIds).toBe(second.validIntersectionIds);
    expect(first.validIntersectionIds).toEqual(
      [...(state.graph?.indexes.intersectionById.keys() ?? [])].sort((a, b) => a - b),
    );
    expect(JSON.parse(JSON.stringify(first))).toEqual(JSON.parse(JSON.stringify(second)));
    expect(first).toMatchObject({
      available: true,
      status: "current",
      stage: "baseline",
      scenarioRevision: 1,
      stressRevision: 0,
      originId: state.originId,
      destinationId: state.destinationId,
      disabledIntersectionIds: [],
      kpis: { status: "available" },
      floodSafeRoute: { status: "found" },
    });
    harness.dispose();
  });

  it("reports retained KPIs as stale and withheld routes as pending after a closure", async () => {
    const harness = await analyzed();
    const closed = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const snapshot = groundedStateSnapshot(closed, closed.graph);
    expect(snapshot).toMatchObject({
      status: "pending",
      stale: true,
      stressRevision: 1,
      disabledIntersectionIds: [IDS.via],
      kpis: { status: "stale" },
      floodSafeRoute: { status: "pending" },
      diagnosis: { status: "pending" },
      chokepoints: { status: "pending", total: 0 },
    });
    expect(snapshot.shownRevisions).toEqual({ scenarioRevision: 1, stressRevision: 0 });
    harness.dispose();
  });

  it("names a no-route result and its reason", async () => {
    const harness = await analyzed("no-current-flood-safe-route");
    const snapshot = groundedStateSnapshot(harness.getState());
    expect(snapshot.floodSafeRoute).toEqual({ status: "no-route", reason: "no-route" });
    expect(snapshot.diagnosis.status).toBe("available");
    harness.dispose();
  });
});

describe("announcements", () => {
  it("states the reset scope including the latest response, and the unavailable text", async () => {
    const harness = await analyzed();
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const reset = harness.dispatch({ type: "FLOODLINE_RESET_DEMO" });
    expect(reset.announcement).toContain("the latest response");
    expect(reset.announcement).toContain("returned to Baseline");
    expect(floodLineUnavailableAnnouncement("Reload the page.")).toBe("FloodLine is unavailable. Reload the page.");
    const empty = appReducer(reset, { type: "FLOODLINE_RESTORE_ALL" });
    expect(empty.announcement).toBe("Restore all: no disabled intersections were present. Nothing changed.");
    harness.dispose();
  });
});

// ---------------------------------------------------------------------------
// Task 5.4 extensions
// ---------------------------------------------------------------------------

/** The analyzed state with `count` synthetic candidates (IDs 7000...) replacing the accepted discovery list. */
function withCandidates(state: AppState, count: number): AppState {
  const result = state.floodLine.candidates;
  if (result === null) throw new Error("expected accepted chokepoint results");
  const candidates: ChokepointCandidate[] = Array.from({ length: count }, (_, index) => ({
    intersectionId: 7000 + index,
    lccSize: 100,
    detachedCount: count - index,
    detachedPercentage: count - index,
    rankKey: [-(count - index), 7000 + index] as const,
    scenarioRevision: result.key.scenarioRevision,
    stressRevision: result.key.stressRevision,
  }));
  return {
    ...state,
    floodLine: { ...state.floodLine, candidates: { ...result, candidates, status: "available", reason: null } },
  };
}

/** The analyzed state with `count` ranking rows in rank order. */
function withRanking(state: AppState, count: number): AppState {
  const template = state.ranking[0];
  if (template === undefined) throw new Error("expected a ranking row");
  const ranking: GaugeRankingRow[] = Array.from({ length: count }, (_, index) => ({
    ...template,
    rank: index + 1,
    hwm_id: 500 + index,
    floodedRoadLengthM: 1000 - index,
  }));
  return { ...state, ranking };
}

describe("candidate disclosure: first ten and all candidates", () => {
  it("shows every candidate without a disclosure toggle at exactly ten", async () => {
    const harness = await analyzed();
    const list = visibleChokepoints(withCandidates(harness.getState(), CHOKEPOINT_DISCLOSURE_LIMIT));
    expect(list.total).toBe(10);
    expect(list.visible).toHaveLength(10);
    expect(list.all).toHaveLength(10);
    expect(list).toMatchObject({ hasMore: false, hiddenCount: 0 });
    expect(list.disclosureText).toBe("Showing all 10 chokepoint candidates.");
    harness.dispose();
  });

  it("shows the first ten and keeps the complete ordered list when more than ten exist", async () => {
    const harness = await analyzed();
    const state = withCandidates(harness.getState(), 12);
    const list = visibleChokepoints(state);
    expect(list.status).toBe("current");
    expect(list.total).toBe(12);
    expect(list.visible.map((item) => item.intersectionId)).toEqual(list.all.slice(0, 10).map((item) => item.intersectionId));
    expect(list.all.map((item) => item.intersectionId)).toEqual(Array.from({ length: 12 }, (_, index) => 7000 + index));
    expect(list.all.map((item) => item.rank)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    expect(list).toMatchObject({ hasMore: true, hiddenCount: 2 });
    expect(list.disclosureText).toContain("Showing the first 10 of 12 chokepoint candidates.");
    expect(list.disclosureText).toContain("Show all 12");

    const eleven = visibleChokepoints(withCandidates(harness.getState(), 11));
    expect(eleven).toMatchObject({ hasMore: true, hiddenCount: 1 });
    harness.dispose();
  });

  it("keeps the quick list at three, counts the full list, and bounds the grounded snapshot at ten", async () => {
    const harness = await analyzed();
    const state = withCandidates(harness.getState(), 12);
    const quick = chokepointQuickList(state);
    expect(quick.items.map((item) => item.intersectionId)).toEqual([7000, 7001, 7002]);
    expect(quick).toMatchObject({ resultCount: 12, hasMore: true });
    expect(quick.countText).toBe("Top 3 of 12 chokepoint candidates.");

    const snapshot = groundedStateSnapshot(state);
    expect(snapshot.chokepoints.total).toBe(12);
    expect(snapshot.chokepoints.items).toHaveLength(10);
    expect(snapshot.chokepoints.items[0]).toMatchObject({ intersectionId: 7000, rank: 1, coordinatesAvailable: false });
    harness.dispose();
  });

  it("selects a candidate that is outside the first ten and marks it selected in the complete list only", async () => {
    const harness = await analyzed();
    const state = appReducer(withCandidates(harness.getState(), 12), { type: "FLOODLINE_SELECT_CANDIDATE", intersectionId: 7011 });
    expect(state.floodLine.selectedCandidateId).toBe(7011);
    const list = visibleChokepoints(state);
    expect(list.selectedCandidateId).toBe(7011);
    expect(list.visible.some((item) => item.selected)).toBe(false);
    expect(list.all.filter((item) => item.selected).map((item) => item.intersectionId)).toEqual([7011]);
    expect(selectedChokepointView(state)).toMatchObject({ intersectionId: 7011, rank: 12, source: "articulation", coordinateText: "coordinates unavailable" });
    harness.dispose();
  });
});

describe("gauge summaries with many rows", () => {
  it("lists the top three, keeps every row, and reports the count and selected row", async () => {
    const harness = await analyzed();
    const state = appReducer(withRanking(harness.getState(), 5), { type: "FLOODLINE_SELECT_GAUGE", gaugeId: 503, source: "ranking" });
    const summary = gaugeSummary(state);
    expect(summary.status).toBe("current");
    expect(summary.totalRows).toBe(5);
    expect(summary.rows).toBe(state.ranking);
    expect(summary.topThree.map((item) => item.gaugeId)).toEqual([500, 501, 502]);
    expect(summary.topThree.map((item) => item.rank)).toEqual([1, 2, 3]);
    expect(summary.countText).toBe("Top 3 of 5 ranked gauges.");
    expect(summary.selectedGaugeId).toBe(503);
    // Selected gauge 503 is outside the top three: no summary item claims selection.
    expect(summary.topThree.some((item) => item.selected)).toBe(false);
    expect(summary.selectedGaugeDetail).toMatchObject({ gaugeId: 503, rank: 4 });
    harness.dispose();
  });

  it("states a count without truncation wording for three or fewer rows", async () => {
    const harness = await analyzed();
    expect(gaugeSummary(withRanking(harness.getState(), 2)).countText).toBe("2 ranked gauges.");
    expect(gaugeSummary(withRanking(harness.getState(), 3)).countText).toBe("3 ranked gauges.");
    harness.dispose();
  });

  it("explains an empty ranking for the failed, pending, and empty cases", async () => {
    const failed = createFloodLineHarness({ fixture: createDeterministicFixture("current-key-error") });
    expect(gaugeSummary(failed.getState()).reason).toContain("analysis failed");
    const harness = await analyzed();
    const empty = gaugeSummary({ ...harness.getState(), ranking: [] });
    expect(empty).toMatchObject({ status: "unavailable", totalRows: 0, reason: gaugeRankingUnavailableReason("empty", { scenarioRevision: 1, stressRevision: 0 }) });
    failed.dispose();
    harness.dispose();
  });
});

describe("stale markers and failure status", () => {
  it("keeps retained values visible and marked out of date when the current key fails", async () => {
    const harness = await analyzed();
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const key = { scenarioRevision: 1, stressRevision: 1, originId: IDS.origin, destinationId: IDS.destination };
    harness.dispatch({ type: "ANALYSIS_STARTED", requestToken: 9, key });
    const failed = harness.dispatch({ type: "ANALYSIS_FAILED", token: 9, key, error: { message: "boom" } });

    const view = floodLineView(failed);
    expect(view).toMatchObject({ status: "failed", failed: true, stale: true, scenarioWideStale: true, pending: false });
    expect(view.statusText).toContain("Showing the last valid metrics, marked out of date.");
    expect(view.statusText).toContain(analysisStaleAnnouncement({ scenarioRevision: 1, stressRevision: 0 }, { scenarioRevision: 1, stressRevision: 1 }));
    expect(view.actions.recovery).toEqual(["retry", "reload"]);
    expect(gaugeSummary(failed)).toMatchObject({ status: "stale", stale: true });
    expect(groundedStateSnapshot(failed)).toMatchObject({
      failed: true,
      stale: true,
      kpis: { status: "stale" },
      floodSafeRoute: { status: "pending" },
      chokepoints: { status: "unavailable", total: 0 },
    });
    expect(visibleChokepoints(failed).reason).toContain("analysis failed");
    expect(floodLineIsStale(failed)).toBe(true);

    const retried = harness.dispatch({ type: "RETRY_ANALYSIS" });
    expect(floodLineView(retried)).toMatchObject({ status: "pending", failed: false, stale: true });
    harness.dispose();
  });

  it("removes every stale marker once the matching result is accepted", async () => {
    const harness = await analyzed();
    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    expect(floodLineView(harness.getState())).toMatchObject({ stale: true, scenarioWideStale: true });
    await harness.runAnalysis();
    const state = harness.getState();
    expect(floodLineView(state)).toMatchObject({ status: "current", stale: false, scenarioWideStale: false, pending: false });
    expect(gaugeSummary(state).status).toBe("current");
    expect(groundedStateSnapshot(state).kpis.status).toBe("available");
    harness.dispose();
  });
});

describe("stage prerequisites", () => {
  it("marks the selected stage current, the others complete, and moves the marker with the selection", async () => {
    const harness = await analyzed();
    const statuses = () => Object.fromEntries(floodLineView(harness.getState()).stages.map((stage) => [stage.stage, stage.status]));
    expect(statuses()).toEqual({ baseline: "current", stress: "complete", discover: "complete", decide: "complete" });
    harness.dispatch({ type: "FLOODLINE_SELECT_STAGE", stage: "decide" });
    expect(statuses()).toEqual({ baseline: "complete", stress: "complete", discover: "complete", decide: "current" });
    expect(floodLineView(harness.getState()).stages.filter((stage) => stage.selected).map((stage) => stage.stage)).toEqual(["decide"]);
    harness.dispose();
  });

  it("states a pending prerequisite for Discover and Decide while analysis runs, and a failure reason after it fails", () => {
    const pending = createFloodLineHarness({ fixture: createDeterministicFixture("analysis-pending") });
    const pendingStages = floodLineView(pending.getState()).stages;
    expect(pendingStages.find((stage) => stage.stage === "decide")).toMatchObject({ status: "pending", disabled: false });
    expect(pendingStages.find((stage) => stage.stage === "decide")?.prerequisite).toContain("pending");

    const failed = createFloodLineHarness({ fixture: createDeterministicFixture("current-key-error") });
    const decide = floodLineView(failed.getState()).stages.find((stage) => stage.stage === "decide");
    expect(decide).toMatchObject({ status: "unavailable", disabled: true });
    expect(decide?.prerequisite).toContain("No chokepoint candidate is available to inspect.");
    expect(decide?.prerequisite).toContain("analysis failed");
    expect(decide?.text).toBe(stageStatusText("decide", "unavailable", decide?.prerequisite ?? null));
    // Baseline and Stress never depend on analysis results.
    const stress = floodLineView(failed.getState()).stages.find((stage) => stage.stage === "stress");
    expect(stress).toMatchObject({ status: "complete", disabled: false, prerequisite: null });
    pending.dispose();
    failed.dispose();
  });

  it("disables every control action when the graph is unavailable and enables them when ready", async () => {
    const ready = await analyzed();
    expect(floodLineView(ready.getState()).actions).toMatchObject({
      selectStage: true,
      disableIntersection: true,
      restoreAll: false,
      resetDemo: true,
      selectCandidate: true,
      selectGauge: true,
      applyIntent: true,
      retry: false,
    });
    const closed = ready.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    expect(floodLineView(closed).actions).toMatchObject({ restoreIntersection: true, restoreAll: true, selectCandidate: false });
    const unavailable = floodLineView(createInitialAppState()).actions;
    expect(Object.entries(unavailable).filter(([, value]) => value === true)).toEqual([]);
    ready.dispose();
  });
});

describe("disabled options without a graph session", () => {
  it("keeps the row and says coordinates unavailable when the intersection cannot be resolved", async () => {
    const harness = await analyzed();
    const state = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    const [option] = disabledIntersectionOptions(state, null);
    expect(option).toMatchObject({
      intersectionId: IDS.via,
      coordinateText: "coordinates unavailable",
      coordinatesAvailable: false,
      statusText: "Disabled",
    });
    expect(option?.label).toContain("coordinates unavailable");
    harness.dispose();
  });
});

describe("announcement priority", () => {
  it("announces rejected input and failed analysis assertively, and every accepted or advisory change politely", async () => {
    const harness = await analyzed();
    const priority = (action: Parameters<FloodLineHarness["dispatch"]>[0]) => {
      harness.dispatch(action);
      return statusMessage(harness.getState()).priority;
    };

    // Rejected input is assertive.
    expect(priority({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: 999_999 })).toBe("assertive");
    expect(priority({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: "7" })).toBe("assertive");
    expect(priority({ type: "SET_SEVERITY", severity: 1000 })).toBe("assertive");
    expect(priority({ type: "SELECT_ORIGIN", intersectionId: 999_999 })).toBe("assertive");

    // Accepted changes, no-ops, selection, and restore/reset notices are polite.
    expect(priority({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via })).toBe("polite");
    expect(priority({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via })).toBe("polite");
    expect(priority({ type: "FLOODLINE_RESTORE_INTERSECTION", intersectionId: IDS.detour })).toBe("polite");
    expect(priority({ type: "FLOODLINE_SELECT_STAGE", stage: "stress" })).toBe("polite");
    expect(priority({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId: IDS.isolated })).toBe("polite");
    expect(priority({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: 4242, source: "map" })).toBe("polite");
    expect(priority({ type: "FLOODLINE_RESTORE_ALL" })).toBe("polite");
    expect(priority({ type: "FLOODLINE_RESTORE_ALL" })).toBe("polite");
    expect(priority({ type: "FLOODLINE_RESET_DEMO" })).toBe("polite");

    // A failed analysis for the current key is assertive.
    const current = harness.getState();
    const key = { scenarioRevision: current.scenario?.revision ?? 0, stressRevision: current.floodLine.stress.revision, originId: IDS.origin, destinationId: IDS.destination };
    harness.dispatch({ type: "ANALYSIS_STARTED", requestToken: 21, key });
    expect(priority({ type: "ANALYSIS_FAILED", token: 21, key, error: { message: "boom" } })).toBe("assertive");
    // Retry returns to a polite pending notice.
    expect(priority({ type: "RETRY_ANALYSIS" })).toBe("polite");
    // An explicit ANNOUNCE keeps the priority it asks for and defaults to polite.
    expect(priority({ type: "ANNOUNCE", message: "x", priority: "assertive" })).toBe("assertive");
    expect(priority({ type: "ANNOUNCE", message: "y" })).toBe("polite");
    harness.dispose();
  });

  it("advances the announcement id for a repeated identical message so the live region speaks it again", async () => {
    const harness = await analyzed();
    const first = harness.dispatch({ type: "FLOODLINE_RESTORE_ALL" });
    const second = harness.dispatch({ type: "FLOODLINE_RESTORE_ALL" });
    expect(second.announcement).toBe(first.announcement);
    expect(second.announcementId).toBe(first.announcementId + 1);
    expect(statusMessage(second)).toEqual({ message: second.announcement, id: second.announcementId, priority: "polite" });
    harness.dispose();
  });

  it("prefers the newest announcement: a later action replaces an earlier assertive message", async () => {
    const harness = await analyzed();
    const rejected = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: 999_999 });
    expect(rejected.announcementPriority).toBe("assertive");
    expect(rejected.announcement).toContain("is not in the audited graph");
    const accepted = harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: IDS.via });
    expect(accepted.announcementPriority).toBe("polite");
    expect(accepted.announcement).toContain("stress revision 1 is pending");
    expect(accepted.announcementId).toBeGreaterThan(rejected.announcementId);
    harness.dispose();
  });
});

describe("announcement text builders", () => {
  const revisions = { scenarioRevision: 3, stressRevision: 2 };

  it("labels both revisions separately for every overall status", () => {
    expect(floodLineStatusText("current", revisions, revisions)).toBe("Results are current for scenario revision 3, stress revision 2.");
    expect(floodLineStatusText("pending", revisions, null)).toBe("Analysis for scenario revision 3, stress revision 2 is pending.");
    expect(floodLineStatusText("pending", revisions, { scenarioRevision: 3, stressRevision: 1 })).toContain("out of date");
    expect(floodLineStatusText("failed", revisions, null)).toContain("No metrics are available.");
    expect(floodLineStatusText("unavailable", null, null)).toContain("unavailable until the graph has loaded");
  });

  it("gives every absent chokepoint list and gauge ranking its own explicit reason", () => {
    const kinds = ["controls-disabled", "pending", "failed", "no-active-lcc", "no-articulation-candidates"] as const;
    const reasons = kinds.map((kind) => chokepointUnavailableReason(kind, revisions));
    expect(new Set(reasons).size).toBe(kinds.length);
    expect(reasons[1]).toContain("scenario revision 3, stress revision 2");
    const gaugeKinds = ["controls-disabled", "pending", "failed", "empty"] as const;
    expect(new Set(gaugeKinds.map((kind) => gaugeRankingUnavailableReason(kind, revisions))).size).toBe(gaugeKinds.length);
  });

  it("words counts and disclosure for none, all, and truncated lists", () => {
    expect(resultCountText(0, 0, "chokepoint candidate")).toBe("No chokepoint candidates.");
    expect(resultCountText(1, 1, "chokepoint candidate")).toBe("1 chokepoint candidate.");
    expect(resultCountText(3, 12, "chokepoint candidate")).toBe("Top 3 of 12 chokepoint candidates.");
    expect(disclosureText(10, 10, "chokepoint candidate")).toBe("Showing all 10 chokepoint candidates.");
    expect(disclosureText(10, 12, "chokepoint candidate")).toContain("first 10 of 12");
  });

  it("states every route-impact label in words with measured values and never by color", () => {
    const base = { distanceDeltaM: null, detachedCount: 0, detachedPercentage: 0 } as const;
    expect(routeImpactText({ ...base, label: "hard_cut" })).toContain("Hard cut");
    expect(routeImpactText({ ...base, label: "detour", distanceDeltaM: 1630 })).toBe(
      "Detour: closing this intersection adds 1,630 meters to the flood-safe route.",
    );
    expect(routeImpactText({ ...base, label: "detour" })).toContain("lengthens");
    expect(routeImpactText({ ...base, label: "network_bridge", detachedCount: 1, detachedPercentage: 12.5 })).toContain("detaches 1 intersection (12.5 percent)");
    expect(routeImpactText({ ...base, label: "no-significant-route-impact" })).toContain("No significant route impact");
    expect(routeImpactText({ ...base, label: "unavailable" })).toContain("there is no current flood-safe route");
    expect(routeImpactText(null)).toContain("unavailable");
  });
});
