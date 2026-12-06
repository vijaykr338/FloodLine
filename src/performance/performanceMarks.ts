/**
 * Performance instrumentation (task 14.1; Requirements 3.3 and 8.2; design.md,
 * "Map and performance verification" and the `PERFORMANCE_BUDGET_EXCEEDED` row).
 *
 * A small, dependency-free module. It never imports React, Leaflet, or RelateDb
 * and never touches `window` unless `installPerformanceDebugSurface` is called.
 *
 * What it measures
 * - Warm viewport interaction-to-render durations (pan/zoom), other warm map
 *   renders (scenario, selection, resize), and the cold first render.
 * - Visible candidate counts per render (drawn entities plus entities left out
 *   by the zoom gate or a draw cap). The latest and the maximum are kept.
 * - Scenario dispatch-to-KPI paint: `markScenarioDispatch(revision)` when a new
 *   scenario revision is committed, `markKpiPainted(revision)` after the KPI
 *   panel showing that revision has painted.
 * - Per-phase analysis timings, fed through the coordinator's `onTiming` seam.
 *
 * Storage and statistics
 * - Each series keeps the most recent `maxSamples` samples (default 500), oldest
 *   dropped first. Statistics describe that retained window.
 * - The first `warmup` samples of a series can be discarded (`setWarmup`). They
 *   are counted in `discarded` and never stored or checked against a budget.
 * - `percentile` uses the nearest-rank method: sort ascending, take the value at
 *   rank `ceil(p / 100 * n)` (1-based, clamped to 1..n). For n = 20 samples, p95
 *   is the 19th smallest. An empty series has no percentile (`null`).
 *
 * Budgets (`PERFORMANCE_BUDGET_EXCEEDED`)
 * - Viewport interaction and warm render: p95 at or below 100 ms (Requirement 3.3).
 * - Scenario dispatch to KPI paint: every sample at or below 500 ms, so the
 *   statistic is the maximum (Requirement 8.2).
 * - An exceeded budget appears in `summary.diagnostics` with the code
 *   `PERFORMANCE_BUDGET_EXCEEDED`. It is data only: nothing is thrown, logged,
 *   or blocked, and analysis is unaffected.
 *
 * Debug surface
 * - `installPerformanceDebugSurface()` defines the read-only `window.__floodPerf`
 *   with `getSummary()`, `getSamples(name)`, `getSeriesNames()`, and `reset()`.
 *   Playwright reads it with `page.evaluate`. It holds only durations, counts,
 *   and scenario revision numbers (no user input, coordinates, or identifiers),
 *   so it is harmless in production builds.
 */

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** Stable series names. They are also the `performance.measure` names. */
export const PERF_SERIES = Object.freeze({
  /** Cold first render of a map controller. No budget. */
  mapInitialRender: "flood-map:initial-render",
  /** Pan or zoom to rendered frame on a prepared map (Requirement 3.3). */
  mapViewportInteraction: "flood-map:viewport-interaction",
  /** Scenario, route, selection, or resize update on a prepared map. */
  mapWarmRender: "flood-map:warm-render",
  /** Scenario dispatch to the paint of the KPI panel for that revision (Requirement 8.2). */
  scenarioToKpiPaint: "flood-kpi:scenario-dispatch-to-paint",
  analysisTotal: "flood-analysis:total",
  analysisComponents: "flood-analysis:components",
  analysisKpis: "flood-analysis:kpis",
  analysisRanking: "flood-analysis:ranking",
  analysisRouting: "flood-analysis:routing",
  analysisDiagnosis: "flood-analysis:diagnosis",
});

export type PerfSeriesName = (typeof PERF_SERIES)[keyof typeof PERF_SERIES];

/** Names of the `performance.mark` entries this module adds. */
export const PERF_MARKS = Object.freeze({
  scenarioDispatch: "flood-kpi:scenario-dispatch",
  kpiPainted: "flood-kpi:painted",
});

export const PERFORMANCE_BUDGET_EXCEEDED = "PERFORMANCE_BUDGET_EXCEEDED" as const;

/** Name of the global debug object. */
export const PERF_DEBUG_GLOBAL = "__floodPerf";

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

export type BudgetStatistic = "p95" | "max";

export interface PerformanceBudget {
  readonly limitMs: number;
  readonly statistic: BudgetStatistic;
  /** Requirement the budget comes from, for diagnostics. */
  readonly requirement: string;
}

