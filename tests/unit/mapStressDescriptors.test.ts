/**
 * Stress and discovery descriptors in `mapLayers.ts` (task 6.1).
 *
 * Requirements 9.5, 11.1-11.2, 11.6-11.9, 16.5, 16.7.
 */
import { describe, expect, it } from "vitest";

import { buildGraphIndexes } from "../../src/data/graphIndexes";
import {
  buildChokepointDescriptors,
  buildDisabledIntersectionDescriptors,
  buildDisabledRoadDescriptors,
  buildMapProjection,
  buildRoadDescriptors,
  buildStressPriority,
  CHOKEPOINT_DASH_ARRAYS,
  COORDINATES_UNAVAILABLE,
  describeStressOmissions,
  MAP_LEGEND,
  MAP_PANE_Z_INDEX,
  MAP_PANES,
  mergePrioritySet,
  projectIncidentRoadOrdinals,
} from "../../src/map/mapLayers";
import { buildViewportIndex } from "../../src/map/viewportIndex";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import { scenarioInputForPreset } from "../../src/scenario/presetCatalog";
import {
  buildGraphSnapshot,
  makeFloodLink,
  makeGauge,
  makeIntersection,
  makeRoad,
} from "../../src/testFixtures/graphGenerators";

/** 1 - 2 - 3 - 4; intersection 4 has an invalid latitude; roads 0 and 1 are parallel between 1 and 2. */
function fixture() {
  const intersections = [
    makeIntersection(1, { lat: 35.5, lon: -82.5 }),
    makeIntersection(2, { lat: 35.51, lon: -82.5 }),
    makeIntersection(3, { lat: 35.52, lon: -82.5 }),
    makeIntersection(4, { lat: Number.NaN, lon: -82.5 }),
  ];
  const roads = [
    makeRoad(0, 1, 2, 100),
    makeRoad(1, 1, 2, 120, "frontier"),
    makeRoad(2, 2, 3, 100),
    makeRoad(3, 3, 4, 100),
    makeRoad(4, 2, 2, 10),
  ];
  const snapshot = buildGraphSnapshot({
    intersections,
    gauges: [makeGauge(10)],
    roads,
    floods: [makeFloodLink(10, 1)],
  });
  const indexes = buildGraphIndexes(snapshot);
  const index = buildViewportIndex(snapshot.roads, indexes);
  const overlay = classifyScenario(snapshot, scenarioInputForPreset("clear-conditions"), 1);
  return { snapshot, indexes, index, overlay };
}

describe("stress panes and legend", () => {
  it("places stressPane and discoveryPane above flood content and below selection", () => {
    expect(MAP_PANES.indexOf("stressPane")).toBeGreaterThan(MAP_PANES.indexOf("floodPane"));
    expect(MAP_PANES.indexOf("discoveryPane")).toBeGreaterThan(MAP_PANES.indexOf("stressPane"));
    expect(MAP_PANES.indexOf("selectionPane")).toBeGreaterThan(MAP_PANES.indexOf("discoveryPane"));
    expect(MAP_PANE_Z_INDEX.stressPane).toBeGreaterThan(MAP_PANE_Z_INDEX.floodPane);
    expect(MAP_PANE_Z_INDEX.discoveryPane).toBeLessThan(MAP_PANE_Z_INDEX.selectionPane);
  });

  it("adds legend entries that describe each cue in words", () => {
    for (const id of ["disabled-intersection", "disabled-road", "chokepoint"] as const) {
      const entry = MAP_LEGEND.find((candidate) => candidate.id === id);
      expect(entry?.patternLabel.length ?? 0).toBeGreaterThan(0);
      expect(entry?.ariaLabel).toContain(entry?.patternLabel);
    }
    expect(MAP_LEGEND.find((entry) => entry.id === "disabled-intersection")?.patternLabel).toContain("square");
  });
});

describe("buildDisabledIntersectionDescriptors", () => {
  it("sorts and de-duplicates ids before projection and keeps invalid ones in entries", () => {
    const { index } = fixture();
    const build = buildDisabledIntersectionDescriptors([4, 3, 1, 3, 99], index);
    expect(build.descriptors.map((d) => d.intersectionId)).toEqual([1, 3]);
    expect(build.descriptors.every((d) => d.shape === "square-cross" && d.pane === "stressPane")).toBe(true);
    expect(build.omitted).toEqual([4, 99]);
    expect(build.skipped).toBe(2);
    expect(build.entries.map((e) => e.id)).toEqual([1, 3, 4, 99]);
    expect(build.entries.find((e) => e.id === 4)).toMatchObject({ onMap: false, coordinates: COORDINATES_UNAVAILABLE });
    expect(build.entries.find((e) => e.id === 1)?.onMap).toBe(true);
    expect(buildDisabledIntersectionDescriptors([1, 3, 4, 99], index)).toEqual(build);
  });
});

