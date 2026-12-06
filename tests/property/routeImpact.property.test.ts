/**
 * Property 7: Route-aware classification obeys precedence.
 *
 * For any candidate outcome, `hard_cut` outranks `detour`, `detour` outranks
 * `network_bridge`, a detour requires a current and replacement flood-safe
 * route with a distance delta of at least 500 m, and an unavailable current
 * flood-safe route never receives a route-aware `hard_cut` or `detour` label.
 *
 * The production module (`computeRouteAwareImpacts`) skips the search for any
 * probe member that is off the current route. This test therefore does not
 * trust the module's own routing: an independent oracle re-routes, for every
 * probed intersection, with that intersection literally closed (a brute-force
 * Bellman-Ford over non-submerged roads whose endpoints are not disabled or
 * blocked), derives the expected label with a separately written precedence
 * function, and compares labels, distances, deltas, detached measurements,
 * reasons, ordering, and the `complete` flag.
 *
 * Inputs come from three families so every outcome occurs: the stress fixture
 * (random multigraph, flooded/disabled overlap, ordinary/same/disabled/
 * flooded/unknown endpoints), a derived equal-cost-route fixture with a decoy
 * detour at a controlled delta (including 499/500/501 m) and an optional
 * pendant node (network bridge), and a random sparse road network with
 * lengths on the 500 m scale. Generator coverage of every label is asserted.
 *
 * **Validates: Requirements 14.6, 14.7, 14.8, 14.9, 14.10, 14.11, 14.12**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { discoverChokepoints } from "../../src/analysis/chokepointDiscovery";
import {
  classifyProbe,
  computeRouteAwareImpacts,
  DETOUR_THRESHOLD_M,
  routeIntermediateIds,
} from "../../src/analysis/routeImpact";
import type { RouteAwareImpact, RouteAwareImpactLabel } from "../../src/analysis/routeImpact";
import { createRoutingEngine } from "../../src/analysis/routingEngine";
import { isNoRouteResult } from "../../src/analysis/analysisTypes";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { GraphSnapshot, IntersectionId } from "../../src/data/graphTypes";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import type { ScenarioOverlay, StressOverlay } from "../../src/scenario/scenarioTypes";
import { createInitialStressOverlay, createStressController } from "../../src/scenario/stressController";
import {
  absentIntersectionId,
  buildGraphSnapshot,
  equalCostRouteArbitrary,
  makeIntersection,
  makeRoad,
} from "../../src/testFixtures/graphGenerators";
import { stressFixtureCaseArbitrary } from "../../src/testFixtures/scenarioGenerators";
import {
  compositeActiveRoads,
  floodlinePropertyConfig,
  isCompositeNodeActive,
  referenceArticulationAnalysis,
  referenceShortestPath,
  verifyPathCost,
} from "./propertyTestHelpers";
import type { RoadFilter } from "./propertyTestHelpers";

// Feature: floodline-stress-testing, Property 7: Route-aware classification obeys precedence

// ---------------------------------------------------------------------------
// Case model
// ---------------------------------------------------------------------------

type Family = "stress-fixture" | "equal-cost-derived" | "sparse-network";

interface ImpactCase {
  readonly family: Family;
  readonly graph: GraphSnapshot;
  readonly overlay: ScenarioOverlay;
  readonly disabledIds: readonly IntersectionId[];
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
}

const CLEAR_CONDITIONS = { presetId: "clear-conditions", severity: 0, nodeIntensity: 1, roadIntensity: 1 } as const;

const sortedUnique = (ids: Iterable<number>): number[] => [...new Set(ids)].sort((a, b) => a - b);

function stressWith(ids: readonly IntersectionId[], known: Iterable<IntersectionId>): StressOverlay {
  const controller = createStressController({
    intersectionById: new Map([...known].map((id) => [id, makeIntersection(id)])),
  });
  let overlay = createInitialStressOverlay();
  for (const id of ids) overlay = controller.disable(overlay, id).overlay;
  return overlay;
}

const stressFixtureFamily: fc.Arbitrary<ImpactCase> = stressFixtureCaseArbitrary({ invalidCoordinates: false }).map(
  (c): ImpactCase => ({
    family: "stress-fixture",
    graph: c.graph,
    overlay: c.overlay,
    disabledIds: c.disabledIds,
    originId: c.originId,
    destinationId: c.destinationId,
  }),
);

/**
 * Keeps the first `keep` branches of an equal-cost fixture (with their parallel
 * duplicates), scales every length by `scale`, sets the decoy road to
 * `scale * distance + extra` (added when the fixture has none, so the
 * replacement delta of a closed branch intermediate is exactly `extra` when no
 * other branch remains), and optionally
 * hangs a pendant node off one intersection (an articulation point).
 */
