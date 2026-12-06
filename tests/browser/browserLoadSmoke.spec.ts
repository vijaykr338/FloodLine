/**
 * Production-preview browser smoke tests (tasks 13.1 and 13.2).
 *
 * Load smoke (13.1) - Requirements: 3.4 (map and keyboard-reachable endpoint controls), 8.1 (KPI
 * labels), 9.1 (all 477 gauges ranked), 11.3 (production preview, no uncaught browser errors),
 * 11.4 (audited graph counts and validation status).
 *
 * Scenario interaction (13.2) - Requirements: 4.1 (presets and severity), 4.4 (invalid input
 * preserved), 5.1 and 5.3 (preset catalog, Clear Conditions), 5.4 (Custom and reset), 6.1 and 6.5
 * (routes, no-route), 7.3 (diagnosis revision), 8.1 and 8.2 (KPI change), 11.5 (two-second
 * interaction budget). Endpoint ids and expected values come from `scenarioFixtures.ts`, which
 * recomputes them with the production pure modules from the shipped graph asset.
 *
 * Runs against `vite preview` of the built `dist/` (see playwright.config.ts), never a dev server.
 */
import { expect, test, type Page } from "@playwright/test";

import {
  AUDITED,
  GRAPH_READY_TIMEOUT_MS,
  REQUIRED_KPIS,
  collectBrowserErrors,
  resetToBlankScenario,
  openApp,
  parseCount,
  readMapBounds,
  settleMap,
  waitForGraphReady,
  type BrowserErrorCollector,
} from "./helpers";
import { CUSTOM_INPUT, formatDistance, loadScenarioFixtures } from "./scenarioFixtures";
import type { EndpointPair, ScenarioFixtures } from "./scenarioFixtures";
import type { LiveKpis } from "../../src/analysis/fragmentationKpis";
import { PRESET_DEFINITIONS, getPreset, presetLabel, scenarioInputForPreset } from "../../src/scenario/presetCatalog";
import type { PresetId, ScenarioInput } from "../../src/scenario/scenarioTypes";

