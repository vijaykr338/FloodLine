/**
 * Property 15 (floodline-stress-testing, task 1.5): injecting any declared
 * `DeterministicFixture` through `createFloodLineHarness` reproduces the
 * revisions, endpoints, typed status, empty reason, announcement, recovery
 * action, and bounded presentation the fixture declares. No timer, network
 * call, map render, or graph mutation is involved: injection is synchronous,
 * the executor is not called during injection, and every later run settles
 * through microtasks only (the pending fixture settles after `releasePending`).
 *
 * **Validates: Requirements 8.5, 12.9, 13.3, 13.5, 14.10, 18.10, 18.11**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { AppState } from "../../src/app/appState";
import {
  createDeterministicFixture,
  createFloodLineHarness,
  DETERMINISTIC_FIXTURE_KINDS,
  FIXTURE_CURRENT_KEY_ERROR_DETAIL,
  FIXTURE_PENDING_TOKEN,
  FIXTURE_PHASE_TIMINGS,
  FIXTURE_READY_SCENARIO_REVISION,
  FIXTURE_STALE_SEVERITY,
  FIXTURE_STRESS_REVISION,
  FLOODLINE_HARNESS_IDS,
} from "../../src/testFixtures/floodlineHarness";
import type {
  AnalysisExecutorKind,
  DeterministicFixture,
  DeterministicFixtureKind,
  FloodLineHarness,
} from "../../src/testFixtures/floodlineHarness";
import { floodlinePropertyComment, floodlinePropertyConfig } from "./propertyTestHelpers";

/** Upper bound for one announcement; fixtures declare short, single-line status text. */
const MAX_ANNOUNCEMENT_LENGTH = 400;
/** Design: the preflight DTO and the quick list present at most ten candidates. */
const MAX_PRESENTED_CANDIDATES = 10;
const RECOVERY_ACTIONS = ["retry", "reload", "restore-all", "reset-demo"] as const;

const EXPECTED_RECOVERY: Readonly<Record<DeterministicFixtureKind, readonly string[]>> = {
  "graph-unavailable": ["reload"],
  "graph-ready": [],
  "analysis-pending": [],
  "stale-retained-values": [],
  "current-key-error": ["retry", "reload"],
  "no-current-flood-safe-route": ["restore-all", "reset-demo"],
  "no-active-lcc": ["restore-all", "reset-demo"],
  "no-articulation-candidate": [],
};

const EXPECTED_REASON: Readonly<Record<DeterministicFixtureKind, string | null>> = {
  "graph-unavailable": "GRAPH_ASSET_FETCH_FAILED",
  "graph-ready": null,
  "analysis-pending": null,
  "stale-retained-values": null,
  "current-key-error": "ANALYSIS_FAILED",
  "no-current-flood-safe-route": "no-current-flood-safe-route",
  "no-active-lcc": "no-active-lcc",
  "no-articulation-candidate": "no-articulation-candidates",
};

interface Injection {
  readonly kind: DeterministicFixtureKind;
  readonly executorKind: AnalysisExecutorKind;
  /** Extra identical injections to compare, so reproduction is checked, not just one build. */
  readonly repeats: number;
}

const injectionArbitrary: fc.Arbitrary<Injection> = fc.record({
  kind: fc.constantFrom(...DETERMINISTIC_FIXTURE_KINDS),
  executorKind: fc.constantFrom<AnalysisExecutorKind>("synchronous", "worker"),
  repeats: fc.integer({ min: 0, max: 1 }),
});

