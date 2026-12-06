/**
 * Property 8: Freshness prevents superseded state replacement.
 *
 * For any pair of analysis requests with different request tokens or freshness keys, completion
 * of the older request cannot change the state produced by the newer request; only a result
 * matching token, scenario revision, stress revision, origin, and destination is accepted, and
 * matching results replace all analysis fields atomically.
 *
 * Reducer level: the pair is driven through `ANALYSIS_STARTED` / `ANALYSIS_COMPLETED` /
 * `ANALYSIS_FAILED` with the generated tokens, in both completion orders. Coordinator level: the
 * same pair runs through a real `AnalysisCoordinator` over a controllable executor that holds each
 * run until the test releases it, in both completion orders, and the outcomes are dispatched the
 * way `App.tsx` does (nothing for a stale outcome).
 *
 * **Validates: Requirements 6.4, 6.5, 6.6, 6.7, 13.1, 13.2, 13.4, 13.6, 17.9**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createAnalysisCoordinator, createSynchronousExecutor, isCurrent } from "../../src/analysis/analysisCoordinator";
import type { AnalysisExecutor, AnalysisOutcome, AnalysisRequest } from "../../src/analysis/analysisCoordinator";
import type { FloodLineAnalysisResult } from "../../src/analysis/floodLineResult";
import { freshnessKeyOf } from "../../src/analysis/freshnessKey";
import type { StateFreshnessKey } from "../../src/analysis/freshnessKey";
import { routeAvailabilityAnnouncement } from "../../src/app/announcements";
import { appReducer } from "../../src/app/appReducer";
import type { AppAction, AppState } from "../../src/app/appState";
import type { GraphSnapshot, IntersectionId } from "../../src/data/graphTypes";
import type { ValidatedGraphSession } from "../../src/data/validatedGraphSession";
import { createFloodLineFixtureSession, createGraphReadyState, immediateYield } from "../../src/testFixtures/floodlineFixtures";
import { requestFreshnessKey, supersededRequestCaseArbitrary } from "../../src/testFixtures/scenarioGenerators";
import type { AnalysisRequestFixture, SupersededRequestCase } from "../../src/testFixtures/scenarioGenerators";
import { floodlinePropertyConfig } from "./propertyTestHelpers";

// ---------------------------------------------------------------------------
// Scenario construction through the production reducer
// ---------------------------------------------------------------------------

function requestOf(state: AppState): AnalysisRequest {
  if (state.scenario === null) throw new Error("state has no scenario");
  return {
    overlay: state.scenario,
    stress: state.floodLine.stress,
    originId: state.originId,
    destinationId: state.destinationId,
  };
}

function reduceAll(state: AppState, actions: readonly AppAction[]): AppState {
  return actions.reduce(appReducer, state);
}

/** Actions that move the state from the older request's key to the newer one's (none for `token-only`). */
function differenceActions(pair: SupersededRequestCase): readonly AppAction[] {
  const step = pair.newer.scenarioRevision - pair.older.scenarioRevision;
  const stressStep = pair.newer.stressRevision - pair.older.stressRevision;
  switch (pair.difference) {
    case "token-only":
      return [];
    case "scenarioRevision":
      // Alternating severities that differ from each other and from every preset: one revision per step.
      return Array.from({ length: step }, (_, index): AppAction => ({
        type: "SET_SEVERITY",
        severity: index % 2 === 0 ? 3 : 4,
      }));
    case "stressRevision": {
      // Disable then restore one intersection: every transition applies and bumps the revision once.
      const id = pair.older.originId;
      return Array.from({ length: stressStep }, (_, index): AppAction =>
        index % 2 === 0
          ? { type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: id }
          : { type: "FLOODLINE_RESTORE_INTERSECTION", intersectionId: id },
      );
    }
    case "origin":
      return [{ type: "SELECT_ORIGIN", intersectionId: pair.newer.originId }];
    case "destination":
      return [{ type: "SELECT_DESTINATION", intersectionId: pair.newer.destinationId }];
  }
}

