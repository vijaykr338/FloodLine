// @vitest-environment jsdom
/**
 * Shared detail models (task 6.3): one typed model per entity, one text view, rendered identically by the
 * Leaflet popup (DOM text nodes) and the `Non_Map_Detail_Surface` (React text nodes). Task 6.4 extends this.
 *
 * Requirements 9.1-9.6, 10.1-10.10, 11.6, 16.1, 16.4-16.5.
 */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { detourPolicyText } from "../../src/app/announcements";
import type { GaugeDetailSurface } from "../../src/app/appState";
import {
  buildChokepointDetailSurface,
  buildGaugeDetail,
  buildIntersectionDetailSurface,
  detailViewFor,
  nonMapDetailViews,
} from "../../src/app/detailSelectors";
import { buildGaugeDetailSurface } from "../../src/app/gaugeDetailSurface";
import { visibleChokepoints } from "../../src/app/selectors";
import { NonMapDetailSurface } from "../../src/features/floodline/NonMapDetailSurface";
import {
  chokepointDetailView,
  gaugeDetailView,
  intersectionDetailView,
  type ChokepointDetailSurface,
  type DetailView,
  type IntersectionDetailSurface,
} from "../../src/map/detailSurfaces";
import { renderDetailView } from "../../src/map/leafletController";
import {
  createDeterministicFixture,
  createFloodLineHarness,
  FLOODLINE_HARNESS_IDS,
} from "../../src/testFixtures/floodlineHarness";
import { makeIntersection } from "../../src/testFixtures/graphGenerators";

afterEach(cleanup);

const gauge = (overrides: Partial<GaugeDetailSurface> = {}): GaugeDetailSurface => ({
  gaugeId: 12,
  linkedIntersectionId: 34,
  latitude: 35.5,
  longitude: -82.5,
  rank: 1,
  simulatedImpact: 1200,
  scenarioStatus: "flooded",
  disabled: false,
  selected: true,
  coordinatesAvailable: true,
  ...overrides,
});

describe("gaugeDetailView", () => {
  it("exposes exactly the GaugeDetailSurface facts, in a fixed order", () => {
    const view = gaugeDetailView(gauge());
    expect(view.rows.map((row) => row.id)).toEqual([
      "identifier",
      "linked-intersection",
      "coordinates",
      "rank",
      "simulated-impact",
      "scenario-status",
      "disabled",
      "selected",
    ]);
    expect(view.rows.map((row) => row.text)).toEqual([
      "Flood gauge 12",
      "Intersection 34",
      "35.50000, -82.50000",
      "Chokepoint rank 1",
      "Simulated impact: 1.20 km flooded road within one road hop",
      "Scenario status: flooded",
      "Not disabled",
      "Selected",
    ]);
  });

  it("says coordinates unavailable and keeps every other fact", () => {
    const view = gaugeDetailView(gauge({ latitude: null, longitude: null, coordinatesAvailable: false, selected: false, disabled: true }));
    expect(view.coordinatesAvailable).toBe(false);
    expect(view.rows.find((row) => row.id === "coordinates")?.text).toBe("coordinates unavailable");
    expect(view.rows).toHaveLength(8);
    expect(view.rows.at(-1)?.text).toBe("Not selected");
  });
});

describe("popup and Non_Map_Detail_Surface parity", () => {
  it("renders the same rows as DOM text and React text, never as markup", () => {
    const hostile = "<img src=x onerror=alert(1)>";
    const surface: IntersectionDetailSurface = {
      kind: "intersection",
      intersectionId: 7,
      latitude: null,
      longitude: null,
      coordinatesAvailable: false,
      scenarioStatus: hostile,
      disabled: true,
      candidate: { rank: 2, detachedCount: 3, detachedPercentage: 1.25, impactLabel: "detour", distanceDeltaM: 650 },
    };
    const view = intersectionDetailView(surface);

    const popup = renderDetailView(view);
    expect(popup.querySelector("img")).toBeNull();
    expect(Array.from(popup.children).map((child) => child.tagName)).toEqual(view.rows.map((_, i) => (i === 0 ? "STRONG" : "P")));
    expect(Array.from(popup.children).map((child) => child.textContent)).toEqual(view.rows.map((row) => row.text));
    expect(popup.dataset["testid"]).toBe("intersection-popup");

    render(createElement(NonMapDetailSurface, { views: [view] }));
    const entry = screen.getByTestId("detail-surface-intersection");
    expect(entry.querySelector("img")).toBeNull();
    expect(entry.getAttribute("data-coordinates-available")).toBe("false");
    for (const row of view.rows) expect(entry.textContent).toContain(row.text);
    expect(entry.textContent).toContain("coordinates unavailable");
    // The 500 m policy follows the route-aware impact rows.
    const ids = view.rows.map((row) => row.id);
    expect(ids.indexOf("detour-policy")).toBeGreaterThan(ids.indexOf("route-impact"));
    expect(view.rows.find((row) => row.id === "detour-policy")?.text).toBe(detourPolicyText());
    expect(view.rows.find((row) => row.id === "route-delta")?.text).toBe("Route delta: 650 m longer");
  });

  it("is reachable by keyboard and states the empty case", () => {
    render(createElement(NonMapDetailSurface, { views: [] }));
    const region = screen.getByTestId("non-map-detail-surface");
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(region.getAttribute("role")).toBe("region");
    expect(screen.getByTestId("non-map-detail-empty").textContent).toContain("Select an intersection");
  });
});

