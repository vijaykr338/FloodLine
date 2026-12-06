// @vitest-environment jsdom
/**
 * Keyed stress and discovery layer sets in `LeafletController` (task 6.2): sync, clear paths,
 * coalesced updates, and destroy. Task 6.4 extends this with the full lifecycle matrix.
 *
 * Requirements 10.2-10.10, 11.1-11.9, 17.9.
 */
import * as L from "leaflet";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildGraphIndexes } from "../../src/data/graphIndexes";
import {
  intersectionDetailView,
  type DetailTarget,
  type DetailView,
  type IntersectionDetailSurface,
} from "../../src/map/detailSurfaces";
import {
  KeyedLayerSet,
  LeafletController,
  type LayerSink,
  type MapControllerCallbacks,
} from "../../src/map/leafletController";
import { buildViewportIndex } from "../../src/map/viewportIndex";
import { buildGraphSnapshot, makeFloodLink, makeGauge, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";

/** 1 - 2 - 3 - 4 along one meridian; intersection 4 has an invalid latitude. */
function fixture() {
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
  return { indexes, index: buildViewportIndex(snapshot.roads, indexes) };
}

const candidate = (intersectionId: number, rank: number) =>
  ({ intersectionId, rank, detachedCount: 5, impactLabel: null }) as const;

describe("LeafletController stress and discovery layers", () => {
  let container: HTMLElement;
  let controller: LeafletController;
  const callbacks: MapControllerCallbacks = {};

  beforeEach(() => {
    // jsdom has no 2D canvas. Leaflet's Canvas renderer only needs a context that accepts drawing calls.
    const noopContext = new Proxy({}, { get: () => () => undefined, set: () => true });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(noopContext as unknown as CanvasRenderingContext2D);
    container = document.createElement("div");
    // jsdom lays nothing out; give the map a real size so the viewport covers the fixture.
    Object.defineProperty(container, "clientWidth", { value: 800 });
    Object.defineProperty(container, "clientHeight", { value: 600 });
    document.body.appendChild(container);
    const { indexes, index } = fixture();
    controller = new LeafletController({
      container,
      viewportIndex: index,
      indexes,
      getCallbacks: () => callbacks,
      performanceRecorder: null,
    });
  });

  afterEach(() => {
    controller.destroy();
    container.remove();
    vi.restoreAllMocks();
  });

  it("draws disabled markers, incident-road cues, and candidates, and counts omitted ones", () => {
    controller.update({ disabledIntersectionIds: [2, 4], chokepoints: [candidate(3, 1), candidate(4, 2)], selectedChokepointId: 3 });
    controller.flush();
    const { layerSets, counts } = controller.getDiagnostics();
    // Intersection 4 has no coordinate: its marker and its incident road (road 2) are omitted.
    expect(layerSets.disabledIntersections).toBe(1);
    expect(layerSets.disabledRoads).toBe(2);
    expect(layerSets.discoveredChokepoints).toBe(1);
    expect(counts?.stressOmissions).toMatchObject({ disabledIntersections: 1, disabledRoads: 1, chokepoints: 1, total: 3 });
  });

  it("clears disabled sets at once when the disabled list empties (restore-all, reset-demo)", () => {
    controller.update({ disabledIntersectionIds: [2] });
    controller.flush();
    expect(controller.getDiagnostics().layerSets.disabledIntersections).toBe(1);
    const clear = vi.spyOn(KeyedLayerSet.prototype, "clear");
    controller.update({ disabledIntersectionIds: [] });
    // No flush: the clear is synchronous.
    expect(controller.getDiagnostics().layerSets.disabledIntersections).toBe(0);
    expect(controller.getDiagnostics().layerSets.disabledRoads).toBe(0);
    expect(clear).toHaveBeenCalled();
  });

  it("clears candidates when discovery becomes empty and ignores a same-content rebuild", () => {
    controller.update({ chokepoints: [candidate(2, 1), candidate(3, 2)] });
    controller.flush();
    expect(controller.getDiagnostics().layerSets.discoveredChokepoints).toBe(2);
    const renders = controller.getDiagnostics().renderCount;
    controller.update({ chokepoints: [candidate(2, 1), candidate(3, 2)] });
    controller.flush();
    expect(controller.getDiagnostics().renderCount).toBe(renders);
    controller.update({ chokepoints: [] });
    expect(controller.getDiagnostics().layerSets.discoveredChokepoints).toBe(0);
  });

  it("replaces a stale candidate set by key", () => {
    controller.update({ chokepoints: [candidate(2, 1), candidate(3, 2)] });
    controller.flush();
    controller.update({ chokepoints: [candidate(3, 1)] });
    controller.flush();
    expect(controller.getDiagnostics().layerSets.discoveredChokepoints).toBe(1);
  });

  it("coalesces several updates in one frame into one render", () => {
    controller.flush();
    const before = controller.getDiagnostics().renderCount;
    controller.update({ disabledIntersectionIds: [2] });
    controller.update({ chokepoints: [candidate(3, 1)] });
    controller.update({ selectedChokepointId: 3 });
    controller.flush();
    expect(controller.getDiagnostics().renderCount).toBe(before + 1);
  });

  it("a candidate marker click selects through the shared callback, opens a text-only popup, and clearing closes it", () => {
    const onSelectChokepoint = vi.fn();
    callbacks.onSelectChokepoint = onSelectChokepoint;
    controller.update({ chokepoints: [{ ...candidate(2, 1), detachedPercentage: 12.5, distanceDeltaM: 40 }] });
    controller.flush();

    const marker = container.querySelector<HTMLElement>('[data-testid="chokepoint-marker"]');
    expect(marker?.getAttribute("aria-label")).toContain("Chokepoint rank 1: intersection 2");
    marker?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    expect(onSelectChokepoint).toHaveBeenCalledExactlyOnceWith(2);
    expect(controller.getDiagnostics().layerSets.popups).toBe(1);
    const popup = container.querySelector(".chokepoint-popup");
    expect(popup?.textContent).toContain("Intersection 2");
    expect(popup?.textContent).toContain("Route delta: 40 m longer");
    expect(popup?.querySelector("*:not(strong):not(p)")).toBeNull();

    controller.update({ chokepoints: [] });
    expect(controller.getDiagnostics().layerSets.popups).toBe(0);
    expect(container.querySelector(".chokepoint-popup")).toBeNull();
    delete callbacks.onSelectChokepoint;
  });

  it("destroy clears every keyed set, removes the map once, and ignores late updates", () => {
    controller.update({ disabledIntersectionIds: [2], chokepoints: [candidate(3, 1)] });
    controller.flush();
    const map = controller.getMap();
    const remove = vi.spyOn(map as NonNullable<typeof map>, "remove");
    const clear = vi.spyOn(KeyedLayerSet.prototype, "clear");

    controller.destroy();
    controller.destroy();

    expect(remove).toHaveBeenCalledTimes(1);
    // popup, candidates, disabled markers, disabled roads, three road sets, intersections, gauges, halos.
    expect(clear).toHaveBeenCalledTimes(10);
    const diagnostics = controller.getDiagnostics();
    expect(diagnostics.destroyed).toBe(true);
    expect(Object.values(diagnostics.layerSets).every((size) => size === 0)).toBe(true);

    controller.update({ disabledIntersectionIds: [2], chokepoints: [candidate(3, 1)] });
    controller.flush();
    expect(controller.getDiagnostics().layerSets.disabledIntersections).toBe(0);
    expect(controller.getMap()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Task 6.4: the full lifecycle matrix.
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("KeyedLayerSet", () => {
  interface Item {
    readonly k: string;
    readonly v: string;
  }
  function make() {
    const sink = { addLayer: vi.fn(), removeLayer: vi.fn(), clearLayers: vi.fn() } satisfies LayerSink;
    const build = vi.fn((item: Item) => ({ built: `${item.k}:${item.v}` }) as unknown as L.Layer);
    const set = new KeyedLayerSet<Item>(sink, build, (item) => item.k, (item) => item.v);
    return { sink, build, set };
  }

  it("adds new keys, skips unchanged ones, replaces a changed signature, and removes stale keys", () => {
    const { sink, build, set } = make();
    set.sync([{ k: "a", v: "1" }, { k: "b", v: "1" }]);
    expect(set.keys()).toEqual(["a", "b"]);
    expect(sink.addLayer).toHaveBeenCalledTimes(2);

    set.sync([{ k: "a", v: "1" }, { k: "b", v: "1" }]);
    expect(build).toHaveBeenCalledTimes(2);

    set.sync([{ k: "a", v: "2" }, { k: "b", v: "1" }]);
    expect(build).toHaveBeenCalledTimes(3);
    expect(sink.removeLayer).toHaveBeenCalledTimes(1);

    set.sync([{ k: "b", v: "1" }]);
    expect(set.keys()).toEqual(["b"]);
    expect(sink.removeLayer).toHaveBeenCalledTimes(2);
  });

  it("clear empties the sink and the entries, and forget drops an entry without touching the sink", () => {
    const { sink, set } = make();
    set.sync([{ k: "a", v: "1" }, { k: "b", v: "1" }]);
    const layer = set.keys().length === 2 ? (sink.addLayer.mock.calls[0]?.[0] as L.Layer) : null;
    set.forget(layer as L.Layer);
    expect(set.keys()).toEqual(["b"]);
    expect(sink.removeLayer).not.toHaveBeenCalled();

    set.clear();
    expect(sink.clearLayers).toHaveBeenCalledTimes(1);
    expect(set.size).toBe(0);
    expect(set.keys()).toEqual([]);
  });
});

describe("LeafletController lifecycle matrix", () => {
  let container: HTMLElement;
  let controller: LeafletController;
  let callbacks: MapControllerCallbacks;
  const observe = vi.fn();
  const disconnect = vi.fn();

  /** Every keyed set the controller owns, by field name. Private by design; tests read them to spy on `clear()`. */
  function keyedSets(): Readonly<Record<string, KeyedLayerSet<never>>> {
    const internal = controller as unknown as Record<string, unknown> & {
      roadSets: ReadonlyMap<string, KeyedLayerSet<never>>;
    };
    const named: Record<string, KeyedLayerSet<never>> = {};
    for (const field of [
      "disabledRoadSet",
      "disabledIntersectionSet",
      "discoveredChokepointSet",
      "popupSet",
      "intersectionSet",
      "gaugeSet",
      "haloSet",
    ]) {
      named[field] = internal[field] as KeyedLayerSet<never>;
    }
    for (const [pane, set] of internal.roadSets) named[`roadSet:${pane}`] = set;
    return named;
  }

  function spyOnClears(): Record<string, ReturnType<typeof vi.spyOn>> {
    return Object.fromEntries(Object.entries(keyedSets()).map(([name, set]) => [name, vi.spyOn(set, "clear")]));
  }

  const markerIds = (): string[] =>
    Array.from(container.querySelectorAll<HTMLElement>('[data-testid="chokepoint-marker"]'))
      .map((element) => element.dataset["intersectionId"] ?? "")
      .sort();
  const disabledMarkers = (): number => container.querySelectorAll(".flood-map-disabled-icon").length;
  const clickMarker = (id: number): void => {
    const marker = container.querySelector<HTMLElement>(`[data-testid="chokepoint-marker"][data-intersection-id="${id}"]`);
    expect(marker).not.toBeNull();
    marker?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  };
  const clickMap = (lat: number, lon: number): void => {
    (controller.getMap() as L.Map).fire("click", { latlng: L.latLng(lat, lon) });
  };

  beforeEach(() => {
    observe.mockClear();
    disconnect.mockClear();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = observe;
        disconnect = disconnect;
        unobserve = vi.fn();
      },
    );
    const noopContext = new Proxy({}, { get: () => () => undefined, set: () => true });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(noopContext as unknown as CanvasRenderingContext2D);
    container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 800 });
    Object.defineProperty(container, "clientHeight", { value: 600 });
    document.body.appendChild(container);
    callbacks = {};
    const { indexes, index } = fixture();
    controller = new LeafletController({
      container,
      viewportIndex: index,
      indexes,
      getCallbacks: () => callbacks,
      performanceRecorder: null,
    });
  });

  afterEach(() => {
    controller.destroy();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("destroy calls clear() once on every keyed set and leaves each empty", () => {
    callbacks.onSelectChokepoint = vi.fn();
    controller.update({ disabledIntersectionIds: [2], chokepoints: [candidate(3, 1)], selectedChokepointId: 3 });
    controller.flush();
    clickMarker(3);
    const before = controller.getDiagnostics().layerSets;
    expect(before).toMatchObject({ disabledIntersections: 1, disabledRoads: 2, discoveredChokepoints: 1, popups: 1 });

    const sets = keyedSets();
    expect(Object.keys(sets).sort()).toEqual(
      [
        "discoveredChokepointSet",
        "disabledIntersectionSet",
        "disabledRoadSet",
        "gaugeSet",
        "haloSet",
        "intersectionSet",
        "popupSet",
        "roadSet:floodPane",
        "roadSet:frontierPane",
        "roadSet:roadsPane",
      ].sort(),
    );
    const clears = spyOnClears();
    controller.destroy();
    for (const [name, spy] of Object.entries(clears)) expect(spy, name).toHaveBeenCalledTimes(1);
    for (const [name, set] of Object.entries(sets)) expect(set.size, name).toBe(0);
  });

  it("restore-all and reset-demo clear only the disabled sets through clear(), close the popup, and keep candidates", () => {
    callbacks.onSelectChokepoint = vi.fn();
    controller.update({ disabledIntersectionIds: [2], chokepoints: [candidate(3, 1)] });
    controller.flush();
    clickMarker(3);
    expect(disabledMarkers()).toBe(1);

    const clears = spyOnClears();
    controller.update({ disabledIntersectionIds: [] });
    expect(clears["disabledRoadSet"]).toHaveBeenCalled();
    expect(clears["disabledIntersectionSet"]).toHaveBeenCalled();
    expect(clears["popupSet"]).toHaveBeenCalled();
    controller.flush();
    expect(clears["discoveredChokepointSet"]).not.toHaveBeenCalled();
    expect(disabledMarkers()).toBe(0);
    expect(markerIds()).toEqual(["3"]);
    expect(controller.getDiagnostics().layerSets).toMatchObject({ disabledRoads: 0, disabledIntersections: 0, popups: 0 });
  });

  it("empty discovery clears the candidate set and its popup through clear(), and keeps disabled markers", () => {
    callbacks.onSelectChokepoint = vi.fn();
    controller.update({ disabledIntersectionIds: [2], chokepoints: [candidate(2, 1), candidate(3, 2)] });
    controller.flush();
    clickMarker(2);
    expect(markerIds()).toEqual(["2", "3"]);

    const clears = spyOnClears();
    controller.update({ chokepoints: [] });
    expect(clears["discoveredChokepointSet"]).toHaveBeenCalled();
    expect(clears["popupSet"]).toHaveBeenCalled();
    expect(clears["disabledRoadSet"]).not.toHaveBeenCalled();
    expect(clears["disabledIntersectionSet"]).not.toHaveBeenCalled();
    expect(markerIds()).toEqual([]);
    expect(container.querySelector(".chokepoint-popup")).toBeNull();
    expect(disabledMarkers()).toBe(1);
    controller.flush();
    expect(controller.getDiagnostics().layerSets).toMatchObject({ discoveredChokepoints: 0, popups: 0, disabledIntersections: 1 });
  });

  it("reset-demo (disabled ids and candidates both gone) clears every stress set and every marker", () => {
    controller.update({ disabledIntersectionIds: [2, 3], chokepoints: [candidate(2, 1)], selectedChokepointId: 2 });
    controller.flush();
    expect(disabledMarkers()).toBe(2);

    const clears = spyOnClears();
    controller.update({ disabledIntersectionIds: [], chokepoints: [], selectedChokepointId: null });
    for (const name of ["disabledRoadSet", "disabledIntersectionSet", "discoveredChokepointSet", "popupSet"]) {
      expect(clears[name], name).toHaveBeenCalled();
    }
    controller.flush();
    expect(disabledMarkers()).toBe(0);
    expect(markerIds()).toEqual([]);
    const { disabledRoads, disabledIntersections, discoveredChokepoints, popups } = controller.getDiagnostics().layerSets;
    expect([disabledRoads, disabledIntersections, discoveredChokepoints, popups]).toEqual([0, 0, 0, 0]);
  });

  it("removes stale candidate and disabled markers when the lists are replaced, and closes a popup for a candidate that left", () => {
    callbacks.onSelectChokepoint = vi.fn();
    controller.update({ disabledIntersectionIds: [2], chokepoints: [candidate(2, 1), candidate(3, 2)] });
    controller.flush();
    const sets = keyedSets();
    expect(sets["discoveredChokepointSet"]?.keys()).toEqual(["2", "3"]);
    clickMarker(2);
    expect(controller.getDiagnostics().layerSets.popups).toBe(1);

    controller.update({ disabledIntersectionIds: [3], chokepoints: [candidate(3, 1)] });
    controller.flush();
    expect(sets["discoveredChokepointSet"]?.keys()).toEqual(["3"]);
    expect(markerIds()).toEqual(["3"]);
    expect(sets["disabledIntersectionSet"]?.keys()).toEqual(["3"]);
    expect(disabledMarkers()).toBe(1);
    // Intersection 3 is incident to roads 1 and 2; road 2 reaches the invalid intersection 4 and is omitted.
    expect(sets["disabledRoadSet"]?.keys()).toEqual(["1"]);
    expect(controller.getDiagnostics().layerSets.popups).toBe(0);
    expect(container.querySelector(".chokepoint-popup")).toBeNull();
  });

  it("re-renders the candidate marker when its selected flag changes", () => {
    controller.update({ chokepoints: [candidate(2, 1), candidate(3, 2)], selectedChokepointId: 2 });
    controller.flush();
    const selected = () =>
      Array.from(container.querySelectorAll<HTMLElement>('[data-testid="chokepoint-marker"]'))
        .filter((element) => element.dataset["selected"] === "true")
        .map((element) => element.dataset["intersectionId"]);
    expect(selected()).toEqual(["2"]);
    controller.update({ selectedChokepointId: 3 });
    controller.flush();
    expect(selected()).toEqual(["3"]);
  });

  describe("destroy and late updates", () => {
    it("cancels a pending frame, so a queued update never renders or reports", async () => {
      const onViewportRendered = vi.fn();
      callbacks.onViewportRendered = onViewportRendered;
      await sleep(80); // let the initial render and its paint frame finish
      const renderCount = controller.getDiagnostics().renderCount;
      onViewportRendered.mockClear();
      const cancel = vi.spyOn(globalThis, "cancelAnimationFrame");

      controller.update({ disabledIntersectionIds: [2], chokepoints: [candidate(3, 1)] });
      controller.destroy();
      expect(cancel).toHaveBeenCalled();
      await sleep(80);

      expect(onViewportRendered).not.toHaveBeenCalled();
      expect(controller.getDiagnostics().renderCount).toBe(renderCount);
      expect(container.querySelector(".flood-map-disabled-icon")).toBeNull();
    });

    it("disconnects the resize observer, detaches map and document listeners, and removes the map once", () => {
      const onSelectIntersection = vi.fn();
      callbacks.onSelectIntersection = onSelectIntersection;
      expect(observe).toHaveBeenCalledWith(container);
      const map = controller.getMap() as L.Map;
      const off = vi.spyOn(map, "off");
      const remove = vi.spyOn(map, "remove");
      const removeKey = vi.spyOn(document, "removeEventListener");

      clickMap(35.52, -82.5); // opens the intersection popup, which installs the O/D key handler
      expect(controller.getDiagnostics().layerSets.popups).toBe(1);
      onSelectIntersection.mockClear();

      controller.destroy();
      controller.destroy();

      expect(disconnect).toHaveBeenCalledTimes(1);
      for (const type of ["moveend", "zoomend", "click", "popupclose"]) {
        expect(off, type).toHaveBeenCalledWith(type, expect.any(Function));
      }
      expect(removeKey).toHaveBeenCalledWith("keydown", expect.any(Function));
      expect(remove).toHaveBeenCalledTimes(1);

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "o" }));
      expect(onSelectIntersection).not.toHaveBeenCalled();
    });

    it("ignores every late call and a late marker click, and cannot repopulate any keyed set", () => {
      const onSelectChokepoint = vi.fn();
      callbacks.onSelectChokepoint = onSelectChokepoint;
      controller.update({ chokepoints: [candidate(3, 1)] });
      controller.flush();
      const marker = container.querySelector<HTMLElement>('[data-testid="chokepoint-marker"]');
      expect(marker).not.toBeNull();
      const sets = keyedSets();

      controller.destroy();
      expect(() => {
        controller.update({ disabledIntersectionIds: [2], chokepoints: [candidate(2, 1), candidate(3, 2)], selectedChokepointId: 2 });
        controller.setGaugeImpact(new Map());
        controller.flush();
        controller.panTo(35.5, -82.5);
        controller.fitToBounds();
      }).not.toThrow();
      marker?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

      expect(onSelectChokepoint).not.toHaveBeenCalled();
      expect(controller.getMap()).toBeNull();
      expect(Object.values(controller.getDiagnostics().layerSets).every((size) => size === 0)).toBe(true);
      for (const [name, set] of Object.entries(sets)) expect(set.size, name).toBe(0);
    });
  });

  describe("map callback identifiers", () => {
    it("a map click reports the same identifiers the lists and keyboard controls use", () => {
      const onSelectGauge = vi.fn();
      const onSelectIntersection = vi.fn();
      Object.assign(callbacks, { onSelectGauge, onSelectIntersection });
      controller.setGaugeImpact(new Map([[10, { rank: 1, floodedRoadLengthM: 1200, floodedRoadCount: 2 }]]));

      // On the gauge: gauge selection, popup with the gauge facts.
      clickMap(35.5, -82.5);
      expect(onSelectGauge).toHaveBeenCalledExactlyOnceWith(10);
      expect(onSelectIntersection).not.toHaveBeenCalled();
      const gaugePopup = container.querySelector<HTMLElement>('[data-testid="gauge-popup"]');
      expect(gaugePopup?.dataset["hwmId"]).toBe("10");
      expect(Array.from(gaugePopup?.children ?? []).map((child) => child.textContent)).toEqual([
        "Flood gauge 10",
        "Intersection 1",
        "35.50000, -82.50000",
        "Chokepoint rank 1",
        "Simulated impact: 1.20 km flooded road within one road hop",
        "Scenario status: unknown",
        "Not disabled",
        "Selected",
      ]);

      // Away from every gauge: the nearest intersection, with no pick role.
      clickMap(35.52, -82.5);
      expect(onSelectIntersection).toHaveBeenCalledExactlyOnceWith(3, null);
      const popup = container.querySelector<HTMLElement>('[data-testid="intersection-popup"]');
      expect(popup?.dataset["intersectionId"]).toBe("3");
      expect(controller.getDiagnostics().layerSets.popups).toBe(1);

      // The popup's own buttons and O/D keys report the same id with a role, then close the popup.
      onSelectIntersection.mockClear();
      container.querySelector<HTMLButtonElement>('[data-testid="popup-set-origin"]')?.click();
      expect(onSelectIntersection).toHaveBeenCalledExactlyOnceWith(3, "origin");
      expect(controller.getDiagnostics().layerSets.popups).toBe(0);

      onSelectIntersection.mockClear();
      clickMap(35.52, -82.5);
      onSelectIntersection.mockClear();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "d" }));
      expect(onSelectIntersection).toHaveBeenCalledExactlyOnceWith(3, "destination");
      expect(controller.getDiagnostics().layerSets.popups).toBe(0);
    });

    it("in pick mode a click, a gauge click, and a candidate marker click all select an intersection with the role", () => {
      const onSelectGauge = vi.fn();
      const onSelectIntersection = vi.fn();
      const onSelectChokepoint = vi.fn();
      Object.assign(callbacks, { onSelectGauge, onSelectIntersection, onSelectChokepoint });
      controller.update({ pickMode: "origin", chokepoints: [candidate(2, 1)] });
      controller.flush();

      clickMap(35.52, -82.5);
      clickMap(35.5, -82.5); // on the gauge, but gauges are not picked in pick mode
      clickMarker(2);

      expect(onSelectIntersection.mock.calls).toEqual([
        [3, "origin"],
        [1, "origin"],
        [2, "origin"],
      ]);
      expect(onSelectGauge).not.toHaveBeenCalled();
      expect(onSelectChokepoint).not.toHaveBeenCalled();
      expect(controller.getDiagnostics().layerSets.popups).toBe(0);

      controller.update({ pickMode: null });
      clickMarker(2);
      expect(onSelectChokepoint).toHaveBeenCalledExactlyOnceWith(2);
    });

    it("popups render the resolver's view as text only, never as markup", () => {
      const hostile = "<img src=x onerror=alert(1)>";
      const surface: IntersectionDetailSurface = {
        kind: "intersection",
        intersectionId: 3,
        latitude: null,
        longitude: null,
        coordinatesAvailable: false,
        scenarioStatus: hostile,
        disabled: true,
        candidate: null,
      };
      const resolveDetail = vi.fn((_target: DetailTarget): DetailView | null => intersectionDetailView(surface));
      Object.assign(callbacks, { onSelectIntersection: vi.fn(), resolveDetail });

      clickMap(35.52, -82.5);

      expect(resolveDetail).toHaveBeenCalledWith({ kind: "intersection", id: 3 });
      const popup = container.querySelector<HTMLElement>(".leaflet-popup-content");
      expect(popup?.querySelector("img")).toBeNull();
      expect(popup?.querySelector('[data-row-id="scenario-status"]')?.textContent).toBe(`Scenario status: ${hostile}`);
      expect(popup?.querySelector('[data-row-id="coordinates"]')?.textContent).toBe("coordinates unavailable");
      expect(popup?.querySelector('[data-testid="intersection-popup"]')?.getAttribute("data-coordinates-available")).toBe("false");
    });

    it("asks the resolver for a gauge as selected, since the popup is opened by a selection", () => {
      const resolveDetail = vi.fn((_target: DetailTarget): DetailView | null => null);
      Object.assign(callbacks, { onSelectGauge: vi.fn(), resolveDetail });
      clickMap(35.5, -82.5);
      expect(resolveDetail).toHaveBeenCalledWith({ kind: "gauge", id: 10, selected: true });
      // No impact is known, so the controller falls back to an identifier row plus a reason.
      expect(container.querySelector('[data-testid="gauge-popup"] [data-row-id="unavailable"]')?.textContent).toBe(
        "Road impact not available yet",
      );
    });
  });
});