export const DEFAULT_BUDGETS: Readonly<Record<string, PerformanceBudget>> = Object.freeze({
  [PERF_SERIES.mapViewportInteraction]: { limitMs: 100, statistic: "p95", requirement: "3.3" },
  [PERF_SERIES.mapWarmRender]: { limitMs: 100, statistic: "p95", requirement: "3.3" },
  [PERF_SERIES.scenarioToKpiPaint]: { limitMs: 500, statistic: "max", requirement: "8.2" },
});

export const DEFAULT_MAX_SAMPLES = 500;
/** Pending scenario dispatches kept while waiting for their KPI paint. */
const MAX_PENDING_DISPATCHES = 64;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SampleDetail = Readonly<Record<string, string | number | boolean | null>>;

export interface PerfSample {
  readonly durationMs: number;
  /** Milliseconds on the recorder clock when the sample was recorded. */
  readonly at: number;
  readonly detail?: SampleDetail;
}

export interface SeriesSummary {
  readonly name: string;
  /** Samples currently retained (after warm-up discards and the storage bound). */
  readonly count: number;
  /** Samples seen since the last reset, including discarded and dropped ones. */
  readonly totalRecorded: number;
  /** Warm-up samples discarded. */
  readonly discarded: number;
  readonly warmupRemaining: number;
  readonly minMs: number | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly maxMs: number | null;
  readonly meanMs: number | null;
  readonly budget: PerformanceBudget | null;
  /** Retained samples above `budget.limitMs`; 0 without a budget. */
  readonly overBudgetSamples: number;
  readonly budgetExceeded: boolean;
}

export interface BudgetDiagnostic {
  readonly code: typeof PERFORMANCE_BUDGET_EXCEEDED;
  readonly series: string;
  readonly requirement: string;
  readonly statistic: BudgetStatistic;
  readonly limitMs: number;
  readonly observedMs: number;
  readonly sampleCount: number;
  readonly overBudgetSamples: number;
}

export interface CandidateCountsSummary {
  /** Renders recorded since the last reset. */
  readonly renders: number;
  readonly latest: Readonly<Record<string, number>> | null;
  /** Per-key maximum over all recorded renders. */
  readonly max: Readonly<Record<string, number>>;
}

export interface PerformanceSummary {
  readonly series: Readonly<Record<string, SeriesSummary>>;
  readonly counts: CandidateCountsSummary;
  readonly diagnostics: readonly BudgetDiagnostic[];
  /** Scenario dispatches still waiting for a KPI paint. */
  readonly pendingKpiDispatches: number;
}

export interface PerformanceRecorderOptions {
  readonly maxSamples?: number;
  /** Replaces `DEFAULT_BUDGETS`. */
  readonly budgets?: Readonly<Record<string, PerformanceBudget>>;
  /** Warm-up samples to discard per series name; `"*"` applies to every series without its own entry. */
  readonly warmup?: Readonly<Record<string, number>>;
  /** Clock in milliseconds. Defaults to `performance.now()`. */
  readonly now?: () => number;
  /** Add `performance.mark/measure` entries for the KPI series. Default true. */
  readonly emitEntries?: boolean;
}

/** Structural view of `MapRenderCounts`, so this module need not import the Leaflet controller. */
export interface MapCountsLike {
  readonly roads: number;
  readonly intersections: number;
  readonly floodedIntersections: number;
  readonly gauges: number;
  readonly routes: number;
  readonly endpoints: number;
  readonly thinned: { readonly roads: number; readonly intersections: number; readonly gauges: number };
  readonly zoom: number;
}

/** Structural view of `MapRenderTiming`. */
export interface MapTimingLike {
  readonly trigger: string;
  readonly warm: boolean;
  readonly durationMs: number;
  readonly applyMs: number;
  readonly counts: MapCountsLike;
}

/** Structural view of `AnalysisTiming` from the analysis coordinator. */
export interface AnalysisTimingLike {
  readonly scenarioRevision: number;
  readonly componentsMs: number;
  readonly kpisMs: number;
  readonly rankingMs: number;
  readonly routingMs: number;
  readonly diagnosisMs: number;
  readonly totalMs: number;
}