test.describe("production preview load smoke", () => {
  test.describe.configure({ timeout: 60_000 });

  let browserErrors: BrowserErrorCollector;

  test.beforeEach(async ({ page }) => {
    browserErrors = collectBrowserErrors(page);
    await openApp(page);
    await waitForGraphReady(page, GRAPH_READY_TIMEOUT_MS);
  });

  test.afterEach(() => {
    browserErrors.assertNone();
  });

  test("loads the audited graph and reports validated counts", async ({ page }) => {
    await expect(page.getByTestId("app-phase")).toHaveAttribute("data-graph-ready", "true");
    await expect(page.getByTestId("graph-validation-status")).toContainText("Validated");

    const counts = AUDITED.counts;
    for (const [key, expected] of Object.entries(counts)) {
      const cell = page.getByTestId(`graph-count-${key}`);
      await expect(cell).toHaveText(expected.toLocaleString("en-US"));
      expect(parseCount(await cell.textContent())).toBe(expected);
    }
    await expect(page.getByTestId("graph-error")).toHaveCount(0);
  });

  test("renders the map with the audited bounds in view, and the legend", async ({ page }) => {
    const map = page.getByTestId("map-view");
    await expect(map).toHaveAttribute("data-map-ready", "true");
    await expect(page.getByTestId("map-canvas")).toBeVisible();
    await expect(page.locator(".leaflet-container")).toHaveCount(1);

    // Content drawn on the first render: roads and flood gauges from the audited graph.
    expect(Number(await map.getAttribute("data-road-count"))).toBeGreaterThan(0);
    expect(Number(await map.getAttribute("data-gauge-count"))).toBeGreaterThan(0);

    // The fitted view covers the audited bounds without being a far wider view.
    // The demo scenario frames its route corridor once routes arrive; reset to the whole network.
    await expect(page.getByTestId("route-telemetry")).toBeVisible();
    await page.getByTestId("map-reset-view").click();
    await settleMap(page);
    const { minLat, maxLat, minLon, maxLon } = AUDITED.bounds;
    const view = await readMapBounds(page);
    expect(view.south).toBeLessThanOrEqual(minLat);
    expect(view.north).toBeGreaterThanOrEqual(maxLat);
    expect(view.west).toBeLessThanOrEqual(minLon);
    expect(view.east).toBeGreaterThanOrEqual(maxLon);
    expect(view.north - view.south).toBeLessThan((maxLat - minLat) * 2.5);
    expect(view.east - view.west).toBeLessThan((maxLon - minLon) * 2.5);

    const legend = page.getByTestId("map-legend");
    await expect(legend).toBeVisible();
    // The legend is collapsed by default so the map stays clear; open it to read the entries.
    await expect(legend.locator("details")).not.toHaveAttribute("open", "");
    await legend.locator("summary").click();
    for (const id of ["dry", "frontier", "submerged", "baseline-route", "flood-safe-route", "flooded-intersection", "gauge"]) {
      await expect(legend.locator(`[data-legend-id="${id}"]`)).toBeVisible();
    }
  });

  test("offers keyboard-operable endpoint controls", async ({ page }) => {
    for (const name of ["Origin intersection", "Destination intersection"]) {
      const combobox = page.getByRole("combobox", { name });
      await expect(combobox).toBeVisible();
      await expect(combobox).toBeEnabled();
    }
    await page.getByTestId("map-center-tools").locator("summary").click();
    await expect(page.getByTestId("map-center-origin")).toBeVisible();
    await expect(page.getByTestId("map-center-destination")).toBeVisible();
  });

  test("shows all eight required KPIs with values", async ({ page }) => {
    await expect(page.getByTestId("kpi-panel")).toBeVisible();
    for (const { key, label } of REQUIRED_KPIS) {
      const kpi = page.getByTestId(`kpi-${key}`);
      await expect(kpi, `KPI ${key}`).toContainText(label);
      // A computed number, not the explicit unavailable state.
      await expect(kpi, `KPI ${key} value`).not.toHaveAttribute("data-value", "unavailable");
    }
    await expect(page.getByTestId("kpi-totalIntersections")).toHaveAttribute(
      "data-value",
      String(AUDITED.counts.intersections),
    );
    await expect(page.getByTestId("kpi-unavailable-note")).toHaveCount(0);
  });

  test("ranks all 477 gauges", async ({ page }) => {
    await expect(page.getByTestId("gauge-ranking-count")).toContainText(`${AUDITED.counts.gauges} gauges`);
    const ranking = page.getByTestId("gauge-ranking");
    await expect(ranking).toBeAttached();
    await expect(ranking.locator('tr[data-testid^="gauge-row-"]')).toHaveCount(AUDITED.counts.gauges);
  });
});

// ===========================================================================
// Scenario interaction (task 13.2)
// ===========================================================================

/** Requirement 11.5: a scenario or route interaction must show its result within two seconds. */
const BUDGET_MS = 2_000;
const BUDGET = { timeout: BUDGET_MS } as const;

const HELENE = scenarioInputForPreset("helene-peak");
const EXTREME = scenarioInputForPreset("extreme-surge");
const CLEAR = scenarioInputForPreset("clear-conditions");

/** Helene Historic Peak's intensities with a different severity: what the severity control produces. */
function customInput(severity: number): ScenarioInput {
  return {
    severity,
    presetId: "custom",
    nodeIntensity: HELENE.nodeIntensity,
    roadIntensity: HELENE.roadIntensity,
  };
}

async function revisionOf(page: Page): Promise<number> {
  return Number(await page.getByTestId("app-phase").getAttribute("data-scenario-revision"));
}

async function expectRevision(page: Page, revision: number): Promise<void> {
  await expect(page.getByTestId("app-phase")).toHaveAttribute("data-scenario-revision", String(revision), BUDGET);
}

/**
 * Runs the last user action `act`, then `result` (an assertion on the visible outcome), and checks
 * that the outcome appeared within the two-second budget measured from the end of the action.
 */