const equalCostDerivedFamily: fc.Arbitrary<ImpactCase> = fc
  .record({
    fixture: equalCostRouteArbitrary(),
    keep: fc.constantFrom(1, 1, 1, 2, 3, 4),
    scale: fc.constantFrom(1, 100, 300),
    extra: fc.constantFrom(0, 1, 250, 499, 500, 501, 1000),
    pendant: fc.constantFrom(true, true, false),
    pendantRaw: fc.nat(1000),
    disableRaw: fc.option(fc.nat(1000), { nil: undefined }),
  })
  .map(({ fixture, keep, scale, extra, pendant, pendantRaw, disableRaw }): ImpactCase => {
    const kept = fixture.branches.slice(0, Math.min(keep, fixture.branches.length));
    const byOrdinal = new Map(fixture.snapshot.roads.map((road) => [road.ordinal, road]));
    const keptEndpoints = new Set(
      kept.flat().map((ordinal) => `${byOrdinal.get(ordinal)!.fromId}>${byOrdinal.get(ordinal)!.toId}`),
    );
    const roads = [] as { fromId: number; toId: number; length: number }[];
    for (const road of fixture.snapshot.roads) {
      if (road.ordinal === fixture.decoyOrdinal) {
        roads.push({ fromId: road.fromId, toId: road.toId, length: fixture.distanceM * scale + extra });
      } else if (keptEndpoints.has(`${road.fromId}>${road.toId}`)) {
        roads.push({ fromId: road.fromId, toId: road.toId, length: road.length_m * scale });
      }
    }
    if (fixture.decoyOrdinal === null) {
      roads.push({ fromId: fixture.originId, toId: fixture.destinationId, length: fixture.distanceM * scale + extra });
    }
    const intersections = [...fixture.snapshot.intersections];
    const ids = intersections.map((node) => node.id);
    if (pendant) {
      const host = ids[pendantRaw % ids.length] as IntersectionId;
      const leaf = absentIntersectionId(ids);
      intersections.push(makeIntersection(leaf));
      roads.push({ fromId: host, toId: leaf, length: 5 }, { fromId: leaf, toId: host, length: 5 });
    }
    const graph = buildGraphSnapshot({
      intersections,
      gauges: [],
      roads: roads.map((r, ordinal) => makeRoad(ordinal, r.fromId, r.toId, r.length)),
      floods: [],
    });
    // Optionally close one non-endpoint intersection that is already present in the fixture.
    const closable = ids.filter((id) => id !== fixture.originId && id !== fixture.destinationId);
    const disabledIds =
      disableRaw === undefined || closable.length === 0 ? [] : [closable[disableRaw % closable.length] as IntersectionId];
    return {
      family: "equal-cost-derived",
      graph,
      overlay: classifyScenario(graph, CLEAR_CONDITIONS, 1),
      disabledIds,
      originId: fixture.originId,
      destinationId: fixture.destinationId,
    };
  });