export interface PerformanceRecorder {
  /** Stores one duration. Returns false when it was ignored (invalid or discarded as warm-up). */
  recordSample(name: string, durationMs: number, detail?: SampleDetail): boolean;
  /** Records the visible candidate counts of one render (numbers only; others are ignored). */
  recordCandidateCounts(counts: Readonly<Record<string, number>>): void;
  recordMapRender(timing: MapTimingLike): void;
  recordAnalysisTiming(timing: AnalysisTimingLike): void;
  /** Starts the dispatch-to-KPI-paint measurement for `revision`. */
  markScenarioDispatch(revision: number): void;
  /**
   * Finishes the measurement for `revision` and records the sample. Pending
   * measurements for older revisions are dropped (their KPIs were superseded and
   * never painted). Returns the duration, or null when `revision` has no pending dispatch.
   */
  markKpiPainted(revision: number): number | null;
  /** Discards the first `count` samples of `name`, or of every series without its own setting when omitted. */
  setWarmup(count: number, name?: string): void;
  getSamples(name: string): readonly PerfSample[];
  getSeriesNames(): readonly string[];
  summarize(name: string): SeriesSummary;
  getSummary(): PerformanceSummary;
  /** Clears samples, counts, pending dispatches, and warm-up progress. Warm-up counts are kept. */
  reset(): void;
}

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

/**
 * Nearest-rank percentile of `samples` for `p` in [0, 100].
 * Rank = ceil(p / 100 * n), clamped to 1..n; p = 0 gives the minimum.
 * Returns null for an empty list, a non-finite or out-of-range `p`, or when
 * no sample is a finite number. The input is not modified.
 */
export function percentile(samples: readonly number[], p: number): number | null {
  if (!Number.isFinite(p) || p < 0 || p > 100) return null;
  const sorted = samples.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1] as number;
}

/** True when `durations` breach `budget` (p95 or max above the limit). Empty input never breaches. */
export function exceedsBudget(durations: readonly number[], budget: PerformanceBudget): boolean {
  const observed = budget.statistic === "max" ? percentile(durations, 100) : percentile(durations, 95);
  return observed !== null && observed > budget.limitMs;
}

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------

const defaultNow = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

interface Series {
  samples: PerfSample[];
  totalRecorded: number;
  discarded: number;
  warmupDone: number;
}

