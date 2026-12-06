/**
 * Warm viewport and KPI performance budgets (task 14.2; Requirements 3.3, 8.2, 11.6).
 *
 * Budgets asserted against the production preview, using the `window.__floodPerf` debug surface
 * from `src/performance/performanceMarks.ts` (task 14.1):
 *   - Requirement 3.3: p95 warm viewport interaction-to-render latency <= 100 ms
 *                      (series `flood-map:viewport-interaction`).
 *   - Requirement 8.2: every scenario dispatch-to-KPI-paint sample <= 500 ms
 *                      (series `flood-kpi:scenario-dispatch-to-paint`).
 *   - Requirement 11.6: a failed budget fails the release check with the failing budget name and
 *                      the diagnostic table in the message.
 *
 * Reference_Device (requirements.md glossary): desktop Chromium, four logical CPU cores, 8 GB RAM,
 * 1440x900 viewport. This spec pins the browser and the viewport (`test.use` below). The 4 core /
 * 8 GB hardware is the INTENDED machine and cannot be pinned from a test: results from any other
 * machine are indicative only. Slower CI machines can scale both limits with
 * `PERF_BUDGET_SCALE` (a positive number, default 1). The scale is never applied silently: it is
 * printed in the diagnostics and added as a test annotation whenever it is not 1.
 *
 * Procedure
 *   1. Load the app and wait for graph-ready.
 *   2. Warm-up: 5 pan/zoom interactions and 3 severity changes, then `__floodPerf.reset()`.
 *      The cold first render and warm-up renders therefore never enter a budget.
 *   3. Measured severity phase at the whole-network view: 18 severity changes (presets and typed
 *      custom values, consecutive values always differ, so the KPIs change), each waited for until
 *      its KPI paint sample exists.
 *   4. Measured viewport phase under the most severe preset (the most non-dry roads to keep when
 *      thinning): 45 pan/zoom interactions (mouse drags in all directions, arrow keys, zoom
 *      buttons from the whole-network view to street level, zoom out, reset), each waited for until
 *      its viewport sample exists and the map has settled.
 *   5. Read the samples, compute nearest-rank percentiles (same function as the recorder), print
 *      the diagnostics table, and assert budgets and minimum sample counts. The minimums make a
 *      vacuous pass (no samples) impossible.
 *
 * Runs against `vite preview` of the built `dist/` (see playwright.config.ts).
 */
import { expect, test, type Page } from "@playwright/test";

import {
  GRAPH_READY_TIMEOUT_MS,
  collectBrowserErrors,
  openApp,
  resetToBlankScenario,
  setSeverityText,
  waitForGraphReady,
  type BrowserErrorCollector,
} from "./helpers";
import {
  DEFAULT_BUDGETS,
  PERF_SERIES,
  percentile,
  type PerformanceDebugSurface,
  type PerformanceSummary,
} from "../../src/performance/performanceMarks";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Reference_Device viewport (requirements.md glossary). */
const REFERENCE_VIEWPORT = { width: 1440, height: 900 } as const;

const VIEWPORT_SERIES = PERF_SERIES.mapViewportInteraction;
const KPI_SERIES = PERF_SERIES.scenarioToKpiPaint;

/** Minimum measured samples, so the budget checks cannot pass without data. */
const MIN_VIEWPORT_SAMPLES = 30;
const MIN_KPI_SAMPLES = 15;

/** Longest wait for one interaction or KPI paint to be recorded. A miss is a failure, not a retry. */
const SAMPLE_WAIT_MS = 10_000;

function readBudgetScale(): number {
  const raw = process.env["PERF_BUDGET_SCALE"];
  if (raw === undefined || raw.trim() === "") return 1;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`PERF_BUDGET_SCALE must be a positive number, got "${raw}"`);
  }
  return value;
}

const BUDGET_SCALE = readBudgetScale();