/** 3..8 intersections, sparse directed roads (often both ways) with lengths on the 500 m scale. */
const sparseNetworkFamily: fc.Arbitrary<ImpactCase> = fc
  .integer({ min: 3, max: 8 })
  .chain((n) =>
    fc.record({
      n: fc.constant(n),
      edges: fc.array(
        fc.record({
          a: fc.integer({ min: 0, max: n - 1 }),
          b: fc.integer({ min: 0, max: n - 1 }),
          length: fc.oneof(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 100, max: 700 })),
          oneWay: fc.boolean(),
        }),
        { minLength: n - 1, maxLength: 2 * n },
      ),
      o: fc.integer({ min: 0, max: n - 1 }),
      d: fc.integer({ min: 0, max: n - 1 }),
      disable: fc.option(fc.integer({ min: 0, max: n - 1 }), { nil: undefined }),
    }),
  )
  .map(({ n, edges, o, d, disable }): ImpactCase => {
    const id = (index: number): IntersectionId => 1000 + index;
    const roads: { fromId: number; toId: number; length: number }[] = [];
    for (const edge of edges) {
      roads.push({ fromId: id(edge.a), toId: id(edge.b), length: edge.length });
      if (!edge.oneWay) roads.push({ fromId: id(edge.b), toId: id(edge.a), length: edge.length });
    }
    const graph = buildGraphSnapshot({
      intersections: Array.from({ length: n }, (_, index) => makeIntersection(id(index))),
      gauges: [],
      roads: roads.map((r, ordinal) => makeRoad(ordinal, r.fromId, r.toId, r.length)),
      floods: [],
    });
    return {
      family: "sparse-network",
      graph,
      overlay: classifyScenario(graph, CLEAR_CONDITIONS, 1),
      disabledIds: disable === undefined || disable === o || disable === d ? [] : [id(disable)],
      originId: id(o),
      destinationId: id(d),
    };
  });

const impactCaseArbitrary: fc.Arbitrary<ImpactCase> = fc.oneof(
  { weight: 3, arbitrary: stressFixtureFamily },
  { weight: 3, arbitrary: equalCostDerivedFamily },
  { weight: 4, arbitrary: sparseNetworkFamily },
);

// ---------------------------------------------------------------------------
// Independent oracle
// ---------------------------------------------------------------------------

/**
 * Flood-safe distance with `blockedId` literally closed: roads that are not
 * submerged and touch neither a disabled nor the blocked intersection. A
 * disabled or blocked endpoint, or an unknown one, has no route.
 */
function oracleDistance(
  c: ImpactCase,
  disabled: ReadonlySet<IntersectionId>,
  blockedId: IntersectionId | null,
): number | null {
  const known = new Set(c.graph.intersections.map((node) => node.id));
  if (!known.has(c.originId) || !known.has(c.destinationId)) return null;
  const closed = (id: IntersectionId): boolean => disabled.has(id) || id === blockedId;
  if (closed(c.originId) || closed(c.destinationId)) return null;
  const filter: RoadFilter = (road) =>
    c.overlay.roadState.get(road.ordinal) !== "submerged" && !closed(road.fromId) && !closed(road.toId);
  return referenceShortestPath(c.graph, filter, c.originId, c.destinationId);
}

type ExpectedLabel = Exclude<RouteAwareImpactLabel, "unavailable">;

/** Separately written precedence: hard_cut > detour (>= 500 m) > network_bridge > none. */
function oracleLabel(current: number, replacement: number | null, detached: number): ExpectedLabel {
  if (replacement === null) return "hard_cut";
  if (replacement - current >= 500) return "detour";
  if (detached > 0) return "network_bridge";
  return "no-significant-route-impact";
}

// ---------------------------------------------------------------------------
// Property
// ---------------------------------------------------------------------------