async function withinBudget(act: () => Promise<void>, result: () => Promise<void>): Promise<void> {
  await act();
  const started = Date.now();
  await result();
  const elapsed = Date.now() - started;
  expect(elapsed, `the result took ${elapsed} ms; the interaction budget is ${BUDGET_MS} ms`).toBeLessThanOrEqual(BUDGET_MS);
}

async function setSeverityText(page: Page, text: string): Promise<void> {
  const input = page.getByTestId("severity-input");
  await input.fill(text);
  await input.press("Enter");
}

/** Types an audited intersection id into an endpoint combobox and confirms it with Enter. */
async function selectEndpoint(page: Page, name: "Origin intersection" | "Destination intersection", id: number): Promise<void> {
  const combobox = page.getByRole("combobox", { name });
  await combobox.focus();
  await combobox.press("ControlOrMeta+a");
  await combobox.pressSequentially(String(id));
  await combobox.press("Enter");
  await expect(combobox).toHaveValue(new RegExp(`^Intersection ${id} `));
}

async function selectOrigin(page: Page, id: number): Promise<void> {
  await selectEndpoint(page, "Origin intersection", id);
}

async function selectDestination(page: Page, id: number): Promise<void> {
  await selectEndpoint(page, "Destination intersection", id);
}

async function readKpis(page: Page): Promise<LiveKpis> {
  const entries = await Promise.all(
    REQUIRED_KPIS.map(async ({ key }) => [key, Number(await page.getByTestId(`kpi-${key}`).getAttribute("data-value"))] as const),
  );
  return Object.fromEntries(entries) as unknown as LiveKpis;
}

/** Every Live KPI shows the production-computed value for `expected`, within the budget. */
async function expectKpis(page: Page, expected: LiveKpis): Promise<void> {
  for (const { key } of REQUIRED_KPIS) {
    await expect
      .poll(async () => Number(await page.getByTestId(`kpi-${key}`).getAttribute("data-value")), {
        message: `KPI ${key}`,
        timeout: BUDGET_MS,
      })
      .toBeCloseTo(expected[key as keyof LiveKpis], 4);
  }
}

/**
 * Records, in the page, every DOM change that shows a route or diagnosis revision different from
 * the current scenario revision. Results from an older revision must never be visible (Req 6.6, 7.3).
 */
async function watchForStaleResults(page: Page): Promise<void> {
  await page.evaluate(() => {
    const target = window as unknown as { __staleObservations?: string[] };
    const seen: string[] = [];
    target.__staleObservations = seen;
    const check = (): void => {
      const app = document.querySelector('[data-testid="app-phase"]')?.getAttribute("data-scenario-revision") ?? "";
      for (const element of document.querySelectorAll('[data-testid^="route-metrics-"]')) {
        const shown = element.getAttribute("data-scenario-revision") ?? "";
        if (shown !== app) seen.push(`${element.getAttribute("data-testid")} shows revision ${shown} at app revision ${app}`);
      }
      const diagnosis = document.querySelector('[data-testid="diagnosis-revision"] strong')?.textContent?.trim();
      if (diagnosis !== undefined && diagnosis !== app) seen.push(`diagnosis shows revision ${diagnosis} at app revision ${app}`);
    };
    new MutationObserver(check).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  });
}

async function expectNoStaleResults(page: Page): Promise<void> {
  const seen = await page.evaluate(() => (window as unknown as { __staleObservations?: string[] }).__staleObservations);
  expect(seen, "watchForStaleResults must be installed first").toBeDefined();
  expect(seen, `Results from an older scenario revision were visible:\n${(seen ?? []).join("\n")}`).toEqual([]);
}

/**
 * The route cards, comparison, and isolation diagnosis show exactly the production result for
 * `pair` under `input`, stamped with `revision`.
 */