const VIEWPORT_BUDGET = DEFAULT_BUDGETS[VIEWPORT_SERIES];
const KPI_BUDGET = DEFAULT_BUDGETS[KPI_SERIES];
if (VIEWPORT_BUDGET === undefined || KPI_BUDGET === undefined) {
  throw new Error("performanceMarks.DEFAULT_BUDGETS must define the viewport and KPI budgets");
}
const VIEWPORT_LIMIT_MS = VIEWPORT_BUDGET.limitMs * BUDGET_SCALE;
const KPI_LIMIT_MS = KPI_BUDGET.limitMs * BUDGET_SCALE;

// ---------------------------------------------------------------------------
// Page access to the debug surface
// ---------------------------------------------------------------------------

type PerfWindow = Window & { __floodPerf: PerformanceDebugSurface };

async function sampleCount(page: Page, series: string): Promise<number> {
  return page.evaluate((name) => (window as unknown as PerfWindow).__floodPerf.getSamples(name).length, series);
}

async function waitForSampleBeyond(page: Page, series: string, before: number, what: string): Promise<void> {
  try {
    await page.waitForFunction(
      ([name, count]) => (window as unknown as PerfWindow).__floodPerf.getSamples(name as string).length > (count as number),
      [series, before] as const,
      { timeout: SAMPLE_WAIT_MS, polling: 50 },
    );
  } catch (error) {
    throw new Error(`No new "${series}" sample after ${what} within ${SAMPLE_WAIT_MS} ms (had ${before}): ${String(error)}`);
  }
}

async function resetPerf(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as PerfWindow).__floodPerf.reset());
}

interface PerfSnapshot {
  readonly samples: Readonly<Record<string, readonly number[]>>;
  /** Viewport samples with their detail (trigger, applyMs, zoom), in recording order. */
  readonly viewportDetails: readonly { readonly durationMs: number; readonly detail?: Readonly<Record<string, unknown>> }[];
  readonly summary: PerformanceSummary;
}

async function readPerf(page: Page): Promise<PerfSnapshot> {
  return page.evaluate((viewportSeries) => {
    const perf = (window as unknown as PerfWindow).__floodPerf;
    const samples: Record<string, number[]> = {};
    for (const name of perf.getSeriesNames()) samples[name] = perf.getSamples(name).map((sample) => sample.durationMs);
    const viewportDetails = perf.getSamples(viewportSeries).map((sample) => ({
      durationMs: sample.durationMs,
      ...(sample.detail === undefined ? {} : { detail: { ...sample.detail } }),
    }));
    return { samples, viewportDetails, summary: perf.getSummary() };
  }, VIEWPORT_SERIES);
}

// ---------------------------------------------------------------------------
// Low-overhead page reads
//
// The measured interactions run on the page's main thread, so the harness must not add work next
// to them. These helpers do their polling inside one page-side callback (no selector-engine DOM
// walks, no per-poll round trips) and run only between interactions.
// ---------------------------------------------------------------------------

/** Resolves once the map's render counter has not changed for `quietMs`. Fails after 10 s of rendering. */
async function settleQuiet(page: Page, quietMs = 250): Promise<void> {
  await page.evaluate(
    ({ quiet, limit }) =>
      new Promise<void>((resolve, reject) => {
        const element = document.querySelector<HTMLElement>('[data-testid="map-view"]');
        if (element === null) {
          reject(new Error("map-view is missing"));
          return;
        }
        const startedAt = performance.now();
        let last = element.dataset["renderCount"];
        let stableSince = startedAt;
        const timer = setInterval(() => {
          const now = performance.now();
          const current = element.dataset["renderCount"];
          if (current !== last) {
            last = current;
            stableSince = now;
          } else if (now - stableSince >= quiet) {
            clearInterval(timer);
            resolve();
          }
          if (now - startedAt > limit) {
            clearInterval(timer);
            reject(new Error(`The map kept rendering for ${limit} ms and never settled`));
          }
        }, 50);
      }),
    { quiet: quietMs, limit: 10_000 },
  );
}

async function readRevision(page: Page): Promise<number> {
  return page.evaluate(() =>
    Number(document.querySelector<HTMLElement>('[data-testid="app-phase"]')?.dataset["scenarioRevision"] ?? Number.NaN),
  );
}