/** Microtask-only flush: no timer, so a held executor stays held. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function assertBoundedPresentation(fixture: DeterministicFixture, state: AppState): void {
  expect(state.announcement.length).toBeGreaterThan(0);
  expect(state.announcement.length).toBeLessThanOrEqual(MAX_ANNOUNCEMENT_LENGTH);
  expect(state.announcement).not.toMatch(/[\r\n]/);
  expect(fixture.expectedAnnouncement.length).toBeLessThanOrEqual(MAX_ANNOUNCEMENT_LENGTH);
  expect(state.ranking.length).toBeLessThanOrEqual(fixture.graphSession?.snapshot.gauges.length ?? 0);

  const analysis = fixture.analysis;
  if (analysis === null) return;
  const { chokepoints, impacts } = analysis;
  expect(chokepoints.candidates.length).toBeLessThanOrEqual(MAX_PRESENTED_CANDIDATES);
  expect(impacts.impacts.length).toBeLessThanOrEqual(chokepoints.candidates.length);
  const candidateIds = new Set(chokepoints.candidates.map((c) => c.intersectionId));
  for (const candidate of chokepoints.candidates) {
    expect(candidate.detachedPercentage).toBeGreaterThanOrEqual(0);
    expect(candidate.detachedPercentage).toBeLessThanOrEqual(100);
    expect(candidate.detachedCount).toBeLessThan(Math.max(1, candidate.lccSize));
    expect(candidate.scenarioRevision).toBe(analysis.key.scenarioRevision);
    expect(candidate.stressRevision).toBe(FIXTURE_STRESS_REVISION);
  }
  for (const impact of impacts.impacts) {
    expect(candidateIds.has(impact.candidateId)).toBe(true);
    expect(impact.key).toEqual(analysis.key);
  }
  expect(analysis.timings).toEqual({ executor: "synchronous", ...FIXTURE_PHASE_TIMINGS });
}

/** Asserts everything a fixture declares, against the state the harness injected. */
function assertDeclaredState(harness: FloodLineHarness): void {
  const { fixture } = harness;
  const state = harness.initialState;
  const kind = fixture.kind;

  // Declaration itself: fixed revisions, endpoints, reason, recovery.
  expect(fixture.stressRevision).toBe(FIXTURE_STRESS_REVISION);
  expect(fixture.expectedReason).toBe(EXPECTED_REASON[kind]);
  expect([...fixture.expectedRecovery]).toEqual(EXPECTED_RECOVERY[kind]);
  for (const action of fixture.expectedRecovery) expect(RECOVERY_ACTIONS).toContain(action);
  expect(fixture.expectedAnnouncement.length).toBeGreaterThan(0);

  // Announcement and scenario revision come from the production reducer, not from the fixture.
  expect(state.announcement).toBe(fixture.expectedAnnouncement);
  expect(state.originId).toBe(fixture.originId);
  expect(state.destinationId).toBe(fixture.destinationId);
  expect(harness.getState()).toBe(state);
  expect(harness.executor.calls).toHaveLength(0);
  expect(harness.phaseTimings).toHaveLength(0);

  if (kind === "graph-unavailable") {
    expect(fixture.graphSession).toBeNull();
    expect(fixture.analysis).toBeNull();
    expect(fixture.originId).toBeNull();
    expect(fixture.destinationId).toBeNull();
    expect(state.phase).toBe("error");
    expect(state.graph).toBeNull();
    expect(state.scenario).toBeNull();
    expect(state.error?.kind).toBe("graph-load");
    expect(state.error?.code).toBe(fixture.expectedReason);
    expect(state.error?.critical).toBe(true);
    expect(fixture.expectedRecovery).toContain(state.error?.recovery);
    expect(state.announcementPriority).toBe("assertive");
    assertBoundedPresentation(fixture, state);
    return;
  }

  expect(fixture.originId).toBe(FLOODLINE_HARNESS_IDS.origin);
  expect(fixture.destinationId).toBe(FLOODLINE_HARNESS_IDS.destination);
  expect(state.graph).toBe(fixture.graphSession);
  expect(state.scenario?.revision).toBe(fixture.scenarioRevision);
  expect(state.error?.kind === "graph-load").toBe(false);

  const analysis = fixture.analysis;
  // The stale fixture carries the analysis of the revision it retains, not of the current one.
  const analysisRevision = kind === "stale-retained-values" ? FIXTURE_READY_SCENARIO_REVISION : fixture.scenarioRevision;
  if (analysis !== null) {
    expect(analysis.key).toEqual({
      scenarioRevision: analysisRevision,
      stressRevision: fixture.stressRevision,
      originId: fixture.originId,
      destinationId: fixture.destinationId,
    });
    expect(analysis.chokepoints.key).toEqual(analysis.key);
    expect(analysis.impacts.key).toEqual(analysis.key);
  }

  switch (kind) {
    case "graph-ready":
      expect(state.phase).toBe("ready");
      expect(state.error).toBeNull();
      expect(state.pendingAnalysis).toBeNull();
      expect(state.kpis).toBeNull();
      expect(fixture.scenarioRevision).toBe(FIXTURE_READY_SCENARIO_REVISION);
      break;
    case "analysis-pending":
      expect(state.phase).toBe("analysis");
      expect(state.error).toBeNull();
      expect(state.pendingAnalysis).toEqual({
        requestToken: FIXTURE_PENDING_TOKEN,
        scenarioRevision: FIXTURE_READY_SCENARIO_REVISION,
        stressRevision: FIXTURE_STRESS_REVISION,
        originId: fixture.originId,
        destinationId: fixture.destinationId,
      });
      expect(state.kpis).toBeNull();
      break;
    case "stale-retained-values":
      // Revision 1 results stay visible for the revision 2 scenario; routes are cleared.
      expect(fixture.scenarioRevision).toBe(FIXTURE_READY_SCENARIO_REVISION + 1);
      expect(state.scenario?.input.severity).toBe(FIXTURE_STALE_SEVERITY);
      expect(state.phase).toBe("analysis");
      expect(state.kpis).not.toBeNull();
      expect(state.ranking.length).toBeGreaterThan(0);
      expect(state.analysisKey?.scenarioRevision).toBe(FIXTURE_READY_SCENARIO_REVISION);
      expect(state.analysisKey?.scenarioRevision).toBeLessThan(state.scenario?.revision ?? 0);
      expect(state.floodSafeRoute).toBeNull();
      expect(state.baselineRoute).toBeNull();
      expect(state.diagnosis).toBeNull();
      break;
    case "current-key-error":
      expect(fixture.analysis).toBeNull();
      expect(state.error?.kind).toBe("analysis");
      expect(state.error?.code).toBe(fixture.expectedReason);
      expect(state.error?.critical).toBe(false);
      expect(state.error?.technicalMessage).toContain(FIXTURE_CURRENT_KEY_ERROR_DETAIL);
      expect(fixture.expectedRecovery).toContain(state.error?.recovery);
      expect(state.failedAnalysisKey?.scenarioRevision).toBe(fixture.scenarioRevision);
      expect(state.pendingAnalysis).toBeNull();
      expect(state.floodSafeRoute).toBeNull();
      break;
    case "no-current-flood-safe-route": {
      expect(state.phase).toBe("ready");
      expect(state.error).toBeNull();
      expect(state.baselineRoute !== null && !("status" in state.baselineRoute)).toBe(true);
      expect(state.floodSafeRoute).toMatchObject({ status: "no-route", code: "NO_ROUTE", reason: "no-route" });
      expect(state.diagnosis).not.toBeNull();
      expect(analysis?.chokepoints.status).toBe("available");
      expect(analysis?.impacts.impacts.length).toBeGreaterThan(0);
      for (const impact of analysis?.impacts.impacts ?? []) {
        expect(impact.label).toBe("unavailable");
        expect(impact.reason).toBe(fixture.expectedReason);
      }
      break;
    }
    case "no-active-lcc":
      expect(state.phase).toBe("ready");
      expect(state.floodSafeRoute).toMatchObject({ status: "no-route", code: "NO_ROUTE" });
      expect(state.diagnosis).not.toBeNull();
      expect(analysis?.chokepoints).toMatchObject({
        status: "empty",
        reason: fixture.expectedReason,
        lccId: null,
        lccSize: 0,
      });
      expect(analysis?.chokepoints.candidates).toHaveLength(0);
      expect(analysis?.impacts.impacts).toHaveLength(0);
      break;
    case "no-articulation-candidate":
      expect(state.phase).toBe("ready");
      expect(state.floodSafeRoute !== null && !("status" in state.floodSafeRoute)).toBe(true);
      expect(state.diagnosis).toBeNull();
      expect(analysis?.chokepoints.status).toBe("empty");
      expect(analysis?.chokepoints.reason).toBe(fixture.expectedReason);
      expect(analysis?.chokepoints.lccId).not.toBeNull();
      expect(analysis?.chokepoints.candidates).toHaveLength(0);
      expect(analysis?.impacts.impacts).toHaveLength(0);
      break;
    default:
      break;
  }

  assertBoundedPresentation(fixture, state);
}

