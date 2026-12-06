import { describe, expect, it } from "vitest";

import {
  PERF_SERIES,
  PERFORMANCE_BUDGET_EXCEEDED,
  createPerformanceRecorder,
  installPerformanceDebugSurface,
  percentile,
} from "../../src/performance/performanceMarks";

function clock(): { now: () => number; set: (value: number) => void } {
  let current = 0;
  return { now: () => current, set: (value) => (current = value) };
}

describe("percentile (nearest rank)", () => {
  it("takes the ceil(p/100 * n)-th smallest value", () => {
    const values = Array.from({ length: 20 }, (_, i) => 20 - i); // unsorted 20..1
    expect(percentile(values, 95)).toBe(19);
    expect(percentile(values, 100)).toBe(20);
    expect(percentile(values, 50)).toBe(10);
    expect(percentile(values, 0)).toBe(1);
    expect(values[0]).toBe(20); // input untouched
  });

  it("returns null for empty input or an invalid percentile", () => {
    expect(percentile([], 95)).toBeNull();
    expect(percentile([1, 2], 101)).toBeNull();
    expect(percentile([1, 2], Number.NaN)).toBeNull();
  });
});

describe("performance recorder", () => {
  it("bounds storage, ignores invalid samples, and discards warm-up samples", () => {
    const recorder = createPerformanceRecorder({ maxSamples: 3, warmup: { a: 2 } });
    expect(recorder.recordSample("a", 1)).toBe(false);
    expect(recorder.recordSample("a", 2)).toBe(false);
    for (const value of [3, 4, 5, 6]) expect(recorder.recordSample("a", value)).toBe(true);
    expect(recorder.recordSample("a", Number.NaN)).toBe(false);
    expect(recorder.recordSample("a", -1)).toBe(false);
    const summary = recorder.summarize("a");
    expect(recorder.getSamples("a").map((s) => s.durationMs)).toEqual([4, 5, 6]);
    expect(summary).toMatchObject({ count: 3, discarded: 2, totalRecorded: 6, warmupRemaining: 0, p95Ms: 6, minMs: 4 });
  });

  it("reports PERFORMANCE_BUDGET_EXCEEDED for viewport p95 and KPI max without throwing", () => {
    const recorder = createPerformanceRecorder({ emitEntries: false });
    for (let i = 0; i < 19; i += 1) recorder.recordSample(PERF_SERIES.mapViewportInteraction, 50);
    recorder.recordSample(PERF_SERIES.mapViewportInteraction, 150);
    expect(recorder.getSummary().diagnostics).toHaveLength(0); // 19th of 20 is 50 ms
    recorder.recordSample(PERF_SERIES.mapViewportInteraction, 150);
    recorder.recordSample(PERF_SERIES.scenarioToKpiPaint, 501);
    const { diagnostics } = recorder.getSummary();
    expect(diagnostics.map((d) => [d.code, d.series, d.requirement])).toEqual([
      [PERFORMANCE_BUDGET_EXCEEDED, PERF_SERIES.scenarioToKpiPaint, "8.2"],
      [PERFORMANCE_BUDGET_EXCEEDED, PERF_SERIES.mapViewportInteraction, "3.3"],
    ]);
  });

  it("measures scenario dispatch to KPI paint and drops superseded revisions", () => {
    const time = clock();
    const recorder = createPerformanceRecorder({ now: time.now, emitEntries: false });
    time.set(10);
    recorder.markScenarioDispatch(1);
    time.set(20);
    recorder.markScenarioDispatch(2);
    time.set(70);
    expect(recorder.markKpiPainted(2)).toBe(50);
    expect(recorder.markKpiPainted(1)).toBeNull();
    expect(recorder.markKpiPainted(2)).toBeNull();
    expect(recorder.getSamples(PERF_SERIES.scenarioToKpiPaint).map((s) => s.durationMs)).toEqual([50]);
    expect(recorder.getSummary().pendingKpiDispatches).toBe(0);
  });

  it("records map renders with candidate counts and analysis phases", () => {
    const recorder = createPerformanceRecorder();
    const counts = {
      roads: 10, intersections: 4, floodedIntersections: 1, gauges: 2, routes: 1, endpoints: 2,
      thinned: { roads: 5, intersections: 3, gauges: 0 }, zoom: 12,
    };
    recorder.recordMapRender({ trigger: "initial", warm: false, durationMs: 300, applyMs: 20, counts });
    recorder.recordMapRender({ trigger: "viewport", warm: true, durationMs: 40, applyMs: 10, counts });
    recorder.recordMapRender({ trigger: "scenario", warm: true, durationMs: 30, applyMs: 8, counts });
    recorder.recordAnalysisTiming({
      scenarioRevision: 3, componentsMs: 1, kpisMs: 2, rankingMs: 3, routingMs: 4, diagnosisMs: 5, totalMs: 15,
    });
    const summary = recorder.getSummary();
    expect(summary.series[PERF_SERIES.mapInitialRender]?.count).toBe(1);
    expect(summary.series[PERF_SERIES.mapViewportInteraction]?.p95Ms).toBe(40);
    expect(summary.series[PERF_SERIES.mapWarmRender]?.p95Ms).toBe(30);
    expect(summary.series[PERF_SERIES.analysisTotal]?.maxMs).toBe(15);
    expect(summary.counts).toMatchObject({ renders: 3, latest: { candidateRoads: 15, candidateIntersections: 8 } });
    recorder.reset();
    expect(recorder.getSummary()).toMatchObject({ series: {}, counts: { renders: 0, latest: null } });
  });

  it("installs a read-only debug surface", () => {
    const recorder = createPerformanceRecorder({ emitEntries: false });
    recorder.recordSample("x", 5);
    const target: Record<string, unknown> = {};
    const surface = installPerformanceDebugSurface(recorder, target);
    expect(surface).not.toBeNull();
    const installed = target["__floodPerf"] as NonNullable<typeof surface>;
    expect(installed.getSamples("x")).toHaveLength(1);
    expect(installed.getSummary().series["x"]?.count).toBe(1);
    expect(() => {
      "use strict";
      target["__floodPerf"] = {};
    }).toThrow();
    installed.reset();
    expect(installed.getSeriesNames()).toEqual([]);
  });
});
