/**
 * Map, route overlay, gauge selection, and failure-recovery browser tests (task 13.3).
 *
 * Requirements covered
 * - 3.2  Map viewport changes (keyboard zoom, arrow keys, drag, reset) update the visible layers
 *        without reloading the page.
 * - 3.5  The map and layer counts follow the scenario overlay; coordinate-omission warnings stay
 *        out of the way (production data has none, so only the "no omissions" state is observable).
 * - 6.6  After a scenario change no route overlay from an older result stays on the map.
 * - 2.3, 11.6  A failed or rejected graph load is contained: the error phase shows the details,
 *        keeps scenario, route, selection, map, KPI and ranking controls unavailable with the
 *        stated reason, and recovery (Try again / Reload page) reaches graph-ready again.
 * - 2.4  A WebAssembly trap is not reachable from the production preview, so it is covered by
 *        `tests/integration/relateDbTrap.test.ts` through the adapter's injectable module. This
 *        file covers the same user-facing recovery path (error phase, reload-only recovery) with
 *        the asset provenance failures that share it.
 *
 * Controlled assets, no production seams: failure states are produced by serving a modified copy
 * of the real manifest or records file through Playwright `page.route`. The app code is the
 * production build; nothing in `src/` knows a test is running. The tampered records get a fresh
 * byte length and SHA-256 in the manifest (node `crypto`), so the asset provenance check passes and
 * the graph contract validator is what rejects them.
 *
 * Runs against `vite preview` of the built `dist/` (see playwright.config.ts).
 */
import { createHash } from "node:crypto";

import { expect, test, type Page, type Route } from "@playwright/test";

import {
  AUDITED,
  GRAPH_READY_TIMEOUT_MS,
  boundsCenter,
  collectBrowserErrors,
  openApp,
  parseCount,
  readMapState,
  readScenarioRevision,
  resetToBlankScenario,
  selectEndpoint,
  setSeverityText,
  settleMap,
  waitForGraphError,
  waitForGraphReady,
  type BrowserErrorCollector,
  type MapState,
} from "./helpers";
import { CUSTOM_INPUT, loadScenarioFixtures } from "./scenarioFixtures";
import type { EndpointPair, ScenarioFixtures } from "./scenarioFixtures";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import { scenarioInputForPreset } from "../../src/scenario/presetCatalog";
import type { ScenarioInput } from "../../src/scenario/scenarioTypes";

const HELENE = scenarioInputForPreset("helene-peak");
const CLEAR = scenarioInputForPreset("clear-conditions");

/** Requirement 11.5 interaction budget; map redraws after a scenario change must also fit it. */
const BUDGET = { timeout: 2_000 } as const;

/** `MapView` draws at most this many roads per render (DEFAULT_VIEWPORT_LIMITS.maxRoads). */
const MAX_DRAWN_ROADS = 2_500;

// ===========================================================================
// Shared helpers
// ===========================================================================

type WindowWithMarker = Window & { __pageMarker?: string };

/** Puts a value on `window`; it survives only while the page document is not reloaded. */
async function plantPageMarker(page: Page): Promise<string> {
  const token = `alive-${Math.random().toString(36).slice(2)}`;
  await page.evaluate((value) => {
    (window as WindowWithMarker).__pageMarker = value;
  }, token);
  return token;
}

async function readPageMarker(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (window as WindowWithMarker).__pageMarker);
}

/** Counts main-frame navigations from now on. A client-side interaction must not cause one. */
function countNavigations(page: Page): () => number {
  let count = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) count += 1;
  });
  return () => count;
}

function spanOf(state: MapState): { readonly lat: number; readonly lon: number } {
  return { lat: state.bounds.north - state.bounds.south, lon: state.bounds.east - state.bounds.west };
}

/** Clicks Zoom in until the map is at least at `target`, returning the settled state. */
async function zoomInTo(page: Page, target: number): Promise<MapState> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const state = await settleMap(page);
    if (state.zoom >= target) return state;
    await page.getByTestId("map-zoom-in").click();
    await expect.poll(async () => (await readMapState(page)).zoom, { message: "zoom after Zoom in" }).toBeGreaterThan(state.zoom);
  }
  return settleMap(page);
}

/** Roads and intersections of a scenario, computed with the production classifier. */
function overlayStats(fixtures: ScenarioFixtures, input: ScenarioInput) {
  const overlay = classifyScenario(fixtures.snapshot, input, 1);
  let frontier = 0;
  for (const status of overlay.roadState.values()) if (status === "frontier") frontier += 1;
  return {
    overlay,
    submerged: overlay.submergedRoadOrdinals.length,
    frontier,
    flooded: overlay.floodedIntersectionIds.length,
  };
}

/**
 * The drawn road counts of the whole-network view follow the scenario. Non-dry roads are kept first
 * when the map thins a dense view, so while they fit under the draw cap the numbers are exact;
 * above it they are only bounded by the scenario's totals.
 */
