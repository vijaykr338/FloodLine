// @vitest-environment jsdom
/**
 * `MapView` component tests (task 6.4): the legend's non-color cues, the omission notes, the map's
 * keyboard controls with their focus/status text, and the callback identifiers shared with the lists.
 * Rendered with `@testing-library/react` on jsdom and a real Leaflet map (the 2D canvas is stubbed).
 *
 * Requirements 9.5-9.6, 10.3-10.5, 10.8-10.9, 11.1-11.2, 11.6-11.9.
 */
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildGraphIndexes } from "../../src/data/graphIndexes";
import { MapView, type MapViewHandle, type MapViewProps } from "../../src/map/MapView";
import { CHOKEPOINT_DASH_ARRAYS, DISABLED_ROAD_STYLE, STRESS_LEGEND, type ChokepointDescriptorInput } from "../../src/map/mapLayers";
import { buildGraphSnapshot, makeFloodLink, makeGauge, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";

/** 1 - 2 - 3 - 4 along one meridian; intersection 4 has an invalid latitude; gauge 10 sits at intersection 1. */
const snapshot = buildGraphSnapshot({
  intersections: [
    makeIntersection(1, { lat: 35.5, lon: -82.5 }),
    makeIntersection(2, { lat: 35.51, lon: -82.5 }),
    makeIntersection(3, { lat: 35.52, lon: -82.5 }),
    makeIntersection(4, { lat: Number.NaN, lon: -82.5 }),
  ],
  gauges: [makeGauge(10)],
  roads: [makeRoad(0, 1, 2, 100), makeRoad(1, 2, 3, 100), makeRoad(2, 3, 4, 100)],
  floods: [makeFloodLink(10, 1)],
});
const indexes = buildGraphIndexes(snapshot);

const candidate = (intersectionId: number, rank: number): ChokepointDescriptorInput => ({
  intersectionId,
  rank,
  detachedCount: 5,
  impactLabel: null,
});

function baseProps(overrides: Partial<MapViewProps> = {}): MapViewProps {
  return {
    snapshot,
    indexes,
    overlay: null,
    baselineRoute: null,
    floodSafeRoute: null,
    originId: null,
    destinationId: null,
    selectedGaugeId: null,
    ...overrides,
  };
}

const sizeDescriptors: Array<[string, PropertyDescriptor | undefined]> = [];

beforeEach(() => {
  // jsdom lays nothing out and has no 2D canvas or reduced-motion query.
  for (const name of ["clientWidth", "clientHeight"] as const) {
    sizeDescriptors.push([name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)]);
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => (name === "clientWidth" ? 800 : 600) });
  }
  const noopContext = new Proxy({}, { get: () => () => undefined, set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(noopContext as unknown as CanvasRenderingContext2D);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
    onchange: null,
  }));
  window.matchMedia = globalThis.matchMedia;
});

