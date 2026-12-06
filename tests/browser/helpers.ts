/**
 * Shared helpers for the production-preview browser tests (tasks 13.1 through 13.3).
 *
 * Generic on purpose: nothing here encodes one test's flow, so sibling specs can reuse it.
 * - `collectBrowserErrors(page)` records uncaught page errors, `console.error` messages, failed
 *   same-origin requests, and same-origin HTTP responses with status >= 400.
 * - `waitForGraphReady(page)` waits until the app reached graph-ready and the map painted once.
 * - `AUDITED` holds the audited graph counts, bounds, and required KPI labels (Requirements 3.4,
 *   8.1, 9.1, 11.4).
 */
import { expect, type Locator, type Page } from "@playwright/test";

// ---------------------------------------------------------------------------
// Audited constants (graph-compact.rl; see src/data/graphContract.ts)
// ---------------------------------------------------------------------------

export const AUDITED = Object.freeze({
  counts: Object.freeze({ intersections: 20_896, gauges: 477, roads: 46_401, floods: 477 }),
  bounds: Object.freeze({ minLat: 35.38776, maxLat: 35.77269, minLon: -82.70202, maxLon: -82.20822 }),
});

/** The eight Requirement 8.1 KPIs: test-id key and the label as rendered by the KPI panel. */
export const REQUIRED_KPIS: readonly { readonly key: string; readonly label: string }[] = Object.freeze([
  { key: "totalIntersections", label: "Total intersections" },
  { key: "floodedIntersections", label: "Flooded intersections" },
  { key: "activeIntersections", label: "Active intersections" },
  { key: "activeComponentCount", label: "Active components" },
  { key: "largestActiveComponentSize", label: "Largest active component" },
  { key: "fragmentationIndex", label: "Fragmentation index" },
  { key: "floodedRoadCount", label: "Flooded roads" },
  { key: "floodedRoadLengthM", label: "Flooded road length" },
]);

// ---------------------------------------------------------------------------
// Browser error collection
// ---------------------------------------------------------------------------

export interface BrowserErrorCollector {
  /** Every error recorded so far, in arrival order, as one readable line each. */
  readonly errors: readonly string[];
  /** Fails the current test when any error was recorded. */
  assertNone(): void;
}

function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/**
 * Starts recording browser errors on `page`. Call before `page.goto`.
 * `origin` defaults to the origin of the page URL at the time of each event, falling back to the
 * configured base URL; pass it to pin the same-origin check.
 */
