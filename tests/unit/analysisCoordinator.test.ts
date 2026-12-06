/**
 * Analysis coordinator tests (task 5.2; floodline-stress-testing design, "Analysis coordinator and
 * algorithm flow"; Requirements 6.4-6.7, 13.1-13.6, 17.3, 17.7-17.9).
 *
 * Covers the request/result contract with the stress overlay, request tokens and current-key
 * checks, the fresh/stale/error outcomes, overlay-identity caching in the synchronous executor,
 * the real phase timings, and the executor seam (`synchronous` | `worker`).
 */
import { describe, expect, it } from "vitest";

import {
  createAnalysisCoordinator,
  createSynchronousExecutor,
  isCurrent,
} from "../../src/analysis/analysisCoordinator";
import type { AnalysisExecutor, AnalysisRequest } from "../../src/analysis/analysisCoordinator";
import { freshnessKeyOf } from "../../src/analysis/freshnessKey";
import type { StateFreshnessKey } from "../../src/analysis/freshnessKey";
import { isNoRouteResult } from "../../src/analysis/routingEngine";
import { currentAnalysisKey } from "../../src/app/appReducer";
import { analysisRequest } from "../../src/app/selectors";
import {
  FLOODLINE_HARNESS_IDS,
  createDeterministicFixture,
  createFloodLineHarness,
} from "../../src/testFixtures/floodlineHarness";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import { scenarioInputForPreset } from "../../src/scenario/presetCatalog";
import { createInitialStressOverlay, createStressController } from "../../src/scenario/stressController";
import {
  FLOODLINE_FIXTURE_ENDPOINTS,
  FLOODLINE_FIXTURE_IDS,
  createFloodLineFixtureSession,
  immediateYield,
} from "../../src/testFixtures/floodlineFixtures";

const { a, b, d, e } = FLOODLINE_FIXTURE_IDS;

function setup() {
  const session = createFloodLineFixtureSession();
  const { snapshot, indexes } = session;
  const scenario = classifyScenario(snapshot, scenarioInputForPreset("clear-conditions"), 1);
  const stress = createInitialStressOverlay();
  const controller = createStressController(indexes);
  const closeB = controller.disable(stress, b).overlay;
  const request = (overrides: Partial<AnalysisRequest> = {}): AnalysisRequest => ({
    overlay: scenario,
    stress,
    originId: FLOODLINE_FIXTURE_ENDPOINTS.originId,
    destinationId: FLOODLINE_FIXTURE_ENDPOINTS.destinationId,
    ...overrides,
  });
  return { session, snapshot, indexes, scenario, stress, closeB, request };
}

/** Executor that counts runs and delegates to the production synchronous executor. */
function countingExecutor(deps: { snapshot: ReturnType<typeof setup>["snapshot"]; indexes: ReturnType<typeof setup>["indexes"] }) {
  const inner = createSynchronousExecutor(deps);
  const tokens: number[] = [];
  const executor: AnalysisExecutor = {
    kind: inner.kind,
    run(request, token) {
      tokens.push(token);
      return inner.run(request, token);
    },
  };
  return { executor, tokens };
}

describe("isCurrent", () => {
  const key: StateFreshnessKey = { scenarioRevision: 2, stressRevision: 1, originId: 10, destinationId: 20 };

  it("requires the same token and every key field", () => {
    expect(isCurrent(3, key, 3, key)).toBe(true);
    expect(isCurrent(2, key, 3, key)).toBe(false);
    expect(isCurrent(3, key, 3, { ...key, scenarioRevision: 3 })).toBe(false);
    expect(isCurrent(3, key, 3, { ...key, stressRevision: 2 })).toBe(false);
    expect(isCurrent(3, key, 3, { ...key, originId: 11 })).toBe(false);
    expect(isCurrent(3, key, 3, { ...key, destinationId: null })).toBe(false);
    expect(isCurrent(3, key, 3, null)).toBe(false);
  });
});