afterEach(() => {
  cleanup();
  for (const [name, descriptor] of sizeDescriptors.splice(0)) {
    if (descriptor === undefined) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    else Object.defineProperty(HTMLElement.prototype, name, descriptor);
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const status = (): string => screen.getByTestId("map-control-status").textContent ?? "";
const click = (testId: string): void => {
  fireEvent.click(screen.getByTestId(testId));
};

describe("MapView legend", () => {
  it("lists the stress and discovery cues with a pattern name, a spoken description, and a shape that is not color alone", () => {
    render(<MapView {...baseProps()} />);
    const legend = screen.getByTestId("map-legend");
    const group = within(legend).getByRole("region", { name: "Stress test and discovery" });
    const ids = Array.from(group.querySelectorAll("[data-legend-id]")).map((item) => item.getAttribute("data-legend-id"));
    expect(ids).toEqual(STRESS_LEGEND.map((entry) => entry.id));

    for (const entry of STRESS_LEGEND) {
      const item = group.querySelector(`[data-legend-id="${entry.id}"]`) as HTMLElement;
      expect(item.querySelector(".map-legend__label")?.textContent).toBe(entry.label);
      expect(item.querySelector(".map-legend__pattern")?.textContent?.trim()).toBe(entry.patternLabel);
      expect(item.querySelector(".sr-only")?.textContent).toContain(entry.description);
      const swatch = item.querySelector("svg");
      expect(swatch?.getAttribute("aria-hidden")).toBe("true");
    }

    const swatchOf = (id: string) => group.querySelector(`[data-legend-id="${id}"] svg`) as SVGElement;
    // Disabled intersection: a square with a cross.
    expect(swatchOf("disabled-intersection").querySelectorAll("rect")).toHaveLength(1);
    expect(swatchOf("disabled-intersection").querySelectorAll("line")).toHaveLength(2);
    // Excluded road: the dashed exclusion line over the ordinary road.
    const dashed = Array.from(swatchOf("disabled-road").querySelectorAll("line")).map((line) => line.getAttribute("stroke-dasharray"));
    expect(dashed).toContain(String(DISABLED_ROAD_STYLE.dashArray));
    // Candidate: a ranked diamond with a dashed ring, and a filled diamond for the selected one.
    const diamonds = Array.from(swatchOf("chokepoint").querySelectorAll("polygon"));
    expect(diamonds).toHaveLength(2);
    expect(diamonds[0]?.getAttribute("stroke-dasharray")).toBe(CHOKEPOINT_DASH_ARRAYS.detour);
    expect(Array.from(swatchOf("chokepoint").querySelectorAll("text")).map((text) => text.textContent)).toEqual(["1", "2"]);
  });

  it("keeps the earlier legend groups next to the new one", () => {
    render(<MapView {...baseProps()} />);
    const legend = screen.getByTestId("map-legend");
    for (const name of ["Road status", "Routes", "Markers", "Stress test and discovery"]) {
      expect(within(legend).getByRole("region", { name })).toBeTruthy();
    }
  });
});

describe("MapView omission notes and retained candidates", () => {
  const props = (): Partial<MapViewProps> => ({
    disabledIntersectionIds: [4, 2],
    chokepoints: [candidate(4, 1), candidate(2, 2)],
    selectedChokepointId: 2,
    onSelectChokepoint: vi.fn(),
  });

  it("counts what cannot be drawn, says coordinates unavailable, and keeps it in the keyboard list", async () => {
    const onSelectChokepoint = vi.fn();
    render(<MapView {...baseProps({ ...props(), onSelectChokepoint })} />);

    const warning = await screen.findByTestId("map-stress-warning");
    expect(warning.getAttribute("role")).toBe("note");
    expect(warning.textContent).toContain("1 disabled intersection");
    expect(warning.textContent).toContain("1 excluded road");
    expect(warning.textContent).toContain("1 chokepoint candidate");
    expect(warning.textContent).toContain("coordinates unavailable");
    expect(screen.getByTestId("map-summary").textContent).toContain(warning.textContent ?? "never");

    // The candidate without a coordinate is still the first one the keyboard reaches.
    click("map-candidate-first");
    expect(onSelectChokepoint).toHaveBeenCalledExactlyOnceWith(4);
    expect(status()).toContain("Selected ");
    expect(status()).toContain("coordinates unavailable");
  });

  it("shows no stress omission note when everything is drawable", async () => {
    const ref = createRef<MapViewHandle>();
    render(<MapView ref={ref} {...baseProps({ disabledIntersectionIds: [2], chokepoints: [candidate(3, 1)] })} />);
    await waitFor(() => expect(screen.getByTestId("map-view").getAttribute("data-map-ready")).toBe("true"));
    expect(ref.current?.getDiagnostics()?.counts?.stressOmissions.total).toBe(0);
    expect(screen.queryByTestId("map-stress-warning")).toBeNull();
    expect(screen.getByTestId("map-summary").textContent).toContain("1 disabled intersection, shown as squares with a cross");
    expect(screen.getByTestId("map-summary").textContent).toContain("1 chokepoint candidate, shown as numbered diamonds");
  });

  it("removes the omission note again when the lists are emptied (restore-all, reset-demo)", async () => {
    const view = render(<MapView {...baseProps(props())} />);
    await screen.findByTestId("map-stress-warning");
    view.rerender(<MapView {...baseProps({ disabledIntersectionIds: [], chokepoints: [], selectedChokepointId: null })} />);
    await waitFor(() => expect(screen.queryByTestId("map-stress-warning")).toBeNull());
    expect(screen.queryByTestId("map-candidate-tools")).toBeNull();
  });
});

describe("MapView keyboard controls", () => {
  it("announces zoom and reset in the polite status region", () => {
    render(<MapView {...baseProps()} />);
    const region = screen.getByTestId("map-control-status");
    expect(region.getAttribute("role")).toBe("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(status()).toBe("");

    click("map-zoom-in");
    expect(status()).toBe("Zoomed the map in.");
    click("map-zoom-out");
    expect(status()).toBe("Zoomed the map out.");
    click("map-reset-view");
    expect(status()).toBe("Map view reset to the full road network.");
    // Each control has a name that does not depend on its glyph.
    expect(screen.getByTestId("map-zoom-in").getAttribute("aria-label")).toBe("Zoom map in");
    expect(screen.getByTestId("map-reset-view").getAttribute("aria-label")).toBe("Reset map to full network");
  });

  it("makes the map region focusable and described by the instructions and the summary", () => {
    render(<MapView {...baseProps()} />);
    const canvas = screen.getByTestId("map-canvas");
    expect(canvas.getAttribute("tabindex")).toBe("0");
    expect(canvas.getAttribute("role")).toBe("region");
    const described = (canvas.getAttribute("aria-describedby") ?? "").split(" ");
    expect(described).toContain(screen.getByTestId("map-instructions").id);
    expect(described).toContain(screen.getByTestId("map-summary").id);
    expect(screen.getByTestId("map-instructions").textContent).toContain("chokepoint candidates");
  });

  it("steps through candidates in discovery order with wrap-around, reporting the same identifiers each time", () => {
    const onSelectChokepoint = vi.fn();
    const chokepoints = [candidate(3, 1), candidate(2, 2), candidate(4, 3)];
    const view = render(<MapView {...baseProps({ chokepoints, selectedChokepointId: null, onSelectChokepoint })} />);

    click("map-candidate-first");
    click("map-candidate-previous"); // nothing selected: last
    click("map-candidate-next"); // nothing selected: first
    expect(onSelectChokepoint.mock.calls.map(([id]) => id)).toEqual([3, 4, 3]);

    onSelectChokepoint.mockClear();
    view.rerender(<MapView {...baseProps({ chokepoints, selectedChokepointId: 4, onSelectChokepoint })} />);
    click("map-candidate-next"); // wraps to the first
    expect(onSelectChokepoint).toHaveBeenLastCalledWith(3);
    view.rerender(<MapView {...baseProps({ chokepoints, selectedChokepointId: 3, onSelectChokepoint })} />);
    click("map-candidate-previous"); // wraps to the last
    expect(onSelectChokepoint).toHaveBeenLastCalledWith(4);
    expect(status()).toContain("Selected ");
  });

  it("selects the candidate nearest the map center, skipping one without a coordinate, and says when none can be", () => {
    const onSelectChokepoint = vi.fn();
    const view = render(
      <MapView {...baseProps({ chokepoints: [candidate(4, 1), candidate(2, 2)], onSelectChokepoint })} />,
    );
    click("map-candidate-center");
    expect(onSelectChokepoint).toHaveBeenCalledExactlyOnceWith(2);

    onSelectChokepoint.mockClear();
    view.rerender(<MapView {...baseProps({ chokepoints: [candidate(4, 1)], onSelectChokepoint })} />);
    click("map-candidate-center");
    expect(onSelectChokepoint).not.toHaveBeenCalled();
    expect(status()).toBe("No chokepoint candidate with a valid coordinate was found.");
  });

  it("offers the candidate controls only when there are candidates and a handler", () => {
    const view = render(<MapView {...baseProps({ chokepoints: [candidate(2, 1)] })} />);
    expect(screen.queryByTestId("map-candidate-tools")).toBeNull();
    view.rerender(<MapView {...baseProps({ chokepoints: [], onSelectChokepoint: vi.fn() })} />);
    expect(screen.queryByTestId("map-candidate-tools")).toBeNull();
    view.rerender(<MapView {...baseProps({ chokepoints: [candidate(2, 1)], onSelectChokepoint: vi.fn() })} />);
    expect(screen.getByTestId("map-candidate-tools")).toBeTruthy();
    view.rerender(<MapView {...baseProps({ showKeyboardControls: false, chokepoints: [candidate(2, 1)], onSelectChokepoint: vi.fn() })} />);
    expect(screen.queryByTestId("map-keyboard-controls")).toBeNull();
    // The map itself stays keyboard reachable.
    expect(screen.getByTestId("map-canvas").getAttribute("tabindex")).toBe("0");
  });

  it("the use-map-center buttons report the identifier of the nearest intersection or gauge with the right role or source", () => {
    const onSelectIntersection = vi.fn();
    const onSelectGauge = vi.fn();
    render(<MapView {...baseProps({ onSelectIntersection, onSelectGauge })} />);

    click("map-center-details");
    click("map-center-origin");
    click("map-center-destination");
    const calls = onSelectIntersection.mock.calls as Array<[number, string | null]>;
    expect(calls.map(([, role]) => role)).toEqual([null, "origin", "destination"]);
    const [first] = calls[0] as [number, string | null];
    expect([1, 2, 3]).toContain(first); // never the intersection without a coordinate
    expect(new Set(calls.map(([id]) => id)).size).toBe(1);
    expect(status()).toMatch(/^Destination set to /);

    click("map-center-gauge");
    expect(onSelectGauge).toHaveBeenCalledExactlyOnceWith(10, "keyboard");
    expect(status()).toContain("Selected gauge ");
  });

  it("hides the use-map-center tools when no selection handler is wired", () => {
    render(<MapView {...baseProps()} />);
    expect(screen.queryByTestId("map-center-tools")).toBeNull();
  });
});

describe("MapView map callbacks", () => {
  it("a candidate marker click reports the same identifier as the keyboard control", async () => {
    const onSelectChokepoint = vi.fn();
    const ref = createRef<MapViewHandle>();
    const { container } = render(
      <MapView ref={ref} {...baseProps({ chokepoints: [candidate(2, 1), candidate(3, 2)], onSelectChokepoint })} />,
    );
    await act(async () => {
      ref.current?.flush();
    });
    const marker = container.querySelector<HTMLElement>('[data-testid="chokepoint-marker"][data-intersection-id="2"]');
    expect(marker?.getAttribute("aria-label")).toContain("Chokepoint rank 1: intersection 2");
    fireEvent.click(marker as HTMLElement);
    click("map-candidate-first");
    expect(onSelectChokepoint.mock.calls).toEqual([[2], [2]]);
  });

  it("a map click on a gauge reports its id from the map, and one elsewhere reports the nearest intersection", async () => {
    const onSelectGauge = vi.fn();
    const onSelectIntersection = vi.fn();
    const ref = createRef<MapViewHandle>();
    render(<MapView ref={ref} {...baseProps({ onSelectGauge, onSelectIntersection })} />);
    const host = screen.getByTestId("map-canvas");
    const clickCenter = (): void => {
      fireEvent.click(host, { clientX: 400, clientY: 300 });
    };

    await act(async () => {
      ref.current?.panTo(35.5, -82.5, 15);
      ref.current?.flush();
    });
    clickCenter();
    expect(onSelectGauge).toHaveBeenCalledExactlyOnceWith(10, "map");

    await act(async () => {
      ref.current?.panTo(35.52, -82.5, 15);
      ref.current?.flush();
    });
    clickCenter();
    expect(onSelectIntersection).toHaveBeenCalledExactlyOnceWith(3, null);
  });
});