export function collectBrowserErrors(page: Page, origin?: string): BrowserErrorCollector {
  const errors: string[] = [];
  const baseOrigin = (): string => {
    if (origin !== undefined) return origin;
    const current = page.url();
    return current.startsWith("http") ? new URL(current).origin : "";
  };

  page.on("pageerror", (error) => {
    errors.push(`pageerror: ${error.name}: ${error.message}`);
  });
  page.on("console", (message) => {
    if (message.type() === "error") {
      const location = message.location();
      // Basemap tiles come from a third-party CDN; a tile that fails to load is not an application error.
      if (location.url.includes("basemaps.cartocdn.com")) return;
      errors.push(`console.error: ${message.text()}${location.url ? ` (${location.url}:${location.lineNumber})` : ""}`);
    }
  });
  page.on("requestfailed", (request) => {
    if (!sameOrigin(request.url(), baseOrigin())) return;
    errors.push(`requestfailed: ${request.method()} ${request.url()} (${request.failure()?.errorText ?? "unknown"})`);
  });
  page.on("response", (response) => {
    if (!sameOrigin(response.url(), baseOrigin())) return;
    if (response.status() >= 400) {
      errors.push(`http ${response.status()}: ${response.request().method()} ${response.url()}`);
    }
  });

  return {
    get errors() {
      return errors;
    },
    assertNone() {
      expect(errors, `Uncaught browser errors:\n${errors.join("\n")}`).toEqual([]);
    },
  };
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

/** Longest wait for the graph to hydrate, validate, and the map to paint (~6 s observed). */
export const GRAPH_READY_TIMEOUT_MS = 30_000;

/** Opens the production preview. */
export async function openApp(page: Page, path = "/"): Promise<void> {
  await page.goto(path, { waitUntil: "domcontentloaded" });
}

/**
 * Waits for graph-ready: the app phase marker reports controls enabled and the map painted once.
 * Fails fast with the graph error code and title when the app lands in the error phase.
 */
export async function waitForGraphReady(page: Page, timeoutMs = GRAPH_READY_TIMEOUT_MS): Promise<void> {
  const outcome = await page.waitForFunction(
    () => {
      const phase = document.querySelector('[data-testid="app-phase"]');
      if (phase === null) return false;
      if (phase.textContent === "error") {
        const title = document.querySelector('[data-testid="graph-error-title"]')?.textContent ?? "";
        const code = document.querySelector('[data-testid="graph-error-code"]')?.textContent ?? "";
        return `error: ${code} ${title}`.trim();
      }
      const map = document.querySelector('[data-testid="map-view"]');
      if (phase.getAttribute("data-graph-ready") === "true" && map?.getAttribute("data-map-ready") === "true") {
        return "ready";
      }
      return false;
    },
    undefined,
    { timeout: timeoutMs },
  );
  const value = (await outcome.jsonValue()) as string;
  expect(value, "Application did not reach graph-ready").toBe("ready");
}

// ---------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------

/** Parses an integer rendered with thousands separators (for example "20,896"). */
export function parseCount(text: string | null): number {
  return Number((text ?? "").replace(/[^\d.-]/g, ""));
}

export interface MapBounds {
  readonly south: number;
  readonly west: number;
  readonly north: number;
  readonly east: number;
}

/** Reads the visible map bounds published by `MapView` as `data-map-bounds`. */
export async function readMapBounds(page: Page): Promise<MapBounds> {
  const raw = await page.getByTestId("map-view").getAttribute("data-map-bounds");
  expect(raw, "map-view must publish data-map-bounds").not.toBeNull();
  const parts = (raw ?? "").split(",").map(Number);
  expect(parts, `data-map-bounds "${raw}" must be four finite numbers`).toHaveLength(4);
  expect(parts.every(Number.isFinite)).toBe(true);
  const [south, west, north, east] = parts as [number, number, number, number];
  return { south, west, north, east };
}

/** Reads a numeric `data-*` attribute from a locator. */
export async function readNumberAttribute(locator: Locator, name: string): Promise<number> {
  const raw = await locator.getAttribute(name);
  expect(raw, `${name} must be present`).not.toBeNull();
  return Number(raw);
}

// ---------------------------------------------------------------------------
// Map state (task 13.3)
// ---------------------------------------------------------------------------

/** Everything `MapView` publishes as `data-*` attributes, parsed. */
export interface MapState {
  readonly renderCount: number;
  readonly zoom: number;
  readonly bounds: MapBounds;
  readonly roadCount: number;
  readonly frontierRoadCount: number;
  readonly submergedRoadCount: number;
  readonly intersectionCount: number;
  readonly floodedIntersectionCount: number;
  readonly gaugeCount: number;
  readonly routeCount: number;
}

/** Reads all map `data-*` attributes in one DOM read, so the values belong to one render. */
export async function readMapState(page: Page): Promise<MapState> {
  const raw = await page.getByTestId("map-view").evaluate((element) => ({ ...(element as HTMLElement).dataset }));
  const num = (key: string): number => {
    const value = raw[key];
    expect(value, `map-view must publish data-${key}`).toBeDefined();
    return Number(value);
  };
  const boundsParts = (raw["mapBounds"] ?? "").split(",").map(Number);
  expect(boundsParts, `data-map-bounds "${raw["mapBounds"]}" must be four finite numbers`).toHaveLength(4);
  expect(boundsParts.every(Number.isFinite)).toBe(true);
  const [south, west, north, east] = boundsParts as [number, number, number, number];
  return {
    renderCount: num("renderCount"),
    zoom: num("zoom"),
    bounds: { south, west, north, east },
    roadCount: num("roadCount"),
    frontierRoadCount: num("frontierRoadCount"),
    submergedRoadCount: num("submergedRoadCount"),
    intersectionCount: num("intersectionCount"),
    floodedIntersectionCount: num("floodedIntersectionCount"),
    gaugeCount: num("gaugeCount"),
    routeCount: num("routeCount"),
  };
}

/**
 * Waits until the map stops rendering (the render counter is unchanged for `quietMs`) and returns
 * the settled state. Pans and zooms animate, so a read right after an action can be mid-flight.
 */
export async function settleMap(page: Page, quietMs = 400): Promise<MapState> {
  let last = (await readMapState(page)).renderCount;
  let stableSince = Date.now();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(50);
    const current = (await readMapState(page)).renderCount;
    if (current !== last) {
      last = current;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= quietMs) {
      return readMapState(page);
    }
  }
  throw new Error("The map kept rendering for 10 s and never settled");
}