describe("state-based detail builders", () => {
  it("builds candidate, intersection, and gauge views from accepted state", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    await harness.runAnalysis();
    const first = visibleChokepoints(harness.getState()).all[0];
    expect(first).toBeDefined();
    const id = first?.intersectionId ?? 0;
    const state = harness.dispatch({ type: "FLOODLINE_SELECT_CANDIDATE", intersectionId: id });

    const candidate = buildChokepointDetailSurface(id, state);
    expect(candidate).not.toBeNull();
    const view = chokepointDetailView(candidate as NonNullable<typeof candidate>);
    expect(view.rows[0]?.text).toBe("Chokepoint candidate 1");
    expect(view.rows.map((row) => row.id)).toEqual(
      expect.arrayContaining(["intersection", "coordinates", "scenario-status", "disabled", "detached", "route-impact", "detour-policy"]),
    );

    // An intersection that is a candidate carries the same candidate facts; one that is not carries none.
    const intersection = buildIntersectionDetailSurface(id, state);
    expect(intersection?.candidate?.rank).toBe(1);
    expect(intersectionDetailView(intersection as NonNullable<typeof intersection>).rows.some((row) => row.id === "detour-policy")).toBe(true);
    expect(buildIntersectionDetailSurface(-1, state)).toBeNull();

    const views = nonMapDetailViews(state, state.graph, id);
    expect(views.map((entry) => entry.kind)).toEqual(["chokepoint", "intersection"]);
    harness.dispose();
  });
});

// ---------------------------------------------------------------------------
// Task 6.4 additions
// ---------------------------------------------------------------------------

const HOSTILE = "<img src=x onerror=alert(1)><script>alert(2)</script>";

const rankingRow = (overrides: Partial<Parameters<typeof buildGaugeDetailSurface>[0]["row"]> = {}) => ({
  rank: 3,
  hwm_id: 12,
  intersectionId: 7,
  affected_count: 1,
  floodedRoadLengthM: 1200,
  floodedRoadCount: 2,
  linkedIntersectionHwmCount: 1,
  impactKey: [1200, 2, 1, -12] as const,
  ...overrides,
});

const candidateFacts = { rank: 1, detachedCount: 4, detachedPercentage: 20, impactLabel: "hard_cut", distanceDeltaM: null } as const;

function chokepointSurface(overrides: Partial<ChokepointDetailSurface> = {}): ChokepointDetailSurface {
  return {
    kind: "chokepoint",
    intersectionId: 9,
    latitude: 35.1,
    longitude: -82.2,
    coordinatesAvailable: true,
    scenarioStatus: "active",
    disabled: false,
    candidate: candidateFacts,
    ...overrides,
  };
}

