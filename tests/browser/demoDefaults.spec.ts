/**
 * Default demo state, header, telemetry, gauge table, and map popup on the production preview.
 *
 * The app opens on Helene Historic Peak (severity 75) with the demo origin and destination already
 * selected, so the baseline route crosses flooded roads and the flood-safe route takes a detour.
 */
import { expect, test } from "@playwright/test";

import { DEMO_DESTINATION_ID, DEMO_ORIGIN_ID } from "../../src/scenario/demoDefaults";
import { AUDITED, GRAPH_READY_TIMEOUT_MS, collectBrowserErrors, openApp, waitForGraphReady, type BrowserErrorCollector } from "./helpers";

test.describe("default demo state and refreshed interface", () => {
  test.describe.configure({ timeout: 90_000 });

  let browserErrors: BrowserErrorCollector;

  test.beforeEach(async ({ page }) => {
    browserErrors = collectBrowserErrors(page);
    await openApp(page);
    await waitForGraphReady(page, GRAPH_READY_TIMEOUT_MS);
    await expect(page.getByTestId("route-telemetry")).toBeVisible({ timeout: 30_000 });
  });

  test.afterEach(() => {
    browserErrors.assertNone();
  });

  test("header shows the title, the live graph pill, and the preset pills", async ({ page }) => {
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Asheville Flood Response Router");
    const { intersections, roads } = AUDITED.counts;
    await expect(page.getByTestId("graph-status-pill")).toHaveText(
      `RelateDB WASM \u2022 ${intersections.toLocaleString("en-US")} Nodes \u2022 ${roads.toLocaleString("en-US")} Edges`,
    );
    await expect(page.getByTestId("preset-pills").getByRole("button")).toHaveText([
      /Clear \(0\)$/,
      /Moderate Surge \(40\)$/,
      /Helene Historic Peak \(75\)$/,
      /Extreme Surge \(100\)$/,
    ]);
    await page.getByTestId("preset-pill-moderate-surge").click();
    await expect(page.getByTestId("preset-pill-moderate-surge")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("severity-input")).toHaveValue("40");
  });

  test("opens on Helene Historic Peak with a detour between the demo endpoints", async ({ page }) => {
    await expect(page.getByTestId("preset-pill-helene-peak")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("active-configuration")).toContainText("Helene Historic Peak");
    await expect(page.getByTestId("severity-input")).toHaveValue("75");
    await expect(page.getByRole("combobox", { name: "Origin intersection" })).toHaveValue(new RegExp(`^Intersection ${DEMO_ORIGIN_ID} `));
    await expect(page.getByRole("combobox", { name: "Destination intersection" })).toHaveValue(
      new RegExp(`^Intersection ${DEMO_DESTINATION_ID} `),
    );

    // The baseline route crosses submerged roads; the flood-safe route avoids them and is longer.
    await expect(page.getByTestId("route-submerged-warning-baseline")).toBeVisible();
    await expect(page.getByTestId("route-submerged-warning-flood-safe")).toHaveCount(0);
    await expect(page.getByTestId("telemetry-baseline")).toContainText("8.44 km");
    await expect(page.getByTestId("telemetry-flood-safe")).toContainText("11.82 km");
    await expect(page.getByTestId("telemetry-detour")).toContainText("+3.38 km (+40%)");
    await expect(page.getByTestId("telemetry-drive-time")).toContainText("18 min");
    await expect(page.getByTestId("telemetry-drive-time")).toContainText("40 km/h");
  });

  test("scenario panel states the active scenario once, with no revision text", async ({ page }) => {
    const panel = page.getByTestId("scenario-controls");
    await expect(panel).not.toContainText("revision");
    await expect(panel).not.toContainText("Active scenario");
    await expect(panel.getByText("Helene Historic Peak", { exact: true })).toHaveCount(1);
    await expect(page.getByTestId("route-comparison")).not.toContainText("audited intersection ids");
  });

  test("gauge table has four columns, fits without horizontal scroll, and ranks by impact", async ({ page }) => {
    const region = page.getByTestId("gauge-ranking");
    await expect(region.locator("thead th")).toHaveText(["#", "Gauge", "Intersection", "Impact"]);
    await expect(region).not.toContainText("affected_count");
    const [scrollWidth, clientWidth] = await region.evaluate((element) => [element.scrollWidth, element.clientWidth]);
    expect(scrollWidth, "no horizontal scrolling in the gauge table").toBeLessThanOrEqual(clientWidth);

    const lengths = await region.locator("tbody tr").evaluateAll((rows) =>
      rows.slice(0, 40).map((row) => row.querySelector(".gauge-row__impact-length")?.textContent ?? ""),
    );
    const meters = lengths.map((text) => (text.endsWith(" km") ? parseFloat(text.replace(/,/g, "")) * 1000 : parseFloat(text.replace(/,/g, ""))));
    for (let index = 1; index < meters.length; index += 1) {
      expect(meters[index] as number, `row ${index + 1} is not above row ${index}`).toBeLessThanOrEqual((meters[index - 1] as number) + 10);
    }
    // The full intersection id is available on hover.
    const first = region.locator("tbody tr").first().locator(".gauge-row__intersection");
    await expect(first).toHaveAttribute("title", /^Intersection \d+$/);
  });

  test("light street map: one tile layer, no center crosshair, mesh off by default", async ({ page }) => {
    const map = page.getByTestId("map-view");
    await expect(page.locator(".leaflet-container")).toHaveCount(1);
    // One basemap, CARTO Dark Matter, with both attributions.
    const tileSources = async (): Promise<string[]> =>
      page.locator("img.leaflet-tile").evaluateAll((tiles) => tiles.map((tile) => (tile as HTMLImageElement).src));
    await expect.poll(async () => (await tileSources()).length, { timeout: 15_000 }).toBeGreaterThan(0);
    for (const src of await tileSources()) expect(src).toMatch(/^https:\/\/[a-d]\.basemaps\.cartocdn\.com\/dark_all\/\d+\/\d+\/\d+(@2x)?\.png/);
    await expect(page.locator(".leaflet-control-attribution")).toContainText("OpenStreetMap");
    await expect(page.locator(".leaflet-control-attribution")).toContainText("CARTO");

    // No crosshair, and no dry roads or plain intersections until the mesh is switched on.
    await expect(page.locator(".map-center-marker")).toHaveCount(0);
    expect(await map.getAttribute("data-intersection-count")).toBe("0");
    const meshOff = Number(await map.getAttribute("data-road-count"));
    const legend = page.getByTestId("map-legend");
    await legend.locator("summary").click();
    const toggle = page.getByTestId("map-mesh-toggle");
    await expect(toggle).not.toBeChecked();
    await toggle.check();
    await expect.poll(async () => Number(await map.getAttribute("data-road-count")), { timeout: 10_000 }).toBeGreaterThan(meshOff);
    await toggle.uncheck();
    await expect.poll(async () => Number(await map.getAttribute("data-road-count")), { timeout: 10_000 }).toBe(meshOff);

    // Flood halos are drawn for the flooded intersections in the scenario.
    expect(Number(await map.getAttribute("data-flooded-intersection-count"))).toBeGreaterThan(0);
    // Only non-dry roads are drawn: the drawn road count equals the submerged plus frontier counts.
    expect(meshOff).toBe(
      Number(await map.getAttribute("data-submerged-road-count")) + Number(await map.getAttribute("data-frontier-road-count")),
    );
  });

  test("a gauge pin opens a popup with the gauge id and its road impact", async ({ page }) => {
    const firstRow = page.getByTestId("gauge-ranking").locator("tbody tr").first();
    const hwmId = await firstRow.getAttribute("data-hwm-id");
    await firstRow.getByRole("button").click();
    // Selecting a gauge pans the map to it, so the pin sits at the map center.
    await expect(page.locator(".flood-map-pane--interactive")).toBeAttached();
    await page.waitForTimeout(800);
    const canvas = await page.getByTestId("map-canvas").boundingBox();
    const box = canvas as { x: number; y: number; width: number; height: number };
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const popup = page.getByTestId("gauge-popup");
    await expect(popup).toBeVisible();
    await expect(popup).toHaveAttribute("data-hwm-id", String(hwmId));
    await expect(popup).toContainText(`Flood gauge ${hwmId}`);
    await expect(popup).toContainText("flooded road");
    await expect(popup).toContainText("Chokepoint rank 1");
  });

  test("a map click opens a popup that sets the origin or destination in one click", async ({ page }) => {
    const legend = page.getByTestId("map-legend");
    await expect(legend.locator("details")).not.toHaveAttribute("open", "");

    const canvas = await page.getByTestId("map-canvas").boundingBox();
    expect(canvas).not.toBeNull();
    const box = canvas as { x: number; y: number; width: number; height: number };
    // The framed corridor has intersections around the middle of the map; try a few spots.
    let found = false;
    for (const [dx, dy] of [[0.5, 0.5], [0.45, 0.4], [0.55, 0.6], [0.4, 0.55], [0.6, 0.45]] as const) {
      await page.mouse.click(box.x + box.width * dx, box.y + box.height * dy);
      if ((await page.getByTestId("intersection-popup").count()) > 0) {
        found = true;
        break;
      }
    }
    expect(found, "a click near an intersection opens the popup").toBe(true);

    const popup = page.getByTestId("intersection-popup");
    const id = await popup.getAttribute("data-intersection-id");
    await page.getByTestId("popup-set-destination").click();
    await expect(page.getByRole("combobox", { name: "Destination intersection" })).toHaveValue(new RegExp(`^Intersection ${id} `));
    await expect(popup).toHaveCount(0);
  });
});