/**
 * Runs the harness executor for a started fixture and checks it keeps the declared revisions,
 * endpoints, and typed error, with no timer: the pending fixture is released explicitly.
 */
async function assertExecutorBehavior(harness: FloodLineHarness): Promise<void> {
  const { fixture } = harness;
  if (fixture.kind === "graph-unavailable") {
    expect(() => harness.coordinator).toThrow();
    return;
  }
  const before = harness.getState();
  let settled = false;
  const run = harness.runAnalysis().finally(() => {
    settled = true;
  });
  await flushMicrotasks();

  if (fixture.kind === "analysis-pending") {
    // Held by the fixture, not by a timer: still pending until released.
    expect(settled).toBe(false);
    harness.releasePending();
  }
  const outcome = await run;
  expect(settled).toBe(true);
  expect(harness.executor.calls).toHaveLength(1);

  if (fixture.kind === "current-key-error") {
    expect(outcome.status).toBe("error");
    if (outcome.status === "error") {
      expect(outcome.key.scenarioRevision).toBe(fixture.scenarioRevision);
      expect(outcome.message).toContain(FIXTURE_CURRENT_KEY_ERROR_DETAIL);
    }
    expect(harness.getState().error?.code).toBe(fixture.expectedReason);
    return;
  }

  expect(outcome.status).toBe("fresh");
  if (outcome.status !== "fresh") return;
  const result = outcome.result;
  expect(result.key.scenarioRevision).toBe(before.scenario?.revision);
  expect(result.key.originId).toBe(fixture.originId);
  expect(result.key.destinationId).toBe(fixture.destinationId);
  expect(outcome.requestToken).toBe(harness.coordinator.latestRequestToken);
  expect(result.key).toMatchObject({
    scenarioRevision: result.key.scenarioRevision,
    stressRevision: FIXTURE_STRESS_REVISION,
    originId: fixture.originId,
    destinationId: fixture.destinationId,
  });
  expect(harness.phaseTimings).toHaveLength(1);
  expect(harness.phaseTimings[0]).toEqual({ executor: harness.executorKind, ...FIXTURE_PHASE_TIMINGS });
  expect(harness.getState().analysisKey).toEqual({
    scenarioRevision: result.key.scenarioRevision,
    stressRevision: FIXTURE_STRESS_REVISION,
    originId: fixture.originId,
    destinationId: fixture.destinationId,
  });
  expect(harness.getState().pendingAnalysis).toBeNull();
}