describe("invalid-coordinate retention", () => {
  const indexesWith = (lat: number | null) => ({
    intersectionById: new Map(lat === null ? [] : [[7, makeIntersection(7, { lat, lon: -82.5 })]]),
  });
  const build = (lat: number | null) =>
    buildGaugeDetailSurface({
      row: rankingRow(),
      indexes: indexesWith(lat),
      scenario: { nodeState: new Map([[7, "flooded"]]) },
      stress: { disabledIntersectionSet: new Set([7]) },
    });

  it("a gauge whose linked intersection has no renderable coordinate keeps every other fact", () => {
    const valid = gaugeDetailView(build(35.5));
    for (const lat of [Number.NaN, 123, null]) {
      const surface = build(lat);
      expect(surface).toMatchObject({ latitude: null, longitude: null, coordinatesAvailable: false, rank: 3, disabled: true, scenarioStatus: "flooded" });
      const view = gaugeDetailView(surface);
      expect(view.coordinatesAvailable).toBe(false);
      expect(view.rows.map((row) => row.id)).toEqual(valid.rows.map((row) => row.id));
      expect(view.rows.filter((row, i) => row.text !== valid.rows[i]?.text).map((row) => row.id)).toEqual(["coordinates"]);
      expect(view.rows.find((row) => row.id === "coordinates")?.text).toBe("coordinates unavailable");
    }
  });

  it("the Non_Map_Detail_Surface shows the same current facts for a candidate that has no map descriptor", () => {
    const view = chokepointDetailView(chokepointSurface({ latitude: null, longitude: null, coordinatesAvailable: false, disabled: true }));
    const popup = renderDetailView(view);
    render(createElement(NonMapDetailSurface, { views: [view] }));
    const entry = screen.getByTestId("detail-surface-chokepoint");
    expect(entry.getAttribute("data-coordinates-available")).toBe("false");
    expect(popup.dataset["coordinatesAvailable"]).toBe("false");
    const surfaceFacts = Array.from(entry.querySelectorAll("li")).map((item) => item.textContent);
    expect(entry.querySelector("h3")?.textContent).toBe(view.rows[0]?.text);
    expect([entry.querySelector("h3")?.textContent, ...surfaceFacts]).toEqual(view.rows.map((row) => row.text));
    expect(surfaceFacts).toContain("coordinates unavailable");
    expect(surfaceFacts).toContain("Disabled");
  });
});

describe("gauge selection parity across map, ranking, and keyboard", () => {
  it("every source stores one detail, builds the same view, and changes no revision or result", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    await harness.runAnalysis();
    const before = harness.getState();
    const id = FLOODLINE_HARNESS_IDS.gaugeHwmId;
    expect(before.ranking.some((row) => row.hwm_id === id)).toBe(true);

    const viewsFor = (source: "map" | "ranking" | "keyboard") => {
      harness.dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: null, source });
      const state = harness.dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: id, source });
      return { state, views: nonMapDetailViews(state, state.graph) };
    };
    const map = viewsFor("map");
    const ranking = viewsFor("ranking");
    const keyboard = viewsFor("keyboard");

    expect(map.views).toEqual(ranking.views);
    expect(map.views).toEqual(keyboard.views);
    expect(map.views.map((view) => view.kind)).toEqual(["gauge"]);
    expect(map.state.floodLine.selectedGaugeDetail).toEqual(ranking.state.floodLine.selectedGaugeDetail);
    expect(map.views[0]?.rows.map((row) => row.id)).toEqual([
      "identifier",
      "linked-intersection",
      "coordinates",
      "rank",
      "simulated-impact",
      "scenario-status",
      "disabled",
      "selected",
    ]);
    // Local selection only: nothing was recomputed and no revision moved.
    for (const { state } of [map, ranking, keyboard]) {
      expect(state.scenario).toBe(before.scenario);
      expect(state.floodLine.stress).toBe(before.floodLine.stress);
      expect(state.floodLine.candidates).toBe(before.floodLine.candidates);
      expect(state.pendingAnalysis).toBe(before.pendingAnalysis);
      expect(state.ranking).toBe(before.ranking);
    }
    harness.dispose();
  });

  it("the popup resolver view equals the surface view, with the selected flag overridden for a just-made selection", async () => {
    const harness = createFloodLineHarness({ fixture: createDeterministicFixture("graph-ready") });
    await harness.runAnalysis();
    const id = FLOODLINE_HARNESS_IDS.gaugeHwmId;
    const state = harness.getState();

    // Not selected in state; the popup is opened by the selection, so it is asked for `selected: true`.
    const unselected = detailViewFor({ kind: "gauge", id }, state);
    const justSelected = detailViewFor({ kind: "gauge", id, selected: true }, state);
    expect(unselected?.rows.at(-1)?.text).toBe("Not selected");
    expect(justSelected?.rows.at(-1)?.text).toBe("Selected");

    const selected = harness.dispatch({ type: "FLOODLINE_SELECT_GAUGE", gaugeId: id, source: "map" });
    expect(detailViewFor({ kind: "gauge", id }, selected)).toEqual(justSelected);
    expect(buildGaugeDetail(id, selected)).toBe(selected.floodLine.selectedGaugeDetail);
    expect(buildGaugeDetail(4242, selected)).toBeNull();
    harness.dispose();
  });
});