async function expectRoutes(
  page: Page,
  fixtures: ScenarioFixtures,
  pair: EndpointPair,
  input: ScenarioInput,
  revision: number,
): Promise<void> {
  const baseline = fixtures.expectedBaselineRoute(pair, input);
  const floodSafe = fixtures.expectedFloodSafeRoute(pair, input);
  expect(baseline, "fixture pairs always have a baseline route").not.toBeNull();

  for (const [kind, route] of [
    ["baseline", baseline],
    ["flood-safe", floodSafe],
  ] as const) {
    if (route === null) continue;
    await expect(page.getByTestId(`route-card-${kind}`)).toHaveAttribute("data-state", "found", BUDGET);
    const metrics = page.getByTestId(`route-metrics-${kind}`);
    await expect(metrics).toHaveAttribute("data-scenario-revision", String(revision), BUDGET);
    await expect(metrics).toContainText(formatDistance(route.totalDistanceM), BUDGET);
    await expect(metrics).toHaveAttribute("data-origin-id", String(pair.originId));
    await expect(metrics).toHaveAttribute("data-destination-id", String(pair.destinationId));
  }
  await expect(page.getByTestId("route-stale")).toHaveCount(0);

  const diagnosisPanel = page.getByTestId("diagnosis-status");
  if (floodSafe === null) {
    await expect(page.getByTestId("route-card-flood-safe")).toHaveAttribute("data-state", "no-route", BUDGET);
    await expect(page.getByTestId("route-no-route-flood-safe")).toContainText("avoids the submerged roads", BUDGET);
    await expect(page.getByTestId("route-comparison-line")).toContainText("no flood-safe route exists");

    const diagnosis = fixtures.expectedDiagnosis(pair, input);
    expect(diagnosis, "a no-route result between valid endpoints always has a diagnosis").not.toBeNull();
    await expect(page.locator("#isolation-diagnosis")).toBeVisible();
    await expect(diagnosisPanel).toHaveAttribute("data-status", "available", BUDGET);
    await expect(diagnosisPanel).toHaveAttribute("data-stale", "false");
    await expect(page.getByTestId("diagnosis-revision")).toContainText(`scenario revision ${revision}.`);
    await expect(page.getByTestId("diagnosis-reachable-count")).toContainText(
      diagnosis === null ? "" : diagnosis.reachableFromOriginCount.toLocaleString("en-US"),
    );
    await expect(diagnosisPanel).toContainText(`Blocking roads (${(diagnosis?.blockingRoadCount ?? 0).toLocaleString("en-US")})`);
    await expect(page.getByTestId("route-diagnosis-summary")).toBeVisible();
  } else {
    await expect(page.getByTestId("route-no-route-flood-safe")).toHaveCount(0);
    await expect(page.getByTestId("route-diagnosis-summary")).toHaveCount(0);
    await expect(diagnosisPanel).toHaveAttribute("data-status", "not-needed", BUDGET);
  }
}