describe("Property 15: Deterministic fixtures reproduce declared states", () => {
  // Feature: floodline-stress-testing, Property 15: Deterministic fixtures reproduce declared states
  it(floodlinePropertyComment(15).replace(/^\/\/ /, ""), async () => {
    const seen = new Set<DeterministicFixtureKind>();
    await fc.assert(
      fc.asyncProperty(injectionArbitrary, async ({ kind, executorKind, repeats }) => {
        seen.add(kind);
        const harnesses: FloodLineHarness[] = [];
        try {
          for (let i = 0; i <= repeats; i += 1) {
            const harness = createFloodLineHarness({
              fixture: createDeterministicFixture(kind),
              executorKind,
            });
            harnesses.push(harness);
            assertDeclaredState(harness);
          }
          // Reproduction: independent injections declare and reach the same state.
          const [first, ...rest] = harnesses as [FloodLineHarness, ...FloodLineHarness[]];
          for (const other of rest) {
            expect(other.fixture.expectedAnnouncement).toBe(first.fixture.expectedAnnouncement);
            expect(other.fixture.expectedReason).toBe(first.fixture.expectedReason);
            expect(other.fixture.scenarioRevision).toBe(first.fixture.scenarioRevision);
            expect(other.initialState.announcement).toBe(first.initialState.announcement);
            expect(other.initialState.phase).toBe(first.initialState.phase);
            expect(other.initialState.error?.code).toBe(first.initialState.error?.code);
            expect(other.initialState.analysisKey).toEqual(first.initialState.analysisKey);
            expect(other.initialState.pendingAnalysis).toEqual(first.initialState.pendingAnalysis);
          }
          await assertExecutorBehavior(first);
        } finally {
          for (const harness of harnesses) harness.dispose();
        }
      }),
      floodlinePropertyConfig(15),
    );
    expect(seen).toEqual(new Set(DETERMINISTIC_FIXTURE_KINDS));
  });
});