describe("Property 7: Route-aware classification obeys precedence", () => {
  it("matches an independent re-routing oracle and obeys hard_cut > detour > network_bridge > none", () => {
    const labelCounts = new Map<string, number>();
    const bump = (key: string): void => {
      labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
    };

    fc.assert(
      fc.property(impactCaseArbitrary, (c) => {
        const stress = stressWith(c.disabledIds, c.graph.intersections.map((node) => node.id));
        const disabled = stress.disabledIntersectionSet;
        const routing = createRoutingEngine(buildGraphIndexes(c.graph));
        const chokepoints = discoverChokepoints(
          c.graph,
          { scenario: c.overlay, stress },
          { originId: c.originId, destinationId: c.destinationId },
        );
        const computed = computeRouteAwareImpacts({
          routing,
          scenario: c.overlay,
          stress,
          originId: c.originId,
          destinationId: c.destinationId,
          chokepoints,
        });
        const { impacts } = computed;
        bump(`family:${c.family}`);

        // Candidate set and measurements come from the brute-force articulation reference.
        const reference = referenceArticulationAnalysis(c.graph, {
          isNodeActive: (id) => isCompositeNodeActive(c.overlay, disabled, id),
          roadFilter: compositeActiveRoads(c.overlay, disabled),
        });
        const candidateById = new Map(reference.candidates.map((x) => [x.intersectionId, x]));

        const current = oracleDistance(c, disabled, null);

        // --- Current route unavailable: no hard_cut / detour may appear (14.10) -------------
        if (current === null) {
          bump("current-route:unavailable");
          expect(computed.complete).toBe(false);
          expect(computed.searchCount).toBe(0);
          expect(computed.probedIds).toEqual([]);
          expect(impacts.map((i) => i.candidateId)).toEqual(reference.candidates.map((x) => x.intersectionId));
          for (const impact of impacts) {
            bump("label:unavailable");
            expect(impact.label).toBe("unavailable");
            expect(impact.label).not.toBe("hard_cut");
            expect(impact.label).not.toBe("detour");
            expect(impact.reason).toBe("no-current-flood-safe-route");
            expect(impact.currentDistanceM).toBeNull();
            expect(impact.replacementDistanceM).toBeNull();
            expect(impact.distanceDeltaM).toBeNull();
            const ref = candidateById.get(impact.candidateId)!;
            expect(impact.detachedCount).toBe(ref.detachedCount);
            expect(impact.detachedPercentage).toBe(ref.detachedPercentage);
          }
          if (impacts.length > 0) bump("unavailable-with-candidates");
          return;
        }

        // --- Current route available ----------------------------------------------------------
        bump("current-route:available");
        expect(computed.complete).toBe(true);

        // The route the module uses as "current" must be a real shortest flood-safe path.
        const currentOutcome = routing.computeRoute(
          { originId: c.originId, destinationId: c.destinationId, scenario: c.overlay, stress },
          "flood-safe",
        );
        expect(isNoRouteResult(currentOutcome)).toBe(false);
        if (isNoRouteResult(currentOutcome)) return;
        expect(currentOutcome.totalDistanceM).toBe(current);
        const pathCheck = verifyPathCost(c.graph, currentOutcome, { expectedCost: current });
        expect(pathCheck.problems).toEqual([]);
        for (const id of currentOutcome.intersectionIds) expect(disabled.has(id)).toBe(false);

        // Probe set: emitted candidates plus route intermediates (never bare endpoints), ascending.
        const intermediates = routeIntermediateIds(currentOutcome);
        const expectedProbeIds = sortedUnique([...reference.candidates.map((x) => x.intersectionId), ...intermediates]);
        expect(computed.probedIds).toEqual(expectedProbeIds);
        for (const endpoint of [c.originId, c.destinationId]) {
          if (!candidateById.has(endpoint) && !intermediates.includes(endpoint)) {
            expect(computed.probedIds).not.toContain(endpoint);
          }
        }

        // Candidate order first (discovery ranking), then route-only extras ascending.
        const expectedOrder = [
          ...reference.candidates.map((x) => x.intersectionId),
          ...expectedProbeIds.filter((id) => !candidateById.has(id)),
        ];
        expect(impacts.map((i) => i.candidateId)).toEqual(expectedOrder);

        const impactById = new Map<IntersectionId, RouteAwareImpact>(impacts.map((i) => [i.candidateId, i]));
        for (const probeId of expectedProbeIds) {
          const impact = impactById.get(probeId)!;
          const ref = candidateById.get(probeId);
          const detached = ref?.detachedCount ?? 0;
          const replacement = oracleDistance(c, disabled, probeId); // literal re-route with the member closed
          const expected = oracleLabel(current, replacement, detached);

          expect(impact.label).toBe(expected);
          expect(impact.currentDistanceM).toBe(current);
          expect(impact.replacementDistanceM).toBe(replacement);
          expect(impact.distanceDeltaM).toBe(replacement === null ? null : replacement - current);
          expect(impact.detachedCount).toBe(detached);
          expect(impact.detachedPercentage).toBe(ref?.detachedPercentage ?? 0);
          expect(impact.reason).toBe(expected === "hard_cut" ? "candidate-closure" : null);
          expect(impact.key).toEqual(computed.key);

          // Structural precedence on the reported values themselves.
          switch (impact.label) {
            case "hard_cut":
              expect(impact.replacementDistanceM).toBeNull();
              expect(impact.distanceDeltaM).toBeNull();
              break;
            case "detour":
              expect(impact.replacementDistanceM).not.toBeNull();
              expect(impact.distanceDeltaM as number).toBeGreaterThanOrEqual(DETOUR_THRESHOLD_M);
              break;
            case "network_bridge":
              expect(impact.replacementDistanceM).not.toBeNull();
              expect(impact.distanceDeltaM as number).toBeLessThan(DETOUR_THRESHOLD_M);
              expect(impact.detachedCount).toBeGreaterThan(0);
              break;
            case "no-significant-route-impact":
              expect(impact.replacementDistanceM).not.toBeNull();
              expect(impact.distanceDeltaM as number).toBeLessThan(DETOUR_THRESHOLD_M);
              expect(impact.detachedCount).toBe(0);
              break;
            default:
              expect.fail(`unexpected label ${impact.label} with an available current route`);
          }

          bump(`label:${impact.label}`);
          if (probeId === c.originId || probeId === c.destinationId) {
            // A blocked endpoint always removes the route, whatever the detached count.
            expect(impact.label).toBe("hard_cut");
            bump("endpoint-candidate");
          }
          if (replacement === null && detached > 0) bump("hard_cut-outranks-bridge");
          if (replacement !== null && replacement - current >= 500 && detached > 0) bump("detour-outranks-bridge");
          if (replacement !== null && replacement - current === 500) bump("delta-exactly-500");
          if (replacement !== null && replacement - current > 0 && replacement - current < 500) bump("delta-below-500");
          if (!currentOutcome.intersectionIds.includes(probeId)) bump("off-route-member");
        }
      }),
      floodlinePropertyConfig(7, { numRuns: 500 }),
    );

    // Generator coverage: every outcome class, and every input family, was exercised.
    const seen = (key: string): number => labelCounts.get(key) ?? 0;
    for (const key of [
      "label:hard_cut",
      "label:detour",
      "label:network_bridge",
      "label:no-significant-route-impact",
      "label:unavailable",
      "endpoint-candidate",
      "unavailable-with-candidates",
      "current-route:available",
      "current-route:unavailable",
      "hard_cut-outranks-bridge",
      "detour-outranks-bridge",
      "delta-exactly-500",
      "delta-below-500",
      "off-route-member",
      "family:stress-fixture",
      "family:equal-cost-derived",
      "family:sparse-network",
    ]) {
      expect(seen(key), `generator never produced ${key}: ${JSON.stringify([...labelCounts])}`).toBeGreaterThan(0);
    }
  });

  it("classifyProbe applies hard_cut > detour (delta >= 500) > network_bridge > none to any measurement", () => {
    fc.assert(
      fc.property(
        fc.record({
          current: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 5000 }), fc.double({ min: 0, max: 1e6, noNaN: true })),
          delta: fc.oneof(
            fc.constantFrom(0, 1, 499, 499.999, 500, 500.001, 501, 10_000),
            fc.integer({ min: 0, max: 2000 }),
          ),
          hardCut: fc.boolean(),
          detached: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 1000 })),
        }),
        ({ current, delta, hardCut, detached }) => {
          const replacement = hardCut ? null : current + delta;
          const result = classifyProbe(current, replacement, detached);
          if (replacement === null) {
            // Outranks everything, whatever the detached count.
            expect(result).toEqual({ label: "hard_cut", distanceDeltaM: null });
            return;
          }
          const measured = replacement - current;
          expect(result.distanceDeltaM).toBe(measured);
          if (measured >= 500) {
            expect(result.label).toBe("detour"); // outranks network_bridge for any detached count
          } else if (detached > 0) {
            expect(result.label).toBe("network_bridge");
          } else {
            expect(result.label).toBe("no-significant-route-impact");
          }
        },
      ),
      floodlinePropertyConfig("7-classify-probe"),
    );
  });
});