async function expectDrawnRoadStatuses(
  page: Page,
  expected: { readonly submerged: number; readonly frontier: number },
  timeoutMs = 2_000,
): Promise<MapState> {
  const exact = expected.submerged + expected.frontier <= MAX_DRAWN_ROADS;
  await expect
    .poll(
      async () => {
        const state = await readMapState(page);
        if (exact) return `${state.submergedRoadCount}/${state.frontierRoadCount}`;
        const ok =
          state.submergedRoadCount <= expected.submerged &&
          state.frontierRoadCount <= expected.frontier &&
          (expected.submerged === 0 || state.submergedRoadCount > 0);
        return ok ? "bounded" : `${state.submergedRoadCount}/${state.frontierRoadCount}`;
      },
      { message: `drawn submerged/frontier roads (expected ${expected.submerged}/${expected.frontier})`, timeout: timeoutMs },
    )
    .toBe(exact ? `${expected.submerged}/${expected.frontier}` : "bounded");
  return settleMap(page);
}

// ===========================================================================
// Map viewport, layers, gauge selection, routes (production data, graph-ready)
// ===========================================================================

test.describe("map viewport, layers, gauge selection and route overlays", () => {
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

  test("viewport changes update the map without reloading the page (Req 3.2)", async ({ page }) => {
    const marker = await plantPageMarker(page);
    const navigations = countNavigations(page);
    const status = page.getByTestId("map-control-status");

    // Dry roads and plain intersections are the graph mesh, which is off by default (see demoDefaults.spec.ts).
    await page.getByTestId("map-legend").locator("summary").click();
    await page.getByTestId("map-mesh-toggle").check();
    await page.getByTestId("map-legend").locator("summary").click();

    const initial = await settleMap(page);
    expect(initial.zoom, "the fitted whole-network view is below the intersection zoom gate").toBeLessThan(14);
    expect(initial.intersectionCount, "intersections are hidden at the whole-network zoom").toBe(0);
    expect(initial.roadCount).toBeGreaterThan(0);
    expect(initial.gaugeCount).toBeGreaterThan(0);

    // --- Zoom in: smaller view, more detail, one more render, same document.
    await page.getByTestId("map-zoom-in").click();
    await expect(status).toHaveText("Zoomed the map in.");
    await expect.poll(async () => (await readMapState(page)).zoom).toBeGreaterThan(initial.zoom);
    const zoomed = await settleMap(page);
    expect(zoomed.renderCount).toBeGreaterThan(initial.renderCount);
    expect(spanOf(zoomed).lat).toBeLessThan(spanOf(initial).lat);
    expect(spanOf(zoomed).lon).toBeLessThan(spanOf(initial).lon);
    // Zooming about the center keeps the new view inside the old one.
    expect(zoomed.bounds.south).toBeGreaterThanOrEqual(initial.bounds.south);
    expect(zoomed.bounds.north).toBeLessThanOrEqual(initial.bounds.north);
    expect(zoomed.bounds.west).toBeGreaterThanOrEqual(initial.bounds.west);
    expect(zoomed.bounds.east).toBeLessThanOrEqual(initial.bounds.east);

    // --- Keep zooming to street level: intersections appear and the drawn set changes.
    const street = await zoomInTo(page, 14);
    expect(street.zoom).toBeGreaterThanOrEqual(14);
    expect(street.intersectionCount, "intersections are drawn from zoom 14").toBeGreaterThan(0);
    expect(street.gaugeCount).toBeLessThanOrEqual(initial.gaugeCount);
    expect(street.roadCount).not.toBe(initial.roadCount);
    await expect(page.getByTestId("map-summary")).toContainText("In view:");

    // --- Zoom out.
    await page.getByTestId("map-zoom-out").click();
    await expect(status).toHaveText("Zoomed the map out.");
    await expect.poll(async () => (await readMapState(page)).zoom).toBeLessThan(street.zoom);
    const out = await settleMap(page);
    expect(spanOf(out).lat).toBeGreaterThan(spanOf(street).lat);

    // --- Arrow keys on the focused map pan the view.
    await page.getByTestId("map-canvas").focus();
    const beforeArrows = await settleMap(page);
    for (let press = 0; press < 3; press += 1) await page.keyboard.press("ArrowRight");
    await expect.poll(async () => (await readMapState(page)).bounds.west).toBeGreaterThan(beforeArrows.bounds.west);
    for (let press = 0; press < 3; press += 1) await page.keyboard.press("ArrowUp");
    await expect.poll(async () => (await readMapState(page)).bounds.north).toBeGreaterThan(beforeArrows.bounds.north);
    const afterArrows = await settleMap(page);
    expect(afterArrows.zoom, "arrow keys pan without changing the zoom").toBe(beforeArrows.zoom);
    expect(afterArrows.renderCount).toBeGreaterThan(beforeArrows.renderCount);
    // Mercator stretches latitude slightly with distance, so the span is equal only approximately.
    expect(spanOf(afterArrows).lat).toBeCloseTo(spanOf(beforeArrows).lat, 3);

    // --- Dragging the map pans it too.
    const box = await page.getByTestId("map-canvas").boundingBox();
    expect(box, "map canvas must have a box").not.toBeNull();
    const startX = (box?.x ?? 0) + (box?.width ?? 0) * 0.6;
    const startY = (box?.y ?? 0) + (box?.height ?? 0) * 0.6;
    const beforeDrag = await settleMap(page);
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX - 160, startY - 60, { steps: 12 });
    await page.mouse.up();
    await expect.poll(async () => (await readMapState(page)).bounds.west).toBeGreaterThan(beforeDrag.bounds.west);
    const afterDrag = await settleMap(page);
    expect(afterDrag.bounds.south, "dragging up moves the view south").toBeLessThan(beforeDrag.bounds.south);
    expect(afterDrag.renderCount).toBeGreaterThan(beforeDrag.renderCount);

    // --- Reset returns to the audited whole-network view.
    await page.getByTestId("map-reset-view").click();
    await expect(status).toHaveText("Map view reset to the full road network.");
    await expect.poll(async () => (await readMapState(page)).zoom).toBe(initial.zoom);
    const reset = await settleMap(page);
    const { minLat, maxLat, minLon, maxLon } = AUDITED.bounds;
    expect(reset.bounds.south).toBeLessThanOrEqual(minLat);
    expect(reset.bounds.north).toBeGreaterThanOrEqual(maxLat);
    expect(reset.bounds.west).toBeLessThanOrEqual(minLon);
    expect(reset.bounds.east).toBeGreaterThanOrEqual(maxLon);
    expect(reset.intersectionCount).toBe(0);

    // --- None of it reloaded the page, and the app is still graph-ready.
    expect(await readPageMarker(page), "the document must not have been replaced").toBe(marker);
    expect(navigations()).toBe(0);
    await expect(page.getByTestId("app-phase")).toHaveAttribute("data-graph-ready", "true");
    await expect(page.getByTestId("map-view")).toHaveAttribute("data-map-ready", "true");
  });

  test("visible layers follow each scenario change (Req 3.5, 4.1)", async ({ page }) => {
    const marker = await plantPageMarker(page);
    const start = await readScenarioRevision(page);

    const clear = await settleMap(page);
    expect(clear.submergedRoadCount).toBe(0);
    expect(clear.frontierRoadCount).toBe(0);
    expect(clear.floodedIntersectionCount).toBe(0);
    await expect(page.getByTestId("map-warning"), "the production graph has no coordinate omissions").toHaveCount(0);

    // Helene Historic Peak: submerged and frontier roads appear.
    const major = overlayStats(fixtures, HELENE);
    expect(major.submerged).toBeGreaterThan(0);
    await page.getByTestId("preset-select").selectOption("helene-peak");
    await expect(page.getByTestId("app-phase")).toHaveAttribute("data-scenario-revision", String(start + 1), BUDGET);
    const afterMajor = await expectDrawnRoadStatuses(page, major);
    expect(afterMajor.renderCount).toBeGreaterThan(clear.renderCount);
    expect(afterMajor.submergedRoadCount).toBeGreaterThan(0);
    await expect(page.getByTestId("map-summary")).toContainText(
      `Scenario: ${major.flooded.toLocaleString("en-US")} flooded intersection`,
    );

    // A lower severity floods fewer roads; the drawn counts follow.
    const low = overlayStats(fixtures, { ...HELENE, severity: 30, presetId: "custom" });
    expect(low.submerged).not.toBe(major.submerged);
    await setSeverityText(page, "30");
    await expect(page.getByTestId("app-phase")).toHaveAttribute("data-scenario-revision", String(start + 2), BUDGET);
    const afterLow = await expectDrawnRoadStatuses(page, low);
    expect(afterLow.submergedRoadCount).not.toBe(afterMajor.submergedRoadCount);

    // Back to Helene Historic Peak, then zoom to flooded intersections linked to a gauge.
    await page.getByTestId("preset-select").selectOption("helene-peak");
    await expect(page.getByTestId("app-phase")).toHaveAttribute("data-scenario-revision", String(start + 3), BUDGET);
    await expectDrawnRoadStatuses(page, major);

    const floodedGauge = [...fixtures.indexes.floodIntersectionByHwmId].find(
      ([, intersectionId]) => major.overlay.nodeState.get(intersectionId) === "flooded",
    );
    expect(floodedGauge, "Helene Historic Peak floods at least one gauge-linked intersection").toBeDefined();
    const [hwmId] = floodedGauge ?? [0];
    await page.getByTestId(`gauge-row-${hwmId}`).getByRole("button").click();
    const detail = await zoomInTo(page, 12);
    expect(detail.floodedIntersectionCount, "flooded intersections are drawn from zoom 12").toBeGreaterThan(0);

    // Clear Conditions removes every flooded road and intersection from the map.
    await page.getByTestId("clear-conditions").click();
    await expect(page.getByTestId("app-phase")).toHaveAttribute("data-scenario-revision", String(start + 4), BUDGET);
    await expect
      .poll(async () => {
        const state = await readMapState(page);
        return [state.submergedRoadCount, state.frontierRoadCount, state.floodedIntersectionCount].join("/");
      }, BUDGET)
      .toBe("0/0/0");

    expect(await readPageMarker(page)).toBe(marker);
  });

  test("selecting a gauge marks its row, centers the map on it, and announces it (Req 3.4, 9.1)", async ({ page }) => {
    const initial = await settleMap(page);
    const gauges = [...fixtures.indexes.floodIntersectionByHwmId].map(([hwmId, intersectionId]) => {
      const node = fixtures.indexes.intersectionById.get(intersectionId);
      if (node === undefined) throw new Error(`gauge ${hwmId} links to unknown intersection ${intersectionId}`);
      return { hwmId, intersectionId, lat: node.lat, lon: node.lon };
    });
    const center = boundsCenter(initial.bounds);
    const distance = (g: { lat: number; lon: number }): number => Math.hypot(g.lat - center.lat, g.lon - center.lon);
    const ordered = [...gauges].sort((a, b) => distance(b) - distance(a));
    const first = ordered[0];
    const second = ordered[Math.floor(ordered.length / 2)];
    if (first === undefined || second === undefined) throw new Error("the graph has no gauges");
    expect(distance(first), "the first gauge is far enough from the view center to prove a pan").toBeGreaterThan(0.1);

    const expectCenteredOn = async (gauge: { lat: number; lon: number }): Promise<void> => {
      await expect
        .poll(
          async () => {
            const at = boundsCenter((await readMapState(page)).bounds);
            return Math.max(Math.abs(at.lat - gauge.lat), Math.abs(at.lon - gauge.lon));
          },
          { message: "map center distance to the gauge (degrees)" },
        )
        .toBeLessThan(0.03);
    };

    const rowOf = (hwmId: number) => page.getByTestId(`gauge-row-${hwmId}`);
    const buttonOf = (hwmId: number) => rowOf(hwmId).getByRole("button", { name: `Select gauge ${hwmId}` });

    await expect(rowOf(first.hwmId)).toHaveAttribute("data-selected", "false");
    await buttonOf(first.hwmId).click();

    // Row: selected state as text, a data marker, and aria-pressed.
    await expect(rowOf(first.hwmId)).toHaveAttribute("data-selected", "true");
    await expect(rowOf(first.hwmId)).toContainText("Selected");
    await expect(buttonOf(first.hwmId)).toHaveAttribute("aria-pressed", "true");
    // Map: centered on the linked intersection, view moved from where it was.
    await expectCenteredOn(first);
    const moved = await settleMap(page);
    expect(moved.renderCount).toBeGreaterThan(initial.renderCount);
    expect(Math.abs(boundsCenter(moved.bounds).lon - center.lon) + Math.abs(boundsCenter(moved.bounds).lat - center.lat)).toBeGreaterThan(0.05);
    expect(moved.zoom, "selecting a gauge pans without changing the zoom").toBe(initial.zoom);
    // Status region and map summary announce it.
    await expect(page.locator("#status-region-polite")).toContainText(`Selected Flood gauge ${first.hwmId}.`);
    await expect(page.locator("#status-region-polite")).toContainText(`Linked intersection ${first.intersectionId}.`);
    await expect(page.getByTestId("map-summary")).toContainText(`Selected gauge: Flood gauge ${first.hwmId}.`);

    // Selecting another gauge moves the selection: one selected row at a time.
    await buttonOf(second.hwmId).click();
    await expect(rowOf(second.hwmId)).toHaveAttribute("data-selected", "true");
    await expect(rowOf(first.hwmId)).toHaveAttribute("data-selected", "false");
    await expect(rowOf(first.hwmId)).not.toContainText("Selected");
    await expect(page.locator('[data-testid^="gauge-row-"][data-selected="true"]')).toHaveCount(1);
    await expectCenteredOn(second);
    await expect(page.locator("#status-region-polite")).toContainText(`Selected Flood gauge ${second.hwmId}.`);

    // The keyboard equivalent of clicking the marker: nearest gauge to the map center.
    await settleMap(page);
    await page.getByTestId("map-center-tools").locator("summary").click();
    await page.getByTestId("map-center-gauge").click();
    // Gauges can sit close together, so the nearest one to the center may be a neighbor of `second`.
    // Whichever gauge it picks must be near the center, and exactly that row becomes the selected one.
    const control = page.getByTestId("map-control-status");
    await expect(control).toContainText(/^Selected gauge Flood gauge \d+\./);
    const picked = Number(/^Selected gauge Flood gauge (\d+)\./.exec((await control.textContent()) ?? "")?.[1]);
    const pickedGauge = gauges.find((gauge) => gauge.hwmId === picked);
    expect(pickedGauge, `gauge ${picked} is an audited gauge`).toBeDefined();
    const centerNow = boundsCenter((await readMapState(page)).bounds);
    expect(Math.hypot((pickedGauge?.lat ?? 0) - centerNow.lat, (pickedGauge?.lon ?? 0) - centerNow.lon)).toBeLessThan(0.03);
    await expect(rowOf(picked)).toHaveAttribute("data-selected", "true");
    await expect(page.locator('[data-testid^="gauge-row-"][data-selected="true"]')).toHaveCount(1);
  });

  test("route overlays follow the current result and never outlive it (Req 6.6)", async ({ page }) => {
    const start = await readScenarioRevision(page);
    const marker = await plantPageMarker(page);
    const map = page.getByTestId("map-view");
    const summary = page.getByTestId("map-summary");
    const originMarker = map.locator(".flood-map-endpoint--origin");
    const destinationMarker = map.locator(".flood-map-endpoint--destination");

    const routeSentence = (label: "Baseline route" | "Flood-safe route", pair: EndpointPair, input: ScenarioInput): string | null => {
      const route =
        label === "Baseline route" ? fixtures.expectedBaselineRoute(pair, input) : fixtures.expectedFloodSafeRoute(pair, input);
      if (route === null) return null;
      return `${label}: ${route.roadCount} ${route.roadCount === 1 ? "road" : "roads"}, ${Math.round(route.totalDistanceM)} meters.`;
    };

    /** The map shows exactly the expected route overlays for `pair` under `input`, and keeps showing them. */
    const expectOverlay = async (pair: EndpointPair, input: ScenarioInput, revision: number): Promise<void> => {
      await expect(page.getByTestId("app-phase")).toHaveAttribute("data-scenario-revision", String(revision), BUDGET);
      const baseline = routeSentence("Baseline route", pair, input);
      const floodSafe = routeSentence("Flood-safe route", pair, input);
      expect(baseline, "fixture pairs always have a baseline route").not.toBeNull();
      const expectedCount = floodSafe === null ? 1 : 2;

      await expect.poll(async () => (await readMapState(page)).routeCount, { timeout: 2_000 }).toBe(expectedCount);
      await expect(summary).toContainText(baseline ?? "");
      if (floodSafe === null) {
        await expect(summary, "no stale flood-safe overlay after the route disappeared").not.toContainText("Flood-safe route:");
      } else {
        await expect(summary).toContainText(floodSafe);
      }
      await expect(originMarker).toHaveCount(1);
      await expect(destinationMarker).toHaveCount(1);
      // The result must hold, not just flash through the expected value.
      await page.waitForTimeout(400);
      expect((await readMapState(page)).routeCount).toBe(expectedCount);
    };

    // No endpoints yet: nothing on the map.
    expect((await settleMap(page)).routeCount).toBe(0);
    await expect(originMarker).toHaveCount(0);
    await expect(destinationMarker).toHaveCount(0);

    // Route pair under the custom scenario: baseline plus a longer flood-safe detour.
    await page.getByTestId("preset-select").selectOption("helene-peak");
    await setSeverityText(page, String(CUSTOM_INPUT.severity));
    await expect(page.getByTestId("app-phase")).toHaveAttribute("data-scenario-revision", String(start + 2), BUDGET);
    const route = fixtures.routePair;
    await selectEndpoint(page, "Origin intersection", route.originId);
    await selectEndpoint(page, "Destination intersection", route.destinationId);
    await expect(page.getByTestId("route-card-flood-safe")).toHaveAttribute("data-state", "found", BUDGET);
    await expectOverlay(route, CUSTOM_INPUT, start + 2);
    const baselineMeters = fixtures.expectedBaselineRoute(route, CUSTOM_INPUT)?.totalDistanceM ?? 0;
    const detourMeters = fixtures.expectedFloodSafeRoute(route, CUSTOM_INPUT)?.totalDistanceM ?? 0;
    expect(detourMeters, "the flood-safe overlay is the detour, not the baseline").toBeGreaterThan(baselineMeters);

    // Scenario change that replaces the flood-safe result: the overlay is the new, shorter route.
    await page.getByTestId("clear-conditions").click();
    await expectOverlay(route, CLEAR, start + 3);
    expect(routeSentence("Flood-safe route", route, CLEAR)).not.toBe(routeSentence("Flood-safe route", route, CUSTOM_INPUT));

    // Isolation pair: under Helene Historic Peak there is no flood-safe route, so only the baseline is drawn.
    await selectEndpoint(page, "Origin intersection", fixtures.isolationPair.originId);
    await selectEndpoint(page, "Destination intersection", fixtures.isolationPair.destinationId);
    await expectOverlay(fixtures.isolationPair, CLEAR, start + 3);
    expect((await readMapState(page)).routeCount).toBe(2);

    await page.getByTestId("preset-select").selectOption("helene-peak");
    await expect(page.getByTestId("route-no-route-flood-safe")).toBeVisible(BUDGET);
    await expectOverlay(fixtures.isolationPair, HELENE, start + 4);
    expect((await readMapState(page)).routeCount, "only the baseline overlay remains").toBe(1);

    // And back: the flood-safe overlay returns, then goes away again with the next invalidating change.
    await page.getByTestId("clear-conditions").click();
    await expectOverlay(fixtures.isolationPair, CLEAR, start + 5);
    await page.getByTestId("preset-select").selectOption("extreme-surge");
    await expectOverlay(fixtures.isolationPair, scenarioInputForPreset("extreme-surge"), start + 6);

    expect(await readPageMarker(page)).toBe(marker);
  });
});