interface PreparedPair {
  readonly session: ValidatedGraphSession;
  /** Ready state holding the older request's endpoints, before any request started. */
  readonly initial: AppState;
  readonly olderRequest: AnalysisRequest;
  /** State after the change that makes the newer key current (older request still pending, if it was started). */
  readonly changedState: (started: AppState) => AppState;
  readonly newerRequest: AnalysisRequest;
}

/** Derives the newer request by applying the difference to the state; asserts the key moved as declared. */
function preparePair(pair: SupersededRequestCase): PreparedPair {
  const session = createFloodLineFixtureSession({ snapshot: pair.graph });
  const initial = reduceAll(createGraphReadyState(session), [
    { type: "SELECT_ORIGIN", intersectionId: pair.older.originId },
    { type: "SELECT_DESTINATION", intersectionId: pair.older.destinationId },
  ]);
  const olderRequest = requestOf(initial);
  const actions = differenceActions(pair);
  const afterChange = reduceAll(initial, actions);
  const newerRequest = requestOf(afterChange);

  const olderKey = freshnessKeyOf(olderRequest);
  const newerKey = freshnessKeyOf(newerRequest);
  const sameKey =
    olderKey.scenarioRevision === newerKey.scenarioRevision &&
    olderKey.stressRevision === newerKey.stressRevision &&
    olderKey.originId === newerKey.originId &&
    olderKey.destinationId === newerKey.destinationId;
  // The state-derived keys must differ exactly as the generated fixture declares.
  expect(sameKey).toBe(pair.difference === "token-only");
  expect(newerKey.scenarioRevision - olderKey.scenarioRevision).toBe(
    pair.difference === "scenarioRevision" ? pair.newer.scenarioRevision - pair.older.scenarioRevision : 0,
  );
  expect(newerKey.stressRevision - olderKey.stressRevision).toBe(
    pair.difference === "stressRevision" ? pair.newer.stressRevision - pair.older.stressRevision : 0,
  );
  return {
    session,
    initial,
    olderRequest,
    changedState: (started) => reduceAll(started, actions),
    newerRequest,
  };
}

function resultFor(session: ValidatedGraphSession, request: AnalysisRequest): FloodLineAnalysisResult {
  // A fresh executor per result: no overlay-keyed cache is shared between the two requests.
  const executor = createSynchronousExecutor({ snapshot: session.snapshot, indexes: session.indexes, now: () => 0 });
  return executor.run(request, 1) as FloodLineAnalysisResult;
}

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

/** Every field an accepted analysis result replaces. */
function analysisFields(state: AppState): readonly unknown[] {
  return [
    state.previousKpis,
    state.kpis,
    state.kpiUnavailableReason,
    state.ranking,
    state.baselineRoute,
    state.floodSafeRoute,
    state.diagnosis,
    state.analysisKey,
    state.lastAnalysisDurationMs,
    state.floodLine.candidates,
    state.floodLine.impacts,
  ];
}

function expectAnalysisFieldsUnchanged(after: AppState, before: AppState): void {
  const a = analysisFields(after);
  const b = analysisFields(before);
  a.forEach((value, index) => expect(value).toBe(b[index]));
}

function expectReplacedBy(state: AppState, result: FloodLineAnalysisResult, request: AnalysisRequest): void {
  expect(state.phase).toBe("ready");
  expect(state.pendingAnalysis).toBeNull();
  expect(state.failedAnalysisKey).toBeNull();
  expect(state.analysisKey).toEqual(result.key);
  expect(state.kpis).toBe(result.kpis.status === "available" ? result.kpis.value : null);
  expect(state.ranking).toBe(result.ranking.rows);
  expect(state.baselineRoute).toBe(result.baselineRoute);
  expect(state.floodSafeRoute).toBe(result.floodSafeRoute);
  expect(state.diagnosis).toBe(result.diagnosis);
  expect(state.floodLine.candidates).toBe(result.chokepoints);
  expect(state.floodLine.impacts).toBe(result.impacts);
  expect(state.lastAnalysisDurationMs).toBe(result.durationMs);
  // The announcement belongs to the newer result only.
  expect(request.originId).not.toBeNull();
  expect(request.destinationId).not.toBeNull();
  expect(state.announcement).toBe(
    routeAvailabilityAnnouncement({
      originId: request.originId as IntersectionId,
      destinationId: request.destinationId as IntersectionId,
      baselineRoute: result.baselineRoute,
      floodSafeRoute: result.floodSafeRoute,
      diagnosis: result.diagnosis,
    }),
  );
}