async function waitForRevisionBeyond(page: Page, revision: number, what: string): Promise<void> {
  try {
    await page.waitForFunction(
      (previous) =>
        Number(document.querySelector<HTMLElement>('[data-testid="app-phase"]')?.dataset["scenarioRevision"] ?? Number.NaN) > previous,
      revision,
      { timeout: 5_000, polling: 50 },
    );
  } catch (error) {
    throw new Error(`Scenario revision did not advance beyond ${revision} after ${what}: ${String(error)}`);
  }
}
// ---------------------------------------------------------------------------
// Interactions
// ---------------------------------------------------------------------------

type DragDirection = "left" | "right" | "up" | "down" | "down-right" | "up-left";
type ArrowKey = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown";

interface ViewportStep {
  readonly label: string;
  readonly run: (page: Page) => Promise<void>;
}

const DRAG_VECTOR: Readonly<Record<DragDirection, { readonly dx: number; readonly dy: number }>> = {
  left: { dx: -220, dy: 0 },
  right: { dx: 220, dy: 0 },
  up: { dx: 0, dy: -160 },
  down: { dx: 0, dy: 160 },
  "down-right": { dx: 180, dy: 120 },
  "up-left": { dx: -180, dy: -120 },
};

/** The map box is fixed for the whole run (fixed viewport), so it is measured once per page. */
const mapBoxes = new WeakMap<Page, { readonly x: number; readonly y: number; readonly width: number; readonly height: number }>();

const drag = (direction: DragDirection): ViewportStep => ({
  label: `drag ${direction}`,
  run: async (page) => {
    let box = mapBoxes.get(page);
    if (box === undefined) {
      const measured = await page.getByTestId("map-canvas").boundingBox();
      if (measured === null) throw new Error("map canvas has no bounding box");
      box = measured;
      mapBoxes.set(page, box);
    }
    const { dx, dy } = DRAG_VECTOR[direction];
    // Start near the middle of the map, clear of the control overlay in the corner.
    const startX = box.x + box.width * 0.5;
    const startY = box.y + box.height * 0.55;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + dx, startY + dy, { steps: 10 });
    await page.mouse.up();
  },
});

const key = (name: ArrowKey): ViewportStep => ({
  label: `key ${name}`,
  run: async (page) => {
    await page.getByTestId("map-canvas").focus();
    await page.keyboard.press(name);
  },
});

const zoomIn: ViewportStep = { label: "zoom in", run: (page) => page.getByTestId("map-zoom-in").click() };
const zoomOut: ViewportStep = { label: "zoom out", run: (page) => page.getByTestId("map-zoom-out").click() };
const resetView: ViewportStep = { label: "reset view", run: (page) => page.getByTestId("map-reset-view").click() };

/** Five interactions that exercise every code path once (drag, key, zoom both ways, reset). */
const WARM_UP_VIEWPORT_STEPS: readonly ViewportStep[] = [zoomIn, drag("left"), key("ArrowDown"), zoomOut, resetView];

/**
 * 45 measured interactions. The whole-network view is dense (roads are thinned to a draw cap); the
 * zoom-ins walk to street level, where intersections and flooded intersections are drawn too.
 */
const MEASURED_VIEWPORT_STEPS: readonly ViewportStep[] = [
  // Whole-network view.
  drag("left"),
  drag("right"),
  drag("up"),
  drag("down"),
  drag("down-right"),
  key("ArrowRight"),
  key("ArrowDown"),
  key("ArrowLeft"),
  key("ArrowUp"),
  resetView,
  // Regional zoom.
  zoomIn,
  drag("up-left"),
  drag("right"),
  key("ArrowUp"),
  key("ArrowRight"),
  zoomIn,
  drag("down"),
  drag("left"),
  key("ArrowLeft"),
  key("ArrowDown"),
  zoomOut,
  zoomIn,
  // Street level.
  zoomIn,
  zoomIn,
  zoomIn,
  drag("right"),
  drag("up"),
  drag("down-right"),
  drag("up-left"),
  key("ArrowRight"),
  key("ArrowUp"),
  key("ArrowLeft"),
  key("ArrowDown"),
  zoomOut,
  drag("left"),
  drag("down"),
  zoomOut,
  zoomOut,
  zoomOut,
  drag("right"),
  drag("up"),
  zoomOut,
  zoomOut,
  key("ArrowRight"),
  resetView,
];