// ===========================================================================
// Failed loads, contract mismatch, and recovery (controlled assets via page.route)
// ===========================================================================

const RECORDS_ROUTE = "**/graph-compact.records.json";
const MANIFEST_ROUTE = "**/graph-compact.manifest.json";

interface ManifestJson {
  counts: Record<string, number>;
  records: { file: string; sha256: string; bytes: number };
  [key: string]: unknown;
}

interface OriginalAssets {
  readonly manifest: ManifestJson;
  readonly records: Buffer;
}

let originalAssets: Promise<OriginalAssets> | null = null;

/** The shipped manifest and records, fetched once without going through `page.route`. */
function loadOriginalAssets(page: Page): Promise<OriginalAssets> {
  originalAssets ??= (async () => {
    const [manifest, records] = await Promise.all([
      page.request.get("/graph-compact.manifest.json").then((response) => response.json() as Promise<ManifestJson>),
      page.request.get("/graph-compact.records.json").then((response) => response.body()),
    ]);
    return { manifest, records };
  })();
  return originalAssets;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface AssetVariant {
  readonly manifest: ManifestJson;
  readonly records: Buffer;
}

/** One ROAD relationship gets a status the contract does not know; hash and size are recomputed. */
function contractMismatchVariant(original: OriginalAssets): AssetVariant {
  const data = JSON.parse(original.records.toString("utf8")) as { roads: { status: string }[] };
  const road = data.roads.find((candidate) => candidate.status === "dry");
  if (road === undefined) throw new Error("the records file has no dry road to alter");
  road.status = "closed";
  const records = Buffer.from(JSON.stringify(data), "utf8");
  const manifest = structuredClone(original.manifest);
  manifest.records = { file: original.manifest.records.file, sha256: sha256(records), bytes: records.length };
  return { manifest, records };
}

/** Same byte length, one changed digit: the manifest hash no longer matches the records. */
function hashMismatchVariant(original: OriginalAssets): AssetVariant {
  const records = Buffer.from(original.records);
  const at = records.indexOf('"lat":');
  if (at < 0) throw new Error("the records file has no lat field");
  const digit = at + records.subarray(at).findIndex((byte, offset) => offset > 6 && byte >= 0x30 && byte <= 0x38);
  records[digit] = (records[digit] ?? 0x30) + 1;
  return { manifest: structuredClone(original.manifest), records };
}

/** The manifest claims one road fewer than the audited contract. Provenance fails before any download. */
function manifestCountsVariant(original: OriginalAssets): AssetVariant {
  const manifest = structuredClone(original.manifest);
  manifest.counts["roads"] = (manifest.counts["roads"] ?? 0) - 1;
  return { manifest, records: Buffer.from(original.records) };
}

async function serveVariant(page: Page, variant: AssetVariant): Promise<void> {
  await page.route(MANIFEST_ROUTE, (route: Route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(variant.manifest) }),
  );
  await page.route(RECORDS_ROUTE, (route: Route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: variant.records }),
  );
}