describe("text-only rendering", () => {
  const views = (): readonly DetailView[] => [
    gaugeDetailView(gauge({ scenarioStatus: HOSTILE })),
    chokepointDetailView(chokepointSurface({ scenarioStatus: HOSTILE })),
    intersectionDetailView({
      kind: "intersection",
      intersectionId: 5,
      latitude: null,
      longitude: null,
      coordinatesAvailable: false,
      scenarioStatus: HOSTILE,
      disabled: false,
      candidate: { ...candidateFacts, impactLabel: "unavailable" },
    }),
  ];

  it("the popup DOM and the React surface hold the same text per row, with no element created from a value", () => {
    render(createElement(NonMapDetailSurface, { views: views() }));
    for (const view of views()) {
      const popup = renderDetailView(view);
      expect(popup.querySelector("img, script")).toBeNull();
      expect(Array.from(popup.querySelectorAll("*")).map((element) => element.tagName)).toEqual(
        view.rows.map((_, index) => (index === 0 ? "STRONG" : "P")),
      );
      expect(Array.from(popup.children).map((child) => child.textContent)).toEqual(view.rows.map((row) => row.text));

      const entry = screen.getByTestId(`detail-surface-${view.kind}`);
      expect(entry.querySelector("img, script")).toBeNull();
      expect(Array.from(entry.querySelectorAll("*")).map((element) => element.tagName)).toEqual(
        ["H3", "UL", ...view.rows.slice(1).map(() => "LI")],
      );
      expect(entry.textContent).toContain(`Scenario status: ${HOSTILE}`);
    }
  });

  it("no map or detail source builds markup from strings", () => {
    for (const file of [
      "src/map/leafletController.ts",
      "src/map/detailSurfaces.ts",
      "src/map/stressMarkerIcons.ts",
      "src/features/floodline/NonMapDetailSurface.tsx",
    ]) {
      const code = readFileSync(file, "utf8")
        // Comments may name the forbidden APIs; only executable code counts.
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect(code, file).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|document\.write/);
    }
  });
});

describe("NonMapDetailSurface keyboard reachability and structure", () => {
  it("is one focusable named region that can take focus, and each entry carries the entity in its name", () => {
    const view = gaugeDetailView(gauge());
    render(createElement(NonMapDetailSurface, { views: [view] }));
    const region = screen.getByTestId("non-map-detail-surface");
    expect(region.getAttribute("aria-label")).toContain("flood gauge");
    expect(region.getAttribute("data-view-count")).toBe("1");
    region.focus();
    expect(document.activeElement).toBe(region);
    const entry = screen.getByTestId("detail-surface-gauge");
    expect(entry.getAttribute("aria-label")).toBe("Flood gauge 12");
    expect(entry.getAttribute("data-entity-id")).toBe("12");
    // Selection is stated in words, not by color.
    expect(entry.textContent).toContain("Selected");
    expect(entry.querySelector('[data-row-id="scenario-status"]')?.className).toContain("detail-surface__fact--flooded");
  });

  it("lists gauge, candidate, and intersection views in one fixed order, with a stable key per entity", () => {
    const gaugeView = gaugeDetailView(gauge());
    const candidateView = chokepointDetailView(chokepointSurface());
    const intersectionView = intersectionDetailView({
      kind: "intersection",
      intersectionId: 9,
      latitude: 35.1,
      longitude: -82.2,
      coordinatesAvailable: true,
      scenarioStatus: "active",
      disabled: false,
      candidate: null,
    });
    render(createElement(NonMapDetailSurface, { views: [gaugeView, candidateView, intersectionView] }));
    const kinds = Array.from(screen.getByTestId("non-map-detail-surface").querySelectorAll("article")).map((el) => el.dataset["detailKind"]);
    expect(kinds).toEqual(["gauge", "chokepoint", "intersection"]);
    expect([gaugeView.key, candidateView.key, intersectionView.key]).toEqual(["gauge:12", "chokepoint:9", "intersection:9"]);
    expect(screen.queryByTestId("non-map-detail-empty")).toBeNull();
  });
});