/** Runs one viewport interaction and waits until its render sample exists and the map is quiet. */
async function viewportInteraction(page: Page, step: ViewportStep): Promise<void> {
  const before = await sampleCount(page, VIEWPORT_SERIES);
  await step.run(page);
  await waitForSampleBeyond(page, VIEWPORT_SERIES, before, step.label);
  await settleQuiet(page, 250);
}

// ---------------------------------------------------------------------------
// Severity changes
// ---------------------------------------------------------------------------

type SeverityStep =
  | { readonly kind: "preset"; readonly id: "clear-conditions" | "moderate-surge" | "helene-peak" | "extreme-surge" }
  | { readonly kind: "text"; readonly value: number };

const preset = (id: Extract<SeverityStep, { kind: "preset" }>["id"]): SeverityStep => ({ kind: "preset", id });
const typed = (value: number): SeverityStep => ({ kind: "text", value });

/** Preset severities are 0, 40, 75 and 100. Consecutive effective severities always differ. */
const WARM_UP_SEVERITY_STEPS: readonly SeverityStep[] = [preset("moderate-surge"), typed(55), preset("helene-peak")];

const MEASURED_SEVERITY_STEPS: readonly SeverityStep[] = [
  preset("moderate-surge"), // 40
  typed(50),
  preset("helene-peak"), // 75
  typed(72),
  typed(20),
  preset("extreme-surge"), // 85
  typed(40),
  preset("clear-conditions"), // 0
  typed(58),
  preset("moderate-surge"), // 40
  typed(90),
  preset("helene-peak"), // 75
  typed(10),
  typed(75),
  preset("clear-conditions"), // 0
  typed(33),
  preset("helene-peak"), // 75
  preset("extreme-surge"), // 100, the scenario the viewport phase runs under
];

async function readKpiValue(page: Page, key: "floodedRoadCount" | "fragmentationIndex"): Promise<string> {
  return page.evaluate(
    (testId) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.dataset["value"] ?? "missing",
    `kpi-${key}`,
  );
}

/** Applies one severity change and waits for the new revision and its KPI paint sample. */
async function severityChange(page: Page, step: SeverityStep): Promise<void> {
  const revision = await readRevision(page);
  const before = await sampleCount(page, KPI_SERIES);
  if (step.kind === "preset") await page.getByTestId("preset-select").selectOption(step.id);
  else await setSeverityText(page, String(step.value));
  const what = step.kind === "preset" ? `preset ${step.id}` : `severity ${step.value}`;
  await waitForRevisionBeyond(page, revision, what);
  await waitForSampleBeyond(page, KPI_SERIES, before, what);
  await settleQuiet(page, 250);
}

// ---------------------------------------------------------------------------
// Statistics and diagnostics
// ---------------------------------------------------------------------------

interface SeriesStats {
  readonly name: string;
  readonly count: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly max: number | null;
}

function statsFor(name: string, samples: readonly number[]): SeriesStats {
  return { name, count: samples.length, p50: percentile(samples, 50), p95: percentile(samples, 95), max: percentile(samples, 100) };
}

const fmt = (value: number | null): string => (value === null ? "n/a" : value.toFixed(1));

function table(rows: readonly (readonly string[])[]): string {
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => (row[column] ?? "").length))) ?? [];
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ").trimEnd()).join("\n");
}

// ===========================================================================
// Test
// ===========================================================================

// Tracing snapshots the DOM around every action, which adds main-thread work next to the measured
// renders (the default config traces on failure). Diagnostics are attached as text instead.
test.use({ viewport: REFERENCE_VIEWPORT, trace: "off" });