async function stopServingVariant(page: Page): Promise<void> {
  await page.unroute(MANIFEST_ROUTE);
  await page.unroute(RECORDS_ROUTE);
}

/**
 * The failed-load UI of GraphStatusPanel: error phase, nothing graph-dependent is usable, and the
 * controls say why (Requirements 2.3, 11.6).
 */
async function expectContainedFailure(page: Page): Promise<void> {
  const phase = page.getByTestId("app-phase");
  await expect(phase).toHaveText("error");
  await expect(phase).toHaveAttribute("data-graph-ready", "false");
  await expect(phase).toHaveAttribute("data-scenario-revision", "");
  await expect(page.getByTestId("graph-status-panel")).toHaveAttribute("data-phase", "error");
  await expect(page.getByTestId("graph-error")).toBeVisible();
  await expect(page.getByTestId("graph-validation-status")).toHaveCount(0);
  await expect(page.getByTestId("graph-counts")).toHaveCount(0);

  // No map, KPIs, diagnosis, or ranking.
  await expect(page.getByTestId("map-view")).toHaveCount(0);
  await expect(page.getByTestId("map-canvas")).toHaveCount(0);
  await expect(page.locator(".leaflet-container")).toHaveCount(0);
  await expect(page.getByTestId("kpi-panel")).toHaveCount(0);
  await expect(page.getByTestId("gauge-ranking")).toHaveCount(0);
  await expect(page.locator('[data-testid^="gauge-row-"]')).toHaveCount(0);

  // Scenario, route, and selection controls are disabled and say why.
  const reason = "Controls are disabled because the graph failed to load or validate.";
  for (const testId of ["preset-select", "severity-range", "severity-input", "clear-conditions", "pick-origin", "pick-destination"]) {
    await expect(page.getByTestId(testId), testId).toBeDisabled();
  }
  for (const name of ["Origin intersection", "Destination intersection"]) {
    await expect(page.getByRole("combobox", { name }), name).toBeDisabled();
  }
  await expect(page.getByTestId("scenario-disabled-reason")).toContainText(reason);
  await expect(page.getByTestId("route-disabled-reason")).toContainText(reason);
  await expect(page.getByTestId("route-comparison")).toHaveAttribute("data-status", "disabled");
  await expect(page.getByTestId("graph-controls-unavailable")).toContainText("Routing, scenario, and selection controls are unavailable.");
  await expect(page.getByTestId("graph-controls-unavailable")).toContainText(reason);
  await expect(page.getByTestId("active-configuration")).toContainText("Unavailable");

  // The failure is announced assertively.
  await expect(page.locator("#status-region-assertive")).toContainText("Critical error");
}