describe("fresh outcome", () => {
  it("delivers the atomic FloodLineAnalysisResult under the request key", async () => {
    const { session, request } = setup();
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, yieldFn: immediateYield });
    const req = request();
    const outcome = await coordinator.analyze(req);

    expect(outcome.status).toBe("fresh");
    if (outcome.status !== "fresh") return;
    const { result } = outcome;
    expect(outcome.requestToken).toBe(1);
    expect(coordinator.latestRequestToken).toBe(1);
    expect(coordinator.latestStressRevision).toBe(0);
    expect(result.key).toEqual(freshnessKeyOf(req));
    expect(outcome.key).toEqual(result.key);
    expect(result.kpis.status).toBe("available");
    expect(result.ranking).toMatchObject({ scenarioRevision: 1, stressRevision: 0 });
    expect(result.ranking.rows).toHaveLength(1);
    expect(result.chokepoints.key).toEqual(result.key);
    expect(result.impacts.key).toEqual(result.key);
    expect(result.baselineRoute).not.toBeNull();
    expect(result.floodSafeRoute).not.toBeNull();
    expect(result.diagnosis).toBeNull();
    expect(result.timings.executor).toBe("synchronous");
    expect(coordinator.executorKind).toBe("synchronous");
  });

  it("reports every phase timing as a finite non-negative number and the UI phases from the provider", async () => {
    const { session, request } = setup();
    let t = 0;
    const coordinator = createAnalysisCoordinator({
      snapshot: session.snapshot,
      indexes: session.indexes,
      yieldFn: immediateYield,
      now: () => (t += 1),
      uiTimings: () => ({ mapWarmRenderMs: 42, kpiPaintMs: 123 }),
    });
    const outcome = await coordinator.analyze(request());
    if (outcome.status !== "fresh") throw new Error("expected fresh");
    const { timings, durationMs } = outcome.result;
    for (const value of Object.values(timings)) {
      if (typeof value === "number") {
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
      }
    }
    expect(timings.mapWarmRenderMs).toBe(42);
    expect(timings.kpiPaintMs).toBe(123);
    expect(timings.totalAnalysisMs).toBeGreaterThan(0);
    expect(timings.executorMs).toBeGreaterThanOrEqual(timings.totalAnalysisMs);
    expect(durationMs).toBe(timings.totalAnalysisMs);
  });

  it("builds composite-aware results when a stress overlay disables an intersection", async () => {
    const { session, request, closeB, scenario } = setup();
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, yieldFn: immediateYield });
    const open = await coordinator.analyze(request());
    const closed = await coordinator.analyze(request({ stress: closeB }));
    if (open.status !== "fresh" || closed.status !== "fresh") throw new Error("expected fresh outcomes");

    expect(closed.result.key.stressRevision).toBe(1);
    expect(closed.result.ranking.stressRevision).toBe(1);
    // Ranking values come from the flood scenario only: same rows, new stamp.
    expect(closed.result.ranking.rows).toBe(open.result.ranking.rows);
    expect(closed.result.kpis.status === "available" && closed.result.kpis.value.disabledIntersections).toBe(1);
    expect(open.result.kpis.status === "available" && open.result.kpis.value.disabledIntersections).toBe(0);

    const route = closed.result.floodSafeRoute;
    if (route === null || isNoRouteResult(route)) throw new Error("expected a route around the closure");
    expect(route.intersectionIds).not.toContain(b);
    expect(route.intersectionIds).toEqual([a, e, d]);
    expect(route.stressRevision).toBe(1);
    expect(closed.result.chokepoints.key.stressRevision).toBe(1);
    expect(closed.result.chokepoints.candidates.every((c) => c.stressRevision === 1 && c.scenarioRevision === scenario.revision)).toBe(true);
  });
});

describe("overlay-identity caching", () => {
  it("reuses components, KPIs, ranking, and discovery when only the endpoints change", async () => {
    const { session, request } = setup();
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, yieldFn: immediateYield });
    const first = await coordinator.analyze(request());
    const second = await coordinator.analyze(request({ destinationId: e }));
    if (first.status !== "fresh" || second.status !== "fresh") throw new Error("expected fresh outcomes");

    expect(second.result.key.destinationId).toBe(e);
    expect(second.result.kpis).toBe(first.result.kpis);
    expect(second.result.ranking).toBe(first.result.ranking);
    expect(second.result.chokepoints.candidates).toBe(first.result.chokepoints.candidates);
    expect(second.result.chokepoints.key.destinationId).toBe(e);
    expect(second.result.timings.componentsMs).toBe(0);
    expect(second.result.timings.discoveryMs).toBe(0);
  });

  it("recomputes composite work for a new stress overlay and everything for a new scenario overlay", async () => {
    const { session, snapshot, request, closeB } = setup();
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, yieldFn: immediateYield });
    const base = await coordinator.analyze(request());
    const stressed = await coordinator.analyze(request({ stress: closeB }));
    const rescenario = await coordinator.analyze(request({ overlay: classifyScenario(snapshot, scenarioInputForPreset("helene-peak"), 2) }));
    if (base.status !== "fresh" || stressed.status !== "fresh" || rescenario.status !== "fresh") throw new Error("expected fresh outcomes");

    expect(stressed.result.kpis).not.toBe(base.result.kpis);
    expect(stressed.result.chokepoints.candidates).not.toBe(base.result.chokepoints.candidates);
    expect(rescenario.result.ranking.rows).not.toBe(stressed.result.ranking.rows);
    expect(rescenario.result.key.scenarioRevision).toBe(2);
  });

  it("does not mutate the graph snapshot or either overlay", async () => {
    const { session, scenario, closeB, request } = setup();
    const before = JSON.stringify({ snapshot: session.snapshot, nodes: [...scenario.nodeState], disabled: closeB.disabledIntersectionIds });
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, yieldFn: immediateYield });
    await coordinator.analyze(request({ stress: closeB }));
    const after = JSON.stringify({ snapshot: session.snapshot, nodes: [...scenario.nodeState], disabled: closeB.disabledIntersectionIds });
    expect(after).toBe(before);
  });
});