function sanitizeCount(count: number): number {
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export function createPerformanceRecorder(options: PerformanceRecorderOptions = {}): PerformanceRecorder {
  const maxSamples = Math.max(1, Math.floor(options.maxSamples ?? DEFAULT_MAX_SAMPLES));
  const budgets = options.budgets ?? DEFAULT_BUDGETS;
  const now = options.now ?? defaultNow;
  const emitEntries = options.emitEntries ?? true;

  const warmup = new Map<string, number>();
  for (const [name, count] of Object.entries(options.warmup ?? {})) warmup.set(name, sanitizeCount(count));

  const series = new Map<string, Series>();
  const pending = new Map<number, number>();
  let countRenders = 0;
  let countsLatest: Record<string, number> | null = null;
  let countsMax: Record<string, number> = {};

  const seriesFor = (name: string): Series => {
    let entry = series.get(name);
    if (entry === undefined) {
      entry = { samples: [], totalRecorded: 0, discarded: 0, warmupDone: 0 };
      series.set(name, entry);
    }
    return entry;
  };

  const warmupFor = (name: string): number => warmup.get(name) ?? warmup.get("*") ?? 0;

  const mark = (name: string): void => {
    if (!emitEntries || typeof performance === "undefined" || typeof performance.mark !== "function") return;
    try {
      performance.mark(name);
    } catch {
      // Timing is best effort.
    }
  };

  const measure = (name: string, start: number, end: number, detail: SampleDetail): void => {
    if (!emitEntries || typeof performance === "undefined" || typeof performance.measure !== "function") return;
    try {
      performance.measure(name, { start, end, detail });
    } catch {
      // Timing is best effort.
    }
  };

  const recordSample: PerformanceRecorder["recordSample"] = (name, durationMs, detail) => {
    if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return false;
    const entry = seriesFor(name);
    entry.totalRecorded += 1;
    if (entry.warmupDone < warmupFor(name)) {
      entry.warmupDone += 1;
      entry.discarded += 1;
      return false;
    }
    const sample: PerfSample = detail === undefined ? { durationMs, at: now() } : { durationMs, at: now(), detail };
    entry.samples.push(sample);
    if (entry.samples.length > maxSamples) entry.samples.splice(0, entry.samples.length - maxSamples);
    return true;
  };

  const summarize: PerformanceRecorder["summarize"] = (name) => {
    const entry = series.get(name);
    const durations = entry === undefined ? [] : entry.samples.map((sample) => sample.durationMs);
    const budget = budgets[name] ?? null;
    const overBudgetSamples = budget === null ? 0 : durations.filter((value) => value > budget.limitMs).length;
    const sum = durations.reduce((total, value) => total + value, 0);
    return {
      name,
      count: durations.length,
      totalRecorded: entry?.totalRecorded ?? 0,
      discarded: entry?.discarded ?? 0,
      warmupRemaining: Math.max(0, warmupFor(name) - (entry?.warmupDone ?? 0)),
      minMs: percentile(durations, 0),
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      maxMs: percentile(durations, 100),
      meanMs: durations.length === 0 ? null : sum / durations.length,
      budget,
      overBudgetSamples,
      budgetExceeded: budget !== null && exceedsBudget(durations, budget),
    };
  };

  const getSummary: PerformanceRecorder["getSummary"] = () => {
    const names = [...series.keys()].sort();
    const summaries: Record<string, SeriesSummary> = {};
    const diagnostics: BudgetDiagnostic[] = [];
    for (const name of names) {
      const summary = summarize(name);
      summaries[name] = summary;
      const budget = summary.budget;
      if (budget !== null && summary.budgetExceeded) {
        const observed = budget.statistic === "max" ? summary.maxMs : summary.p95Ms;
        diagnostics.push({
          code: PERFORMANCE_BUDGET_EXCEEDED,
          series: name,
          requirement: budget.requirement,
          statistic: budget.statistic,
          limitMs: budget.limitMs,
          observedMs: observed ?? 0,
          sampleCount: summary.count,
          overBudgetSamples: summary.overBudgetSamples,
        });
      }
    }
    return {
      series: summaries,
      counts: { renders: countRenders, latest: countsLatest === null ? null : { ...countsLatest }, max: { ...countsMax } },
      diagnostics,
      pendingKpiDispatches: pending.size,
    };
  };

  const recordCandidateCounts: PerformanceRecorder["recordCandidateCounts"] = (counts) => {
    const clean: Record<string, number> = {};
    for (const [key, value] of Object.entries(counts)) {
      if (typeof value === "number" && Number.isFinite(value)) clean[key] = value;
    }
    countRenders += 1;
    countsLatest = clean;
    for (const [key, value] of Object.entries(clean)) {
      const previous = countsMax[key];
      if (previous === undefined || value > previous) countsMax[key] = value;
    }
  };

  return {
    recordSample,
    recordCandidateCounts,

    recordMapRender(timing) {
      const name = !timing.warm
        ? PERF_SERIES.mapInitialRender
        : timing.trigger === "viewport"
          ? PERF_SERIES.mapViewportInteraction
          : PERF_SERIES.mapWarmRender;
      const { counts } = timing;
      recordSample(name, timing.durationMs, {
        trigger: timing.trigger,
        warm: timing.warm,
        applyMs: timing.applyMs,
        zoom: counts.zoom,
      });
      // Candidates are what the viewport query produced: drawn entities plus those left out by thinning.
      recordCandidateCounts({
        roads: counts.roads,
        intersections: counts.intersections,
        floodedIntersections: counts.floodedIntersections,
        gauges: counts.gauges,
        routes: counts.routes,
        endpoints: counts.endpoints,
        thinnedRoads: counts.thinned.roads,
        thinnedIntersections: counts.thinned.intersections,
        thinnedGauges: counts.thinned.gauges,
        candidateRoads: counts.roads + counts.thinned.roads,
        candidateIntersections: counts.intersections + counts.floodedIntersections + counts.thinned.intersections,
        candidateGauges: counts.gauges + counts.thinned.gauges,
        zoom: counts.zoom,
      });
    },

    recordAnalysisTiming(timing) {
      const detail: SampleDetail = { scenarioRevision: timing.scenarioRevision };
      recordSample(PERF_SERIES.analysisTotal, timing.totalMs, detail);
      recordSample(PERF_SERIES.analysisComponents, timing.componentsMs, detail);
      recordSample(PERF_SERIES.analysisKpis, timing.kpisMs, detail);
      recordSample(PERF_SERIES.analysisRanking, timing.rankingMs, detail);
      recordSample(PERF_SERIES.analysisRouting, timing.routingMs, detail);
      recordSample(PERF_SERIES.analysisDiagnosis, timing.diagnosisMs, detail);
    },

    markScenarioDispatch(revision) {
      if (!Number.isFinite(revision)) return;
      pending.set(revision, now());
      mark(PERF_MARKS.scenarioDispatch);
      while (pending.size > MAX_PENDING_DISPATCHES) {
        const oldest = pending.keys().next().value;
        if (oldest === undefined) break;
        pending.delete(oldest);
      }
    },

    markKpiPainted(revision) {
      const started = pending.get(revision);
      // Dispatches for older revisions never painted their own KPIs: they were superseded.
      for (const key of [...pending.keys()]) if (key <= revision) pending.delete(key);
      if (started === undefined) return null;
      const end = now();
      const duration = end - started;
      mark(PERF_MARKS.kpiPainted);
      measure(PERF_SERIES.scenarioToKpiPaint, started, end, { scenarioRevision: revision });
      recordSample(PERF_SERIES.scenarioToKpiPaint, duration, { scenarioRevision: revision });
      return duration;
    },

    setWarmup(count, name) {
      warmup.set(name ?? "*", sanitizeCount(count));
    },

    getSamples(name) {
      return (series.get(name)?.samples ?? []).slice();
    },

    getSeriesNames() {
      return [...series.keys()].sort();
    },

    summarize,
    getSummary,

    reset() {
      series.clear();
      pending.clear();
      countRenders = 0;
      countsLatest = null;
      countsMax = {};
    },
  };
}

/** Process-wide recorder used by the map controller and the app shell. */
export const performanceMarks: PerformanceRecorder = createPerformanceRecorder();

/** `onTiming` callback for `createAnalysisCoordinator`; recording never throws. */
export function createAnalysisTimingRecorder(
  recorder: PerformanceRecorder = performanceMarks,
): (timing: AnalysisTimingLike) => void {
  return (timing) => {
    try {
      recorder.recordAnalysisTiming(timing);
    } catch {
      // Instrumentation must never affect analysis.
    }
  };
}

/**
 * Calls `callback` after the frame that follows the current commit has been
 * painted (two animation frames). Falls back to a timer when
 * `requestAnimationFrame` does not exist or the document is hidden (hidden tabs
 * do not run animation frames). Returns a function that cancels the callback.
 */
export function afterNextPaint(callback: () => void): () => void {
  let cancelled = false;
  const run = (): void => {
    if (!cancelled) callback();
  };
  const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
  if (typeof requestAnimationFrame !== "function" || hidden) {
    const timer = setTimeout(run, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }
  let second: number | null = null;
  const first = requestAnimationFrame(() => {
    second = requestAnimationFrame(run);
  });
  return () => {
    cancelled = true;
    cancelAnimationFrame(first);
    if (second !== null) cancelAnimationFrame(second);
  };
}

// ---------------------------------------------------------------------------
// Debug surface
// ---------------------------------------------------------------------------

export interface PerformanceDebugSurface {
  getSummary(): PerformanceSummary;
  getSamples(name: string): readonly PerfSample[];
  getSeriesNames(): readonly string[];
  /** Clears all samples and pending measurements (call after warm-up). */
  reset(): void;
}

/**
 * Defines the read-only global `window.__floodPerf` (a frozen object on a
 * non-writable property). Safe to call more than once; the later call replaces
 * the recorder. Returns the surface, or null when there is no `window`.
 */
export function installPerformanceDebugSurface(
  recorder: PerformanceRecorder = performanceMarks,
  target: object | undefined = typeof window === "undefined" ? undefined : window,
): PerformanceDebugSurface | null {
  if (target === undefined) return null;
  const surface: PerformanceDebugSurface = Object.freeze({
    getSummary: () => recorder.getSummary(),
    getSamples: (name: string) => recorder.getSamples(name),
    getSeriesNames: () => recorder.getSeriesNames(),
    reset: () => recorder.reset(),
  });
  try {
    Object.defineProperty(target, PERF_DEBUG_GLOBAL, {
      value: surface,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  } catch {
    return null;
  }
  return surface;
}