/** A superseded completion or failure changes nothing: same state object, so no announcement either. */
function expectRejected(state: AppState, action: AppAction): void {
  const after = appReducer(state, action);
  expect(after).toBe(state);
  expectAnalysisFieldsUnchanged(after, state);
  expect(after.announcementId).toBe(state.announcementId);
}

const startedAction = (token: number, request: AnalysisRequest): AppAction => ({
  type: "ANALYSIS_STARTED",
  requestToken: token,
  key: freshnessKeyOf(request),
});

const SUPERSEDED_CASE: fc.Arbitrary<SupersededRequestCase> = supersededRequestCaseArbitrary({ maxIntersections: 8 });

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

describe("Property 8: Freshness prevents superseded state replacement", () => {
  // Feature: floodline-stress-testing, Property 8: Freshness prevents superseded state replacement
  it("reducer: only the matching token and key replace analysis state, in both completion orders", () => {
    const differences = new Set<string>();
    const orders = new Set<string>();
    fc.assert(
      fc.property(SUPERSEDED_CASE, (pair) => {
        differences.add(pair.difference);
        orders.add(pair.completionOrder);
        const { session, initial, olderRequest, changedState, newerRequest } = preparePair(pair);
        const olderResult = resultFor(session, olderRequest);
        const newerResult = resultFor(session, newerRequest);
        const olderKey = freshnessKeyOf(olderRequest);
        const newerKey = freshnessKeyOf(newerRequest);

        const olderCompleted: AppAction = { type: "ANALYSIS_COMPLETED", token: pair.older.token, result: olderResult };
        const newerCompleted: AppAction = { type: "ANALYSIS_COMPLETED", token: pair.newer.token, result: newerResult };
        const olderFailed: AppAction = {
          type: "ANALYSIS_FAILED",
          token: pair.older.token,
          key: olderKey,
          error: { message: "older failed" },
        };

        const olderStarted = appReducer(initial, startedAction(pair.older.token, olderRequest));
        expect(olderStarted.pendingAnalysis?.requestToken).toBe(pair.older.token);
        const afterChange = changedState(olderStarted);

        if (pair.difference !== "token-only") {
          // The change withdrew the pending request: a late older result has nothing to match.
          expect(afterChange.pendingAnalysis).toBeNull();
          expectRejected(afterChange, olderCompleted);
          expectRejected(afterChange, olderFailed);
        }

        const newerStarted = appReducer(afterChange, startedAction(pair.newer.token, newerRequest));
        expect(newerStarted.pendingAnalysis?.requestToken).toBe(pair.newer.token);

        // Only (newer token, newer key) is accepted.
        const mismatchedResults: AppAction[] = [
          olderCompleted,
          { type: "ANALYSIS_COMPLETED", token: pair.older.token, result: newerResult },
          {
            type: "ANALYSIS_COMPLETED",
            token: pair.newer.token + 1,
            result: newerResult,
          },
        ];
        // With an unchanged key the older result is also valid for the newer request, so only a key
        // difference makes (newer token, older result) a mismatch.
        if (pair.difference !== "token-only") {
          mismatchedResults.push({ type: "ANALYSIS_COMPLETED", token: pair.newer.token, result: olderResult });
        }
        expectRejected(newerStarted, olderFailed);
        for (const action of mismatchedResults) expectRejected(newerStarted, action);

        // The state the newer request produces on its own.
        const reference = appReducer(newerStarted, newerCompleted);
        expect(reference).not.toBe(newerStarted);
        expectReplacedBy(reference, newerResult, newerRequest);

        let final: AppState;
        if (pair.completionOrder === "older-first") {
          expectRejected(newerStarted, olderCompleted);
          final = appReducer(newerStarted, newerCompleted);
        } else {
          const accepted = appReducer(newerStarted, newerCompleted);
          expectRejected(accepted, olderCompleted);
          expectRejected(accepted, olderFailed);
          final = accepted;
        }
        expect(final).toEqual(reference);
        expectReplacedBy(final, newerResult, newerRequest);
        // Replaced results are fully the newer request's: nothing of the older result survives.
        if (pair.difference !== "token-only") {
          expect(final.analysisKey).toEqual(newerKey);
          expect(final.analysisKey).not.toEqual(olderKey);
        }
      }),
      floodlinePropertyConfig(8),
    );
    expect(differences).toEqual(new Set(["token-only", "scenarioRevision", "stressRevision", "origin", "destination"]));
    expect(orders).toEqual(new Set(["older-first", "newer-first"]));
  });

  // Feature: floodline-stress-testing, Property 8: Freshness prevents superseded state replacement
  it("reducer: a result is accepted once, so the same token cannot replace the analysis twice", () => {
    fc.assert(
      fc.property(SUPERSEDED_CASE, (pair) => {
        const { session, initial, olderRequest } = preparePair(pair);
        const result = resultFor(session, olderRequest);
        const started = appReducer(initial, startedAction(pair.older.token, olderRequest));
        const accepted = appReducer(started, { type: "ANALYSIS_COMPLETED", token: pair.older.token, result });
        expect(accepted.analysisKey).toEqual(result.key);
        expectRejected(accepted, { type: "ANALYSIS_COMPLETED", token: pair.older.token, result });
      }),
      floodlinePropertyConfig(8),
    );
  });

  // Feature: floodline-stress-testing, Property 8: Freshness prevents superseded state replacement
  it("coordinator: isCurrent holds only for the latest token with the latest key", () => {
    fc.assert(
      fc.property(SUPERSEDED_CASE, (pair) => {
        const keyOf = (request: AnalysisRequestFixture): StateFreshnessKey => ({
          scenarioRevision: request.scenarioRevision,
          stressRevision: request.stressRevision,
          originId: request.originId,
          destinationId: request.destinationId,
        });
        const olderKey = keyOf(pair.older);
        const newerKey = keyOf(pair.newer);
        expect(isCurrent(pair.newer.token, newerKey, pair.newer.token, newerKey)).toBe(true);
        // The older token is never current once the newer one was issued, whatever the key.
        expect(isCurrent(pair.older.token, olderKey, pair.newer.token, newerKey)).toBe(false);
        expect(isCurrent(pair.older.token, newerKey, pair.newer.token, newerKey)).toBe(false);
        // The newer token with a different key is not current either.
        const sameKey = requestFreshnessKey(pair.older) === requestFreshnessKey(pair.newer);
        expect(isCurrent(pair.newer.token, olderKey, pair.newer.token, newerKey)).toBe(sameKey);
        expect(isCurrent(pair.newer.token, newerKey, pair.newer.token, null)).toBe(false);
      }),
      floodlinePropertyConfig(8),
    );
  });

  // Feature: floodline-stress-testing, Property 8: Freshness prevents superseded state replacement
  it("coordinator: with a held executor, only the newer request is fresh and only it replaces state", async () => {
    await fc.assert(
      fc.asyncProperty(SUPERSEDED_CASE, fc.boolean(), async (pair, olderFails) => {
        const { session, initial, olderRequest, changedState, newerRequest } = preparePair(pair);
        const held = createHeldExecutor(session.snapshot, session.indexes);
        const coordinator = createAnalysisCoordinator({
          snapshot: session.snapshot,
          indexes: session.indexes,
          executor: held,
          now: () => 0,
          yieldFn: immediateYield,
        });
        try {
          let state = initial;
          const dispatch = (action: AppAction): AppState => (state = appReducer(state, action));
          /** Mirrors `App.tsx`: nothing is dispatched for a stale outcome. */
          const settle = (outcome: AnalysisOutcome): void => {
            if (outcome.status === "fresh") {
              dispatch({ type: "ANALYSIS_COMPLETED", token: outcome.requestToken, result: outcome.result });
            } else if (outcome.status === "error") {
              dispatch({
                type: "ANALYSIS_FAILED",
                token: outcome.requestToken,
                key: outcome.key,
                error: { message: outcome.message },
              });
            }
          };

          const olderPromise = coordinator.analyze(olderRequest);
          dispatch({ type: "ANALYSIS_STARTED", requestToken: coordinator.latestRequestToken, key: freshnessKeyOf(olderRequest) });
          await held.reached(1);

          state = changedState(state);
          const newerPromise = coordinator.analyze(newerRequest);
          dispatch({ type: "ANALYSIS_STARTED", requestToken: coordinator.latestRequestToken, key: freshnessKeyOf(newerRequest) });
          await held.reached(2);
          expect(coordinator.latestRequestToken).toBe(2);
          expect(state.pendingAnalysis?.requestToken).toBe(2);
          const pendingState = state;

          // Reference: the newer request alone, completed against the same pending state.
          const resolveOlder = (): void => (olderFails ? held.fail(1, new Error("older executor failure")) : held.release(1));
          const resolveNewer = (): void => held.release(2);

          let olderOutcome: AnalysisOutcome;
          let newerOutcome: AnalysisOutcome;
          let afterFirst: AppState;
          if (pair.completionOrder === "older-first") {
            resolveOlder();
            olderOutcome = await olderPromise;
            settle(olderOutcome);
            afterFirst = state;
            // The older completion left the newer pending state exactly as it was.
            expect(afterFirst).toBe(pendingState);
            resolveNewer();
            newerOutcome = await newerPromise;
            settle(newerOutcome);
          } else {
            resolveNewer();
            newerOutcome = await newerPromise;
            settle(newerOutcome);
            afterFirst = state;
            resolveOlder();
            olderOutcome = await olderPromise;
            settle(olderOutcome);
            // The older completion after the newer one changed nothing, announcement included.
            expect(state).toBe(afterFirst);
          }

          // Older is stale whether it resolved or failed; the newer one is the only fresh outcome.
          expect(olderOutcome.status).toBe("stale");
          expect(olderOutcome.requestToken).toBe(1);
          expect(newerOutcome.status).toBe("fresh");
          if (newerOutcome.status !== "fresh") return;
          expect(newerOutcome.requestToken).toBe(2);
          expect(newerOutcome.key).toEqual(freshnessKeyOf(newerRequest));

          const reference = appReducer(pendingState, {
            type: "ANALYSIS_COMPLETED",
            token: 2,
            result: newerOutcome.result,
          });
          expect(state).toEqual(reference);
          expectReplacedBy(state, newerOutcome.result, newerRequest);
          // No error or failed key leaks from the older request.
          expect(state.failedAnalysisKey).toBeNull();
          expect(state.error?.kind === "analysis").toBe(false);
        } finally {
          coordinator.dispose();
        }
      }),
      floodlinePropertyConfig(8),
    );
  });
});