describe("superseded requests", () => {
  it("skips a request superseded before its turn and resolves it stale", async () => {
    const { session, snapshot, indexes, request, closeB } = setup();
    const { executor, tokens } = countingExecutor({ snapshot, indexes });
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, executor, yieldFn: immediateYield });

    const older = coordinator.analyze(request());
    const newer = coordinator.analyze(request({ stress: closeB }));
    const [olderOutcome, newerOutcome] = await Promise.all([older, newer]);

    expect(olderOutcome).toMatchObject({ status: "stale", requestToken: 1 });
    expect(newerOutcome).toMatchObject({ status: "fresh", requestToken: 2 });
    expect(tokens).toEqual([2]);
    expect(coordinator.latestKey).toEqual(freshnessKeyOf(request({ stress: closeB })));
  });

  it("treats a stress-only change and an endpoint-only change as superseding", async () => {
    const { session, request, closeB } = setup();
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, yieldFn: immediateYield });
    const [first, second, third] = await Promise.all([
      coordinator.analyze(request()),
      coordinator.analyze(request({ stress: closeB })),
      coordinator.analyze(request({ stress: closeB, originId: e })),
    ]);
    expect(first.status).toBe("stale");
    expect(second.status).toBe("stale");
    expect(third.status).toBe("fresh");
  });

  it("discards a slow executor's result when a newer request arrived while it ran", async () => {
    const { session, snapshot, indexes, request, closeB } = setup();
    const inner = createSynchronousExecutor({ snapshot, indexes });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: AnalysisExecutor = {
      kind: "worker",
      async run(req, token) {
        await gate;
        return inner.run(req, token);
      },
    };
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, executor: slow, yieldFn: immediateYield });
    const running = coordinator.analyze(request());
    await Promise.resolve();
    const newer = coordinator.analyze(request({ stress: closeB }));
    release();
    const [older, latest] = await Promise.all([running, newer]);
    expect(older.status).toBe("stale");
    expect(latest.status).toBe("fresh");
  });

  it("resolves requests stale after dispose and releases the executor", async () => {
    const { session, request } = setup();
    let disposed = 0;
    const inner = createSynchronousExecutor({ snapshot: session.snapshot, indexes: session.indexes });
    const executor: AnalysisExecutor = {
      kind: "synchronous",
      run: (req, token) => inner.run(req, token),
      dispose: () => {
        disposed += 1;
      },
    };
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, executor, yieldFn: immediateYield });
    coordinator.dispose();
    coordinator.dispose();
    expect(disposed).toBe(1);
    expect((await coordinator.analyze(request())).status).toBe("stale");
  });
});