/** The app is graph-ready with the audited counts and enabled controls. */
async function expectRecovered(page: Page): Promise<void> {
  await waitForGraphReady(page, GRAPH_READY_TIMEOUT_MS);
  await expect(page.getByTestId("app-phase")).toHaveAttribute("data-graph-ready", "true");
  await expect(page.getByTestId("graph-error")).toHaveCount(0);
  for (const [key, expected] of Object.entries(AUDITED.counts)) {
    expect(parseCount(await page.getByTestId(`graph-count-${key}`).textContent()), `graph-count-${key}`).toBe(expected);
  }
  await expect(page.getByTestId("preset-select")).toBeEnabled();
  await expect(page.getByTestId("severity-input")).toBeEnabled();
  await expect(page.getByTestId("clear-conditions")).toBeEnabled();
  await expect(page.getByRole("combobox", { name: "Origin intersection" })).toBeEnabled();
  await expect(page.getByTestId("scenario-disabled-reason")).toHaveCount(0);
  await expect(page.getByTestId("route-disabled-reason")).toHaveCount(0);
  await expect(page.getByTestId("map-view")).toHaveAttribute("data-map-ready", "true");
  await expect(page.locator('tr[data-testid^="gauge-row-"]')).toHaveCount(AUDITED.counts.gauges);
}