// ---------------------------------------------------------------------------
// Controllable executor
// ---------------------------------------------------------------------------

interface HeldExecutor extends AnalysisExecutor {
  /** Resolves once the executor has been called for `count` requests. */
  reached(count: number): Promise<void>;
  /** Finishes the held run of `token` with the real analysis of its request. */
  release(token: number): void;
  /** Fails the held run of `token`. */
  fail(token: number, error: Error): void;
}

function createHeldExecutor(snapshot: GraphSnapshot, indexes: ValidatedGraphSession["indexes"]): HeldExecutor {
  const inner = createSynchronousExecutor({ snapshot, indexes, now: () => 0 });
  const held = new Map<
    number,
    { readonly request: AnalysisRequest; readonly resolve: (result: FloodLineAnalysisResult) => void; readonly reject: (error: Error) => void }
  >();
  return {
    kind: "worker",
    run(request, token) {
      return new Promise<FloodLineAnalysisResult>((resolve, reject) => {
        held.set(token, { request, resolve, reject });
      });
    },
    async reached(count) {
      // A macrotask drains the coordinator's microtask chain up to the executor call.
      for (let attempt = 0; attempt < 50 && held.size < count; attempt += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      expect(held.size).toBeGreaterThanOrEqual(count);
    },
    release(token) {
      const entry = held.get(token);
      if (entry === undefined) throw new Error(`no held run for token ${token}`);
      entry.resolve(inner.run(entry.request, token) as FloodLineAnalysisResult);
    },
    fail(token, error) {
      const entry = held.get(token);
      if (entry === undefined) throw new Error(`no held run for token ${token}`);
      entry.reject(error);
    },
  };
}