describe("error outcome", () => {
  it("returns error for the current key when the executor throws, and never rejects", async () => {
    const { session, request, closeB } = setup();
    const failing: AnalysisExecutor = {
      kind: "synchronous",
      run() {
        throw new Error("probe exploded");
      },
    };
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, executor: failing, yieldFn: immediateYield });
    const req = request({ stress: closeB });
    const outcome = await coordinator.analyze(req);
    expect(outcome).toEqual({
      status: "error",
      requestToken: 1,
      key: freshnessKeyOf(req),
      message: "Analysis failed: probe exploded",
    });
  });

  it("returns stale rather than error when a newer request superseded the failing one", async () => {
    const { session, request, closeB } = setup();
    const inner = createSynchronousExecutor({ snapshot: session.snapshot, indexes: session.indexes });
    const executor: AnalysisExecutor = {
      kind: "synchronous",
      run(req, token) {
        if (token === 1) throw new Error("old request failed");
        return inner.run(req, token);
      },
    };
    const yields: Array<() => void> = [];
    const coordinator = createAnalysisCoordinator({
      snapshot: session.snapshot,
      indexes: session.indexes,
      executor,
      yieldFn: () => new Promise<void>((resolve) => yields.push(resolve)),
    });
    const older = coordinator.analyze(request());
    const newer = coordinator.analyze(request({ stress: closeB }));
    yields.forEach((resolve) => resolve());
    const [olderOutcome, newerOutcome] = await Promise.all([older, newer]);
    expect(olderOutcome.status).toBe("stale");
    expect(newerOutcome.status).toBe("fresh");
  });

  it("rejects an executor result stamped for another key", async () => {
    const { session, request, closeB } = setup();
    const inner = createSynchronousExecutor({ snapshot: session.snapshot, indexes: session.indexes });
    const wrong: AnalysisExecutor = {
      kind: "synchronous",
      run: (req, token) => inner.run({ ...req, stress: closeB }, token),
    };
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, executor: wrong, yieldFn: immediateYield });
    const outcome = await coordinator.analyze(request());
    expect(outcome.status).toBe("error");
    if (outcome.status === "error") expect(outcome.message).toContain("stress revision 1");
  });

  it("returns error for a request without a stress overlay", async () => {
    const { session, request } = setup();
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, yieldFn: immediateYield });
    const outcome = await coordinator.analyze({ ...request(), stress: undefined } as unknown as AnalysisRequest);
    expect(outcome.status).toBe("error");
  });

  it("publishes no result bundle with an error outcome", async () => {
    const { session, request } = setup();
    const failing: AnalysisExecutor = {
      kind: "synchronous",
      run() {
        throw new Error("Route-impact probe failed for intersection 1002: boom");
      },
    };
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, executor: failing, yieldFn: immediateYield });
    const outcome = await coordinator.analyze(request());
    expect(outcome.status).toBe("error");
    expect("result" in outcome).toBe(false);
  });
});

describe("executor seam", () => {
  it("accepts a worker-kind executor with the identical contract", async () => {
    const { session, request } = setup();
    const inner = createSynchronousExecutor({ snapshot: session.snapshot, indexes: session.indexes });
    const worker: AnalysisExecutor = {
      kind: "worker",
      run: async (req, token) => {
        const result = await inner.run(req, token);
        return { ...result, timings: { ...result.timings, executor: "worker" as const } };
      },
    };
    const coordinator = createAnalysisCoordinator({ snapshot: session.snapshot, indexes: session.indexes, executor: worker, yieldFn: immediateYield });
    const outcome = await coordinator.analyze(request());
    expect(coordinator.executorKind).toBe("worker");
    expect(outcome.status).toBe("fresh");
    if (outcome.status === "fresh") expect(outcome.result.timings.executor).toBe("worker");
  });
});

describe("reducer request contract (task 5.4)", () => {
  it("builds requests whose freshness key equals the reducer's current key, with the stress overlay", () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    const request = analysisRequest(harness.getState());
    expect(request).not.toBeNull();
    if (request === null) return;
    expect(freshnessKeyOf(request)).toEqual(currentAnalysisKey(harness.getState()));
    expect(request.stress).toBe(harness.getState().floodLine.stress);

    harness.dispatch({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: FLOODLINE_HARNESS_IDS.via });
    const closed = analysisRequest(harness.getState());
    expect(closed?.stress.revision).toBe(1);
    expect(closed === null ? null : freshnessKeyOf(closed)).toEqual(currentAnalysisKey(harness.getState()));
    harness.dispose();
  });

  it("requests nothing once the current key's result is accepted or after a failure for that key", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    await harness.runAnalysis();
    expect(analysisRequest(harness.getState())).toBeNull();
    const failed = createFloodLineHarness({ fixture: createDeterministicFixture("current-key-error") });
    expect(analysisRequest(failed.getState())).toBeNull();
    harness.dispose();
    failed.dispose();
  });

  it("delivers the accepted bundle atomically: one state carries the new key, KPIs, ranking, routes, chokepoints, and impacts", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    const before = harness.getState();
    const outcome = await harness.runAnalysis();
    expect(outcome.status).toBe("fresh");
    const after = harness.getState();
    expect(after).not.toBe(before);
    if (outcome.status !== "fresh") return;
    expect(after.analysisKey).toBe(outcome.result.key);
    expect(after.ranking).toBe(outcome.result.ranking.rows);
    expect(after.baselineRoute).toBe(outcome.result.baselineRoute);
    expect(after.floodLine.candidates).toBe(outcome.result.chokepoints);
    expect(after.floodLine.impacts).toBe(outcome.result.impacts);
    harness.dispose();
  });
});
