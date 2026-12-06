/**
 * Candidate selection helpers in `mapSelection.ts` (task 6.2): nearest candidate, keyboard steps over
 * the complete list, and the plain-text summary. Requirements 9.5-9.6, 10.3-10.5.
 */
import { describe, expect, it } from "vitest";

import { buildGraphIndexes } from "../../src/data/graphIndexes";
import { selectNearestChokepoint, stepChokepointSelection, summarizeChokepoint } from "../../src/map/mapSelection";
import { buildViewportIndex } from "../../src/map/viewportIndex";
import { buildGraphSnapshot, makeIntersection, makeRoad } from "../../src/testFixtures/graphGenerators";

function fixture() {
  const snapshot = buildGraphSnapshot({
    intersections: [
      makeIntersection(1, { lat: 35.5, lon: -82.5 }),
      makeIntersection(2, { lat: 35.51, lon: -82.5 }),
      makeIntersection(3, { lat: Number.NaN, lon: -82.5 }),
    ],
    gauges: [],
    roads: [makeRoad(0, 1, 2, 100), makeRoad(1, 2, 3, 100)],
    floods: [],
  });
  const indexes = buildGraphIndexes(snapshot);
  return { indexes, index: buildViewportIndex(snapshot.roads, indexes) };
}

describe("selectNearestChokepoint", () => {
  it("returns the nearest drawable candidate and skips one without a coordinate", () => {
    const { index } = fixture();
    expect(selectNearestChokepoint(index, [3, 1, 2], 35.5099, -82.5)?.intersectionId).toBe(2);
    expect(selectNearestChokepoint(index, [3], 35.5, -82.5)).toBeNull();
  });

  it("rejects an invalid click and a hit beyond the distance limit", () => {
    const { index } = fixture();
    expect(selectNearestChokepoint(index, [1], Number.NaN, -82.5)).toBeNull();
    expect(selectNearestChokepoint(index, [1], 35.6, -82.5, { maxDistanceM: 100 })).toBeNull();
  });
});

describe("stepChokepointSelection", () => {
  const items = [{ intersectionId: 7 }, { intersectionId: 3 }, { intersectionId: 9 }];

  it("walks the list in discovery order and wraps", () => {
    expect(stepChokepointSelection(items, null, "first")).toBe(7);
    expect(stepChokepointSelection(items, null, "next")).toBe(7);
    expect(stepChokepointSelection(items, null, "previous")).toBe(9);
    expect(stepChokepointSelection(items, 7, "next")).toBe(3);
    expect(stepChokepointSelection(items, 9, "next")).toBe(7);
    expect(stepChokepointSelection(items, 7, "previous")).toBe(9);
    expect(stepChokepointSelection(items, 42, "next")).toBe(7);
  });

  it("returns null for an empty list", () => {
    expect(stepChokepointSelection([], null, "next")).toBeNull();
  });
});

describe("summarizeChokepoint", () => {
  it("reports coordinates, or coordinates unavailable while keeping the candidate", () => {
    const { indexes } = fixture();
    const base = { rank: 2, detachedCount: 1, labelText: "detour" };
    const drawable = summarizeChokepoint(indexes, { ...base, intersectionId: 1 });
    expect(drawable.onMap).toBe(true);
    expect(drawable.text).toContain("35.50000, -82.50000");
    const omitted = summarizeChokepoint(indexes, { ...base, intersectionId: 3 });
    expect(omitted.onMap).toBe(false);
    expect(omitted.text).toContain("coordinates unavailable");
    expect(omitted.text).toContain("Detaches 1 intersection.");
  });
});