/** Center of a bounds box, in degrees. */
export function boundsCenter(bounds: MapBounds): { readonly lat: number; readonly lon: number } {
  return { lat: (bounds.south + bounds.north) / 2, lon: (bounds.west + bounds.east) / 2 };
}

// ---------------------------------------------------------------------------
// Scenario and endpoint inputs (task 13.3)
// ---------------------------------------------------------------------------

/** Current scenario revision published by the app phase marker. */
export async function readScenarioRevision(page: Page): Promise<number> {
  return Number(await page.getByTestId("app-phase").getAttribute("data-scenario-revision"));
}

/** Types `text` into the severity field and commits it with Enter. */
export async function setSeverityText(page: Page, text: string): Promise<void> {
  const input = page.getByTestId("severity-input");
  await input.fill(text);
  await input.press("Enter");
}

/**
 * The app opens on the Helene Historic Peak demo scenario with the demo origin and destination
 * already selected. Specs that start from an unflooded graph without endpoints call this first:
 * it applies Clear conditions, clears both endpoints, and waits for the analysis to settle.
 */
export async function resetToBlankScenario(page: Page): Promise<void> {
  // The first routes also frame the map on the demo corridor once; wait for that, then undo it below.
  await expect(page.getByTestId("route-telemetry")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("clear-conditions").click();
  await expect(page.getByTestId("severity-input")).toHaveValue("0");
  for (const name of ["Clear selection for origin", "Clear selection for destination"]) {
    const clear = page.getByRole("button", { name });
    if ((await clear.count()) > 0) await clear.click();
  }
  await expect(page.getByTestId("route-needs-endpoints")).toBeVisible();
  await expect(page.getByTestId("kpi-panel")).toHaveAttribute("data-stale", "false");
  // Back to the whole-network view the older specs measure from.
  await page.getByTestId("map-reset-view").click();
}

/** Types an audited intersection id into an endpoint combobox and confirms it with Enter. */
export async function selectEndpoint(
  page: Page,
  name: "Origin intersection" | "Destination intersection",
  id: number,
): Promise<void> {
  const combobox = page.getByRole("combobox", { name });
  await combobox.focus();
  await combobox.press("ControlOrMeta+a");
  await combobox.pressSequentially(String(id));
  await combobox.press("Enter");
  await expect(combobox).toHaveValue(new RegExp(`^Intersection ${id} `));
}

// ---------------------------------------------------------------------------
// Failed loads (task 13.3)
// ---------------------------------------------------------------------------

/**
 * Waits for the app to land in the error phase and returns the graph error code shown in the
 * technical diagnostics. Fails fast when the app reaches graph-ready instead.
 */
export async function waitForGraphError(page: Page, timeoutMs = GRAPH_READY_TIMEOUT_MS): Promise<string> {
  const outcome = await page.waitForFunction(
    () => {
      const phase = document.querySelector('[data-testid="app-phase"]');
      if (phase === null) return false;
      if (phase.textContent === "error") {
        return `error:${document.querySelector('[data-testid="graph-error-code"]')?.textContent ?? ""}`;
      }
      if (phase.getAttribute("data-graph-ready") === "true") return "ready";
      return false;
    },
    undefined,
    { timeout: timeoutMs },
  );
  const value = (await outcome.jsonValue()) as string;
  expect(value, "Expected the graph load to fail, but the app reached graph-ready").not.toBe("ready");
  return value.slice("error:".length);
}