describe("incident road projection and disabled road descriptors", () => {
  it("projects ascending distinct incident ordinals, counting a self-loop once", () => {
    const { indexes } = fixture();
    expect(projectIncidentRoadOrdinals([2], indexes)).toEqual([0, 1, 2, 4]);
    expect(projectIncidentRoadOrdinals([2, 1], indexes)).toEqual([0, 1, 2, 4]);
    expect(projectIncidentRoadOrdinals([], indexes)).toEqual([]);
    expect(projectIncidentRoadOrdinals([12345], indexes)).toEqual([]);
  });

  it("keeps flood status separate from the exclusion cue and omits only undrawable roads", () => {
    const { indexes, index, overlay } = fixture();
    const ordinals = projectIncidentRoadOrdinals([3, 2], indexes);
    const build = buildDisabledRoadDescriptors([...ordinals].reverse(), index, overlay);
    expect(build.descriptors.map((d) => d.ordinal)).toEqual([0, 1, 2, 4]);
    expect(build.omitted).toEqual([3]);
    expect(build.entries.find((e) => e.id === 3)).toMatchObject({ onMap: false, coordinates: COORDINATES_UNAVAILABLE });
    for (const descriptor of build.descriptors) {
      expect(descriptor.shape).toBe("cross-hatch");
      expect(descriptor.pane).toBe("stressPane");
      expect(descriptor.style.dashArray).not.toBeNull();
      expect(descriptor.label).toContain("excluded because an endpoint intersection is disabled");
    }
    // Overlay status is carried unchanged, and the ordinary road descriptors still exist separately.
    const ordinary = buildRoadDescriptors([0, 1, 2], index, { overlay });
    expect(ordinary.descriptors.map((d) => d.status)).toEqual(build.descriptors.slice(0, 3).map((d) => d.scenarioStatus));
    expect(ordinary.descriptors.every((d) => d.pane !== "stressPane")).toBe(true);
  });
});

describe("buildChokepointDescriptors", () => {
  const candidates = [
    { intersectionId: 3, rank: 1, detachedCount: 9, detachedPercentage: 45, impactLabel: "hard_cut" as const },
    { intersectionId: 4, rank: 2, detachedCount: 5, detachedPercentage: 25, impactLabel: "detour" as const, distanceDeltaM: 800 },
    { intersectionId: 2, rank: 3, detachedCount: 1, detachedPercentage: 5, impactLabel: null },
  ];

  it("keeps discovery order, skips only invalid coordinates, and retains them in entries", () => {
    const { index } = fixture();
    const build = buildChokepointDescriptors(candidates, index, 2);
    expect(build.descriptors.map((d) => d.intersectionId)).toEqual([3, 2]);
    expect(build.descriptors.map((d) => d.rank)).toEqual([1, 3]);
    expect(build.omitted).toEqual([4]);
    expect(build.entries.map((e) => e.id)).toEqual([3, 4, 2]);
    expect(build.entries[1]).toMatchObject({ onMap: false, coordinates: COORDINATES_UNAVAILABLE, rank: 2, label: "detour" });
    const last = build.descriptors[1];
    expect(last).toMatchObject({ label: "unavailable", selected: true, shape: "ranked-diamond", pane: "discoveryPane" });
    expect(last?.dashArray).toBe(CHOKEPOINT_DASH_ARRAYS.unavailable);
    expect(last?.ariaLabel).toContain("(selected)");
    expect(build.descriptors[0]?.dashArray).toBe(CHOKEPOINT_DASH_ARRAYS.hard_cut);
  });

  it("gives every route-aware label a distinct dash pattern", () => {
    expect(new Set(Object.values(CHOKEPOINT_DASH_ARRAYS)).size).toBe(Object.keys(CHOKEPOINT_DASH_ARRAYS).length);
  });
});

describe("priority sets, omission text, and projection", () => {
  it("adds disabled ids, incident ordinals, and the selected candidate to the priority sets", () => {
    const priority = buildStressPriority({
      disabledIntersectionIds: [1, 2],
      incidentRoadOrdinals: [0, 4],
      selectedChokepointId: 3,
    });
    expect([...priority.intersectionIds].sort()).toEqual([1, 2, 3]);
    expect([...priority.roadOrdinals].sort()).toEqual([0, 4]);
    const base = new Set([9]);
    expect(mergePrioritySet(base, new Set())).toBe(base);
    expect([...mergePrioritySet(base, priority.roadOrdinals)].sort()).toEqual([0, 4, 9]);
  });

  it("describes omission counts, and nothing when all items are drawable", () => {
    expect(describeStressOmissions({ disabledIntersections: 0, disabledRoads: 0, chokepoints: 0, total: 0 })).toBeNull();
    const text = describeStressOmissions({ disabledIntersections: 1, disabledRoads: 2, chokepoints: 1, total: 4 });
    expect(text).toContain("1 disabled intersection");
    expect(text).toContain("2 excluded roads");
    expect(text).toContain("1 chokepoint candidate");
    expect(text).toContain(COORDINATES_UNAVAILABLE);
  });

  it("builds the stress groups in the whole-map projection and defaults to none", () => {
    const { indexes, index, overlay } = fixture();
    const base = {
      index,
      overlay,
      roadOrdinals: [0, 1, 2],
      intersectionIds: [],
      gaugeHwmIds: [],
      originId: null,
      destinationId: null,
    };
    const empty = buildMapProjection(base);
    expect(empty.disabledIntersections).toEqual([]);
    expect(empty.disabledRoads).toEqual([]);
    expect(empty.chokepoints).toEqual([]);
    expect(empty.stressOmissions.total).toBe(0);
    expect(empty.roads.stressPane).toEqual([]);

    const projection = buildMapProjection({
      ...base,
      disabledIntersectionIds: [4, 2],
      incidentRoadOrdinals: projectIncidentRoadOrdinals([4, 2], indexes),
      chokepoints: [{ intersectionId: 4, rank: 1, detachedCount: 2, impactLabel: "hard_cut" }],
      selectedChokepointId: 4,
    });
    expect(projection.disabledIntersections.map((d) => d.intersectionId)).toEqual([2]);
    expect(projection.chokepoints).toEqual([]);
    expect(projection.stressOmissions).toEqual({ disabledIntersections: 1, disabledRoads: 1, chokepoints: 1, total: 3 });
    expect(projection.stressEntries.chokepoints).toHaveLength(1);
    // Ordinary road descriptors are unchanged by stress input.
    expect(projection.roads).toEqual(empty.roads);
  });
});