test.describe("performance budgets on the Reference_Device profile (Req 3.3, 8.2, 11.6)", () => {
  test.describe.configure({ timeout: 300_000 });

  let browserErrors: BrowserErrorCollector;

  test.beforeEach(async ({ page }) => {
    browserErrors = collectBrowserErrors(page);
    await openApp(page);
    await waitForGraphReady(page, GRAPH_READY_TIMEOUT_MS);
    await resetToBlankScenario(page);
  });

  test("warm viewport p95 <= 100 ms and every KPI update <= 500 ms", async ({ page }, testInfo) => {
    expect(page.viewportSize(), "Reference_Device viewport").toEqual(REFERENCE_VIEWPORT);
    await settleQuiet(page);

    // --- Warm-up -------------------------------------------------------------
    for (const step of WARM_UP_VIEWPORT_STEPS) await viewportInteraction(page, step);
    for (const step of WARM_UP_SEVERITY_STEPS) await severityChange(page, step);
    const warmUp = await readPerf(page);
    const warmUpViewport = warmUp.samples[VIEWPORT_SERIES]?.length ?? 0;
    const warmUpKpi = warmUp.samples[KPI_SERIES]?.length ?? 0;
    await resetPerf(page);
    expect((await readPerf(page)).summary.series[VIEWPORT_SERIES]?.count ?? 0, "samples are cleared after warm-up").toBe(0);

    // --- Measured: severity changes, at the whole-network view ---------------
    await page.getByTestId("map-reset-view").click();
    await settleQuiet(page);
    const floodedValues = new Set<string>();
    const fragmentationValues = new Set<string>();
    const floodedSequence: string[] = [];
    for (const step of MEASURED_SEVERITY_STEPS) {
      await severityChange(page, step);
      const flooded = await readKpiValue(page, "floodedRoadCount");
      floodedSequence.push(flooded);
      floodedValues.add(flooded);
      fragmentationValues.add(await readKpiValue(page, "fragmentationIndex"));
    }

    // --- Measured: pan/zoom under the most severe scenario --------------------
    await settleQuiet(page);
    const candidatesAtFullView = (await readPerf(page)).summary.counts.latest;
    for (const step of MEASURED_VIEWPORT_STEPS) await viewportInteraction(page, step);
    await settleQuiet(page);

    // --- Read and report -------------------------------------------------------
    const measured = await readPerf(page);
    const viewportSamples = measured.samples[VIEWPORT_SERIES] ?? [];
    const kpiSamples = measured.samples[KPI_SERIES] ?? [];
    const viewport = statsFor(VIEWPORT_SERIES, viewportSamples);
    const kpi = statsFor(KPI_SERIES, kpiSamples);

    const failures: string[] = [];
    if (viewport.count < MIN_VIEWPORT_SAMPLES) {
      failures.push(`sample-count:${VIEWPORT_SERIES} (${viewport.count} < ${MIN_VIEWPORT_SAMPLES} samples)`);
    }
    if (kpi.count < MIN_KPI_SAMPLES) failures.push(`sample-count:${KPI_SERIES} (${kpi.count} < ${MIN_KPI_SAMPLES} samples)`);
    if (viewport.p95 === null || viewport.p95 > VIEWPORT_LIMIT_MS) {
      failures.push(`${VIEWPORT_SERIES} p95 ${fmt(viewport.p95)} ms > ${VIEWPORT_LIMIT_MS} ms (Requirement 3.3)`);
    }
    if (kpi.max === null || kpi.max > KPI_LIMIT_MS) {
      failures.push(`${KPI_SERIES} max ${fmt(kpi.max)} ms > ${KPI_LIMIT_MS} ms (Requirement 8.2)`);
    }
    // The audited data floods all or none of its gauge-linked roads around severity 40 to 50, so the
    // flooded-road KPI flips between two values. Require enough flips to show the KPIs really change.
    const kpiTransitions = floodedSequence.filter((value, index) => index > 0 && value !== floodedSequence[index - 1]).length;
    if (kpiTransitions < 5) {
      failures.push(`scenario-effect: the flooded-road-count KPI changed only ${kpiTransitions} times over ${MEASURED_SEVERITY_STEPS.length} severity changes`);
    }

    const seriesRows: (readonly string[])[] = [["series", "samples", "p50 ms", "p95 ms", "max ms", "budget"]];
    for (const name of Object.keys(measured.samples).sort()) {
      const stats = statsFor(name, measured.samples[name] ?? []);
      const budget = DEFAULT_BUDGETS[name];
      const budgetText =
        budget === undefined
          ? "-"
          : `${budget.statistic} <= ${budget.limitMs * BUDGET_SCALE} ms (Req ${budget.requirement})${
              name === VIEWPORT_SERIES || name === KPI_SERIES ? "" : ", informational"
            }`;
      seriesRows.push([name, String(stats.count), fmt(stats.p50), fmt(stats.p95), fmt(stats.max), budgetText]);
    }
    const slowest = [...measured.viewportDetails]
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, 5)
      .map((sample) => `${fmt(sample.durationMs)} @ z${String(sample.detail?.["zoom"] ?? "?")}, ${fmt(Number(sample.detail?.["applyMs"] ?? Number.NaN))}`)
      .join("; ");
    const candidates = candidatesAtFullView === null ? "n/a" : JSON.stringify(candidatesAtFullView);
    const diagnostics = [
      "Performance diagnostics (task 14.2)",
      `profile: Reference_Device (desktop Chromium ${REFERENCE_VIEWPORT.width}x${REFERENCE_VIEWPORT.height}); intended hardware 4 cores / 8 GB, other machines are indicative`,
      `budget scale: ${BUDGET_SCALE}${BUDGET_SCALE === 1 ? "" : " (NOT the default; limits above are scaled)"}`,
      `warm-up: ${WARM_UP_VIEWPORT_STEPS.length} pan/zoom + ${WARM_UP_SEVERITY_STEPS.length} severity changes (recorded ${warmUpViewport} viewport and ${warmUpKpi} KPI samples, discarded by reset)`,
      `measured steps: ${MEASURED_SEVERITY_STEPS.length} severity changes, ${MEASURED_VIEWPORT_STEPS.length} viewport interactions`,
      `sample counts: viewport ${viewport.count} (min ${MIN_VIEWPORT_SAMPLES}), KPI ${kpi.count} (min ${MIN_KPI_SAMPLES})`,
      `viewport p95 ${fmt(viewport.p95)} ms (limit ${VIEWPORT_LIMIT_MS}); KPI p95 ${fmt(kpi.p95)} ms, max ${fmt(kpi.max)} ms (limit ${KPI_LIMIT_MS})`,
      `KPI changes between consecutive severity steps: flooded roads ${kpiTransitions} changes (${floodedValues.size} distinct values), fragmentation index ${fragmentationValues.size} distinct values`,
      `visible candidate counts at full zoom-out (latest render, Extreme Surge): ${candidates}`,
      `visible candidate maximum over the run: ${JSON.stringify(measured.summary.counts.max)}`,
      `page-reported budget diagnostics (unscaled): ${
        measured.summary.diagnostics.length === 0
          ? "none"
          : measured.summary.diagnostics.map((d) => `${d.code}:${d.series}`).join(", ")
      }`,
      `flooded-road-count KPI after each severity change: ${floodedSequence.join(", ")}`,
      `slowest viewport samples (ms @ zoom, applyMs): ${slowest}`,
      `failing budgets: ${failures.length === 0 ? "none" : failures.join("; ")}`,
      "",
      table(seriesRows),
    ].join("\n");

    console.log(diagnostics);
    testInfo.annotations.push({ type: "performance", description: diagnostics });
    if (BUDGET_SCALE !== 1) {
      testInfo.annotations.push({
        type: "budget-scale",
        description: `PERF_BUDGET_SCALE=${BUDGET_SCALE}: limits are ${BUDGET_SCALE}x the release budgets`,
      });
    }
    await testInfo.attach("performance-diagnostics.txt", { body: diagnostics, contentType: "text/plain" });

    // --- Assertions -------------------------------------------------------------
    expect(failures, `Failing budgets:\n${failures.join("\n")}\n\n${diagnostics}`).toEqual([]);
    browserErrors.assertNone();
  });
});