test.describe("scenario interaction on the production preview", () => {
  test.describe.configure({ timeout: 90_000 });

  let browserErrors: BrowserErrorCollector;
  let fixtures: ScenarioFixtures;

  test.beforeAll(() => {
    fixtures = loadScenarioFixtures();
  });

  test.beforeEach(async ({ page }) => {
    browserErrors = collectBrowserErrors(page);
    await openApp(page);
    await waitForGraphReady(page, GRAPH_READY_TIMEOUT_MS);
    await resetToBlankScenario(page);
  });

  test.afterEach(() => {
    browserErrors.assertNone();
  });

  test("preset, severity, keyboard endpoints, KPIs, routes and isolation diagnosis respond within 2 s", async ({ page }) => {
    await watchForStaleResults(page);
    const start = await revisionOf(page);
    const initial = await readKpis(page);
    expect(initial.floodedIntersections).toBe(0);
    expect(initial.floodedRoadCount).toBe(0);

    // Preset: Live KPIs change (Req 4.1, 8.2, 11.5).
    await withinBudget(
      () => page.getByTestId("preset-select").selectOption("helene-peak").then(() => undefined),
      () => expectRevision(page, start + 1),
    );
    await expectKpis(page, fixtures.expectedKpis(HELENE));
    const major = await readKpis(page);
    expect(major.floodedIntersections).toBeGreaterThan(initial.floodedIntersections);
    expect(major.floodedRoadCount).toBeGreaterThan(initial.floodedRoadCount);
    await expect(page.getByTestId("active-configuration")).toContainText("Helene Historic Peak");

    // Severity down: the flooded road KPI changes, the configuration becomes Custom.
    await withinBudget(
      () => setSeverityText(page, "30"),
      () => expectRevision(page, start + 2),
    );
    await expectKpis(page, fixtures.expectedKpis(customInput(30)));
    const low = await readKpis(page);
    expect(low.floodedRoadCount, "a lower severity changes the flooded road KPI").not.toBe(major.floodedRoadCount);
    await expect(page.getByTestId("active-configuration")).toContainText("Custom");

    // Severity up again to the severity the endpoint pairs were chosen for.
    await withinBudget(
      () => setSeverityText(page, String(CUSTOM_INPUT.severity)),
      () => expectRevision(page, start + 3),
    );
    await expectKpis(page, fixtures.expectedKpis(CUSTOM_INPUT));
    const high = await readKpis(page);
    expect(high.floodedRoadCount, "a higher severity changes the flooded road KPI").not.toBe(low.floodedRoadCount);
    expect(high.floodedRoadLengthM).toBeGreaterThan(low.floodedRoadLengthM);

    // Keyboard endpoints, route pair: both routes appear and the flood-safe route is a detour.
    await selectOrigin(page, fixtures.routePair.originId);
    await expect(page.getByTestId("route-needs-endpoints")).toBeVisible();
    await withinBudget(
      () => selectDestination(page, fixtures.routePair.destinationId),
      () => expect(page.getByTestId("route-card-flood-safe")).toHaveAttribute("data-state", "found", BUDGET),
    );
    await expectRoutes(page, fixtures, fixtures.routePair, CUSTOM_INPUT, start + 3);
    await expect(page.getByTestId("telemetry-detour")).toContainText("+");
    await expect(page.getByTestId("diagnosis-status")).toHaveAttribute("data-status", "not-needed");

    // Keyboard endpoints, isolation pair: explicit no-route state and the isolation diagnosis.
    await selectOrigin(page, fixtures.isolationPair.originId);
    await withinBudget(
      () => selectDestination(page, fixtures.isolationPair.destinationId),
      () => expect(page.getByTestId("route-no-route-flood-safe")).toBeVisible(BUDGET),
    );
    await expectRoutes(page, fixtures, fixtures.isolationPair, CUSTOM_INPUT, start + 3);
    await expect(page.getByTestId("route-card-baseline")).toHaveAttribute("data-state", "found");

    expect(await revisionOf(page), "selecting endpoints must not change the scenario revision").toBe(start + 3);
    await expectNoStaleResults(page);
  });

  test("Clear Conditions restores severity 0, the baseline KPIs, and clears route and isolation annotations", async ({ page }) => {
    const start = await revisionOf(page);
    const baselineKpis = await readKpis(page);

    await page.getByTestId("preset-select").selectOption("helene-peak");
    await expectRevision(page, start + 1);
    await selectOrigin(page, fixtures.isolationPair.originId);
    await withinBudget(
      () => selectDestination(page, fixtures.isolationPair.destinationId),
      () => expect(page.getByTestId("route-no-route-flood-safe")).toBeVisible(BUDGET),
    );
    await expectRoutes(page, fixtures, fixtures.isolationPair, HELENE, start + 1);
    expect((await readKpis(page)).floodedIntersections).toBeGreaterThan(0);

    await withinBudget(
      () => page.getByTestId("clear-conditions").click(),
      () => expectRevision(page, start + 2),
    );
    await expect(page.getByTestId("severity-input")).toHaveValue("0", BUDGET);
    await expect(page.getByTestId("severity-range")).toHaveValue("0");
    await expect(page.getByTestId("active-configuration")).toContainText("Clear Conditions");
    await expectKpis(page, baselineKpis);
    const cleared = await readKpis(page);
    expect(cleared.floodedIntersections).toBe(0);
    expect(cleared.floodedRoadCount).toBe(0);
    expect(cleared.floodedRoadLengthM).toBe(0);

    // Route and isolation annotations are gone; the routes are recomputed for the cleared scenario.
    await expect(page.getByTestId("route-no-route-flood-safe")).toHaveCount(0, BUDGET);
    await expect(page.getByTestId("route-diagnosis-summary")).toHaveCount(0);
    await expect(page.getByTestId("diagnosis-empty")).toBeVisible();
    await expectRoutes(page, fixtures, fixtures.isolationPair, CLEAR, start + 2);

    // Clear Conditions is idempotent: a second request changes nothing.
    await page.getByTestId("clear-conditions").click();
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    expect(await revisionOf(page)).toBe(start + 2);
    await expectKpis(page, baselineKpis);
  });

  test("lists the four presets, shows each preset's parameters, and tracks Custom with a reset option", async ({ page }) => {
    const select = page.getByTestId("preset-select");
    await expect(select.locator("option")).toHaveText(PRESET_DEFINITIONS.map((preset) => presetLabel(preset)));
    expect(await select.locator("option").evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value))).toEqual([
      "clear-conditions",
      "moderate-surge",
      "helene-peak",
      "extreme-surge",
    ]);
    // The same four presets are one-click pills in the header.
    await expect(page.getByTestId("preset-pills").getByRole("button")).toHaveText([
      /Clear \(0\)$/,
      /Moderate Surge \(40\)$/,
      /Helene Historic Peak \(75\)$/,
      /Extreme Surge \(100\)$/,
    ]);

    let revision = await revisionOf(page);
    const nonZeroPresets: PresetId[] = ["moderate-surge", "helene-peak", "extreme-surge"];
    for (const id of nonZeroPresets) {
      const preset = getPreset(id);
      revision += 1;
      await withinBudget(
        () => select.selectOption(id).then(() => undefined),
        () => expectRevision(page, revision),
      );
      await expect(page.getByTestId("active-configuration")).toContainText(preset.name);
      await expect(page.getByTestId("active-configuration")).toContainText(`Severity ${preset.severity}`);
      await expect(page.getByTestId(`preset-pill-${id}`)).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByTestId("severity-input")).toHaveValue(String(preset.severity));
      await expect(page.getByTestId("severity-range")).toHaveValue(String(preset.severity));
      await expect(select).toHaveValue(id);
      await expect(page.getByTestId("reset-to-preset")).toHaveCount(0);
      await expectKpis(page, fixtures.expectedKpis(scenarioInputForPreset(id)));
      expect((await readKpis(page)).floodedIntersections, `${preset.name} floods intersections`).toBeGreaterThan(0);
    }

    // Changing severity after a preset makes the configuration Custom and offers a reset (Req 5.4).
    revision += 1;
    await withinBudget(
      () => setSeverityText(page, "70"),
      () => expectRevision(page, revision),
    );
    await expect(page.getByTestId("active-configuration")).toContainText("Custom");
    await expect(page.getByTestId("preset-pill-custom")).toHaveText("Custom (70)");
    await expect(page.getByTestId("reset-to-preset")).toHaveText("Reset to Extreme Surge");
    await expect(select).toHaveValue("extreme-surge");
    await expect(page.getByTestId("active-configuration")).toContainText("Severity 70");
    expect(EXTREME.severity).toBe(100);

    revision += 1;
    await withinBudget(
      () => page.getByTestId("reset-to-preset").click(),
      () => expectRevision(page, revision),
    );
    await expect(page.getByTestId("active-configuration")).toContainText("Extreme Surge");
    await expect(page.getByTestId("severity-input")).toHaveValue("100");
    await expect(page.getByTestId("reset-to-preset")).toHaveCount(0);

    // Back to Clear Conditions: severity 0 and no flooding.
    revision += 1;
    await select.selectOption("clear-conditions");
    await expectRevision(page, revision);
    await expect(page.getByTestId("severity-input")).toHaveValue("0");
    await expectKpis(page, fixtures.expectedKpis(CLEAR));
  });

  test("invalid severity input is rejected and every result stays unchanged", async ({ page }) => {
    const start = await revisionOf(page);
    await page.getByTestId("preset-select").selectOption("helene-peak");
    await expectRevision(page, start + 1);
    await selectOrigin(page, fixtures.isolationPair.originId);
    await selectDestination(page, fixtures.isolationPair.destinationId);
    await expectRoutes(page, fixtures, fixtures.isolationPair, HELENE, start + 1);
    await expect(page.getByTestId("scenario-error")).toHaveCount(0);

    const snapshot = async () => ({
      revision: await revisionOf(page),
      kpis: await readKpis(page),
      configuration: await page.getByTestId("active-configuration").innerText(),
      severity: await page.getByTestId("severity-input").inputValue(),
      routes: await page.getByTestId("route-comparison").innerText(),
      diagnosis: await page.locator("#isolation-diagnosis").innerText(),
    });
    const before = await snapshot();
    expect(before.revision).toBe(start + 1);
    expect(before.severity).toBe(String(HELENE.severity));

    for (const bad of ["150", "-5", "abc"]) {
      await withinBudget(
        () => setSeverityText(page, bad),
        () => expect(page.getByTestId("scenario-error")).toBeVisible(BUDGET),
      );
      await expect(page.getByTestId("scenario-error"), `message for "${bad}"`).toContainText("0 through 100");
      await expect(page.getByTestId("severity-input")).toHaveValue(String(HELENE.severity));
      // Let any (unexpected) recomputation finish before comparing.
      await page.waitForTimeout(300);
      expect(await snapshot(), `state after rejected input "${bad}"`).toEqual(before);
    }

    // A valid value is accepted, clears the error, and advances the revision.
    await withinBudget(
      () => setSeverityText(page, "70"),
      () => expectRevision(page, start + 2),
    );
    await expect(page.getByTestId("scenario-error")).toHaveCount(0);
    await expect(page.getByTestId("severity-input")).toHaveValue("70");
    await expectRoutes(page, fixtures, fixtures.isolationPair, customInput(70), start + 2);
  });

  test("route and diagnosis results are recomputed for each scenario revision and never show an older one", async ({ page }) => {
    await watchForStaleResults(page);
    let revision = await revisionOf(page);
    const pair = fixtures.routePair;

    await selectOrigin(page, pair.originId);
    await withinBudget(
      () => selectDestination(page, pair.destinationId),
      () => expect(page.getByTestId("route-card-flood-safe")).toHaveAttribute("data-state", "found", BUDGET),
    );
    await expectRoutes(page, fixtures, pair, CLEAR, revision);
    const clearDistance = await page.getByTestId("route-metrics-flood-safe").innerText();

    const steps: readonly { readonly name: string; readonly input: ScenarioInput; readonly act: () => Promise<void> }[] = [
      { name: "Helene Historic Peak preset", input: HELENE, act: () => page.getByTestId("preset-select").selectOption("helene-peak").then(() => undefined) },
      { name: "severity 30 on the slider", input: customInput(30), act: () => page.getByTestId("severity-range").fill("30") },
      { name: "severity 80 in the field", input: CUSTOM_INPUT, act: () => setSeverityText(page, "80") },
      { name: "Extreme Surge preset", input: EXTREME, act: () => page.getByTestId("preset-select").selectOption("extreme-surge").then(() => undefined) },
      { name: "Clear Conditions", input: CLEAR, act: () => page.getByTestId("clear-conditions").click() },
    ];

    const floodSafeText = new Map<string, string>();
    for (const step of steps) {
      revision += 1;
      await withinBudget(step.act, () => expectRevision(page, revision));
      await expectRoutes(page, fixtures, pair, step.input, revision);
      await expectKpis(page, fixtures.expectedKpis(step.input));
      if (fixtures.expectedFloodSafeRoute(pair, step.input) !== null) {
        floodSafeText.set(step.name, await page.getByTestId("route-metrics-flood-safe").innerText());
      }
    }

    // The detour at severity 80 differs from the unflooded route and from the severity-30 route
    // (no road is submerged at 30), so the cards cannot have kept an older revision's metrics.
    expect(floodSafeText.get("severity 80 in the field")).toBeDefined();
    expect(floodSafeText.get("severity 80 in the field")).not.toBe(clearDistance);
    expect(floodSafeText.get("severity 30 on the slider")).toBe(clearDistance);
    expect(floodSafeText.get("Clear Conditions")).toBe(clearDistance);

    await expectNoStaleResults(page);
  });
});