/** Uncaught exceptions are never acceptable, even in a failure test (failed requests are expected). */
function expectNoUncaughtExceptions(collector: BrowserErrorCollector): void {
  expect(collector.errors.filter((line) => line.startsWith("pageerror:")), "uncaught page errors").toEqual([]);
}

test.describe("failed loads, contract mismatch and recovery", () => {
  test.describe.configure({ timeout: 120_000 });

  let browserErrors: BrowserErrorCollector;

  test.beforeEach(({ page }) => {
    browserErrors = collectBrowserErrors(page);
  });

  test.afterEach(() => {
    expectNoUncaughtExceptions(browserErrors);
  });

  test("a failed records download is contained and Try again recovers without a reload (Req 2.3)", async ({ page }) => {
    await page.route(RECORDS_ROUTE, (route) => route.abort("connectionfailed"));
    await openApp(page);
    expect(await waitForGraphError(page)).toBe("GRAPH_ASSET_FETCH_FAILED");

    await expectContainedFailure(page);
    await expect(page.getByTestId("graph-error-message")).toContainText("could not be downloaded");
    await expect(page.getByTestId("graph-recovery-message")).toHaveText("Retry loading the graph.");
    await expect(page.getByTestId("graph-mismatches")).toHaveCount(0);
    await expect(page.getByTestId("graph-retry")).toHaveText("Try again");
    await expect(page.getByTestId("graph-reload")).toBeVisible();
    await expect(page.getByTestId("graph-diagnostic-lines")).toContainText("GRAPH_ASSET_FETCH_FAILED");

    // Retrying while the asset is still unavailable stays contained and offers retry again.
    await page.getByTestId("graph-retry").click();
    expect(await waitForGraphError(page)).toBe("GRAPH_ASSET_FETCH_FAILED");
    await expectContainedFailure(page);

    // The network comes back: Try again starts a fresh load in the same document.
    const marker = await plantPageMarker(page);
    const navigations = countNavigations(page);
    await page.unroute(RECORDS_ROUTE);
    await page.getByTestId("graph-retry").click();
    await expectRecovered(page);
    expect(await readPageMarker(page), "Try again must not reload the page").toBe(marker);
    expect(navigations()).toBe(0);
    await expect(page.getByTestId("graph-retry")).toHaveCount(0);

    // The recovered app works end to end: a scenario change updates the map.
    await page.getByTestId("clear-conditions").click();
    await expect.poll(async () => (await readMapState(page)).submergedRoadCount, BUDGET).toBe(0);
    const before = await settleMap(page);
    await page.getByTestId("preset-select").selectOption("helene-peak");
    await expect.poll(async () => (await readMapState(page)).submergedRoadCount, BUDGET).toBeGreaterThan(before.submergedRoadCount);
  });

  test("an HTTP 404 for the manifest is reported with its status and offers Try again", async ({ page }) => {
    await page.route(MANIFEST_ROUTE, (route) => route.fulfill({ status: 404, body: "not found" }));
    await openApp(page);
    expect(await waitForGraphError(page)).toBe("GRAPH_ASSET_FETCH_FAILED");
    await expectContainedFailure(page);
    await expect(page.getByTestId("graph-error-technical")).toContainText("HTTP status 404");
    await expect(page.getByTestId("graph-retry")).toHaveText("Try again");
  });

  test("a manifest that disagrees with the audited counts is rejected with its details and no retry", async ({ page }) => {
    await serveVariant(page, manifestCountsVariant(await loadOriginalAssets(page)));
    await openApp(page);
    expect(await waitForGraphError(page)).toBe("GRAPH_ASSET_MANIFEST_MISMATCH");

    await expectContainedFailure(page);
    await expect(page.getByTestId("graph-diagnostic-lines")).toContainText("counts.roads is 46400, expected 46401");
    await expect(page.getByTestId("graph-recovery-message")).toHaveText("Reload the page to try again.");
    await expect(page.getByTestId("graph-reload")).toBeVisible();
    await expect(page.getByTestId("graph-retry"), "a provenance failure is not retryable in place").toHaveCount(0);

    await stopServingVariant(page);
    await page.getByTestId("graph-reload").click();
    await expectRecovered(page);
  });

  test("a records file that fails its SHA-256 is rejected and Reload page recovers (asset provenance)", async ({ page }) => {
    const original = await loadOriginalAssets(page);
    const variant = hashMismatchVariant(original);
    expect(variant.records.length, "the tampered file keeps its size").toBe(original.records.length);
    expect(sha256(variant.records)).not.toBe(original.manifest.records.sha256);
    await serveVariant(page, variant);
    await openApp(page);
    expect(await waitForGraphError(page)).toBe("GRAPH_ASSET_HASH_MISMATCH");

    await expectContainedFailure(page);
    await expect(page.getByTestId("graph-error-message")).toContainText("failed verification");
    await expect(page.getByTestId("graph-diagnostic-lines")).toContainText("differs from manifest.records.sha256");
    await expect(page.getByTestId("graph-recovery-message")).toHaveText("Reload the page to try again.");
    await expect(page.getByTestId("graph-retry")).toHaveCount(0);

    // Serving the genuine files again and reloading recovers.
    await stopServingVariant(page);
    await page.getByTestId("graph-reload").click();
    await expectRecovered(page);
  });

  test("a contract mismatch lists path, expected and actual, keeps every control disabled, and Reload page recovers (Req 1.3, 2.3, 11.6)", async ({
    page,
  }) => {
    const original = await loadOriginalAssets(page);
    const variant = contractMismatchVariant(original);
    // The provenance check must pass for the contract validator to be the one that rejects it.
    expect(variant.manifest.records.bytes).toBe(variant.records.length);
    expect(variant.manifest.records.sha256).toBe(sha256(variant.records));
    expect(variant.manifest.records.sha256).not.toBe(original.manifest.records.sha256);
    await serveVariant(page, variant);
    await openApp(page);
    expect(await waitForGraphError(page)).toBe("GRAPH_CONTRACT_MISMATCH");

    await expectContainedFailure(page);
    await expect(page.getByTestId("graph-error-message")).toContainText("differs from the audited data contract");
    await expect(page.getByTestId("graph-error-message")).toContainText("Routing and simulation are disabled.");
    await expect(page.locator("#status-region-assertive")).toContainText("data contract mismatch");

    // Mismatch table: path, expected, actual, message.
    const table = page.getByTestId("graph-mismatches");
    await expect(table).toBeVisible();
    await expect(table.getByRole("columnheader")).toHaveText(["Path", "Expected", "Actual", "Message"]);
    const rows = page.getByTestId("graph-mismatch-row");
    await expect(rows).toHaveCount(2);
    const unknownStatus = rows.filter({ hasText: "roadStatuses.closed" });
    await expect(unknownStatus).toHaveCount(1);
    await expect(unknownStatus.locator("td").nth(1)).toHaveText("dry|frontier|submerged");
    await expect(unknownStatus.locator("td").nth(2)).toHaveText("closed");
    await expect(unknownStatus.locator("td").nth(3)).toContainText('unknown status "closed"');
    const dryCount = rows.filter({ hasText: "audited.roadStatusCounts.dry" });
    await expect(dryCount).toHaveCount(1);
    await expect(dryCount.locator("td").nth(1)).toHaveText("44910");
    await expect(dryCount.locator("td").nth(2)).toHaveText("44909");

    // Recovery: nothing to retry in place; reloading with the genuine files recovers.
    await expect(page.getByTestId("graph-recovery-message")).toHaveText("No automatic recovery is available.");
    await expect(page.getByTestId("graph-retry")).toHaveCount(0);
    await expect(page.getByTestId("graph-reload")).toBeVisible();

    await stopServingVariant(page);
    await page.getByTestId("graph-reload").click();
    await expectRecovered(page);
    await expect(page.getByTestId("graph-mismatches")).toHaveCount(0);
  });
});
