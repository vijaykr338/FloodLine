/**
 * Property 5: Topology-preserving stress changes preserve analysis values
 * (floodline-stress-testing, task 3.5).
 *
 * Definition of a topology-preserving stress change. Two stress overlays A and
 * B (B built from A by further disables, so B has the larger Stress_Revision)
 * are topology-preserving when every added intersection `x` in `B \ A` is
 * - flooded by the scenario, so it is already outside every composite-active
 *   count, component, and the flood-safe network, and
 * - incident to no ROAD at all, so disabling it removes no ROAD from either
 *   route variant (baseline routing ignores flood state, so a flooded
 *   intersection with an incident ROAD is NOT topology-preserving), and
 * - neither route endpoint, so a disabled endpoint does not turn a route into
 *   `no-route`.
 * Disabling an active intersection never preserves topology: it changes the
 * active count and components even when the node is isolated.
 *
 * For such A and B the routes (both variants), KPIs, gauge ranking, and
 * isolation diagnosis are equal. Only the revision stamps differ: results
 * accepted for A carry A's `Stress_Revision` and results for B carry B's. KPI
 * values equal except the two disabled-intersection counts, which are exactly
 * the stress bookkeeping the change alters (`disabled` and `disabledFlooded`
 * both grow by `|B \ A|`, because every added node is flooded).
 *
 * **Validates: Requirements 7.7, 13.1**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { isNoRouteResult } from "../../src/analysis/analysisTypes";
import { computeActiveComponents } from "../../src/analysis/connectedComponents";
import { computeLiveKpisWithRevisions } from "../../src/analysis/fragmentationKpis";
import type { LiveKpis } from "../../src/analysis/fragmentationKpis";
import { rankGauges, rankGaugesWithRevisions } from "../../src/analysis/gaugeRanking";
import { diagnoseIsolation } from "../../src/analysis/isolationDiagnosis";
import { createRoutingEngine } from "../../src/analysis/routingEngine";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { GraphSnapshot, IntersectionId } from "../../src/data/graphTypes";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import type { ScenarioInput, ScenarioOverlay, StressOverlay } from "../../src/scenario/scenarioTypes";
import { createInitialStressOverlay, createStressController } from "../../src/scenario/stressController";
import { buildGraphSnapshot, makeIntersection } from "../../src/testFixtures/graphGenerators";
import { stressFixtureCaseArbitrary } from "../../src/testFixtures/scenarioGenerators";
import { deepEqualStructural, floodlinePropertyComment, floodlinePropertyConfig } from "./propertyTestHelpers";

const FIXTURE_SCENARIO_REVISION = 7;

interface TopologyPair {
  readonly graph: GraphSnapshot;
  readonly overlay: ScenarioOverlay;
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
  /** Shared by A and B. */
  readonly baseIds: readonly IntersectionId[];
  /** Disabled only in B: flooded, no incident ROAD, not an endpoint. Non-empty. */
  readonly addedIds: readonly IntersectionId[];
  readonly a: StressOverlay;
  readonly b: StressOverlay;
}

/** Applies each disable through the production controller, so revisions are the real ones. */
function disableAll(
  controller: ReturnType<typeof createStressController>,
  from: StressOverlay,
  ids: readonly IntersectionId[],
): StressOverlay {
  let overlay = from;
  for (const id of ids) {
    const transition = controller.disable(overlay, id);
    expect(transition.status).toBe("applied");
    overlay = transition.overlay;
  }
  return overlay;
}

/**
 * A multigraph fixture augmented with 1..3 isolated, flood-flagged intersections
 * and re-classified so those intersections (and possibly other ROAD-less ones)
 * are flooded. A and B share a random base closure set; B also disables a
 * non-empty subset of the flooded, ROAD-less, non-endpoint intersections.
 */
const topologyPairArbitrary: fc.Arbitrary<TopologyPair> = fc
  .record({
    fixture: stressFixtureCaseArbitrary({ invalidCoordinates: false }),
    extraCount: fc.integer({ min: 1, max: 3 }),
    baseShuffle: fc.nat(1_000),
    sharedPoolPick: fc.array(fc.boolean(), { minLength: 0, maxLength: 12 }),
    addedPick: fc.array(fc.boolean(), { minLength: 0, maxLength: 12 }),
  })
  .map(({ fixture, extraCount, baseShuffle, sharedPoolPick, addedPick }): TopologyPair => {
    const existingIds = fixture.graph.intersections.map((node) => node.id);
    // Endpoints may be an absent id (max + 1); start the extras above every endpoint too.
    const firstNewId = Math.max(...existingIds, fixture.originId, fixture.destinationId) + 1;
    const extras = Array.from({ length: extraCount }, (_, index) =>
      makeIntersection(firstNewId + index, { is_flooded: true, hwm_count: 0 }),
    );
    const graph = buildGraphSnapshot({
      intersections: [...fixture.graph.intersections, ...extras],
      gauges: fixture.graph.gauges,
      roads: fixture.graph.roads,
      floods: fixture.graph.floods,
    });

    // Severity >= 1 and node intensity >= 1 make every flood-flagged node flood.
    const scenario: ScenarioInput = {
      ...fixture.scenario,
      severity: Math.max(1, fixture.scenario.severity),
      nodeIntensity: Math.max(1, fixture.scenario.nodeIntensity),
    };
    const overlay = classifyScenario(graph, scenario, FIXTURE_SCENARIO_REVISION);
    const indexes = buildGraphIndexes(graph);
    const endpoints = new Set([fixture.originId, fixture.destinationId]);

    const pool = graph.intersections
      .map((node) => node.id)
      .filter(
        (id) =>
          overlay.nodeState.get(id) === "flooded" &&
          (indexes.incidentRoadsByIntersection.get(id)?.length ?? 0) === 0 &&
          !endpoints.has(id),
      )
      .sort((x, y) => x - y);
    const guaranteed = extras
      .map((node) => node.id)
      .filter((id) => pool.includes(id))
      .at(0) as IntersectionId; // extras are flood-flagged, ROAD-less, and new (never an endpoint)

    // Base closures: the fixture's disabled set minus the pool, plus a random part of the pool.
    const baseDisabled = new Set<IntersectionId>(fixture.disabledIds.filter((id) => !pool.includes(id)));
    const sharedCandidates = pool.filter((id) => id !== guaranteed);
    sharedCandidates.forEach((id, index) => {
      if (sharedPoolPick[index % Math.max(1, sharedPoolPick.length)] === true) baseDisabled.add(id);
    });
    // Keep fixture endpoint closures (a disabled endpoint stays disabled in both A and B).
    const baseIds = [...baseDisabled].sort((x, y) => x - y);

    const addedIds = [guaranteed];
    sharedCandidates
      .filter((id) => !baseDisabled.has(id))
      .forEach((id, index) => {
        if (addedPick[index % Math.max(1, addedPick.length)] === true) addedIds.push(id);
      });
    addedIds.sort((x, y) => x - y);

    // Different application orders for the base set, so revisions come from real mutation histories.
    const rotated =
      baseIds.length === 0 ? baseIds : [...baseIds.slice(baseShuffle % baseIds.length), ...baseIds.slice(0, baseShuffle % baseIds.length)];
    const controller = createStressController(indexes);
    const a = disableAll(controller, createInitialStressOverlay(), rotated);
    const b = disableAll(controller, a, addedIds);
    return {
      graph,
      overlay,
      originId: fixture.originId,
      destinationId: fixture.destinationId,
      baseIds,
      addedIds,
      a,
      b,
    };
  });

/** A result with the Stress_Revision stamp removed, for value comparison. */
function withoutStressStamp<T extends object>(value: T): Omit<T, "stressRevision"> {
  const { stressRevision: _stamp, ...rest } = value as T & { stressRevision?: number };
  return rest;
}

function withoutDisabledCounts(kpis: LiveKpis): Omit<LiveKpis, "disabledIntersections" | "disabledFloodedIntersections"> {
  const { disabledIntersections: _d, disabledFloodedIntersections: _f, ...rest } = kpis;
  return rest;
}

describe("Property 5: Topology-preserving stress changes preserve analysis values", () => {
  // Feature: floodline-stress-testing, Property 5: Topology-preserving stress changes preserve analysis values
  it("routes, KPIs, ranking, and diagnosis are equal across the change while stamps follow each Stress_Revision", () => {
    expect(floodlinePropertyComment(5)).toContain("Property 5");
    let routesCompared = 0;
    let noRoutesCompared = 0;
    let diagnosesCompared = 0;

    fc.assert(
      fc.property(topologyPairArbitrary, (pair) => {
        const { graph, overlay, originId, destinationId, a, b, addedIds } = pair;
        const indexes = buildGraphIndexes(graph);

        // The change is a real one: more closures, a strictly newer Stress_Revision, same composite topology.
        expect(addedIds.length).toBeGreaterThan(0);
        expect(b.revision).toBe(a.revision + addedIds.length);
        expect(b.revision).toBeGreaterThan(a.revision);
        for (const id of addedIds) {
          expect(a.disabledIntersectionSet.has(id)).toBe(false);
          expect(b.disabledIntersectionSet.has(id)).toBe(true);
          expect(overlay.nodeState.get(id)).toBe("flooded");
          expect(indexes.incidentRoadsByIntersection.get(id)?.length ?? 0).toBe(0);
        }

        // --- Routes (both variants), one shared engine so the cache cannot hand back stale stamps ---
        const engine = createRoutingEngine(indexes);
        const routesA = engine.computeRoutes({ originId, destinationId, scenario: overlay, stress: a });
        const routesB = engine.computeRoutes({ originId, destinationId, scenario: overlay, stress: b });
        const freshB = createRoutingEngine(indexes).computeRoutes({ originId, destinationId, scenario: overlay, stress: b });
        for (const key of ["baseline", "floodSafe"] as const) {
          const outcomeA = routesA[key];
          const outcomeB = routesB[key];
          expect(outcomeA.stressRevision).toBe(a.revision);
          expect(outcomeB.stressRevision).toBe(b.revision);
          expect(outcomeA.scenarioRevision).toBe(overlay.revision);
          expect(outcomeB.scenarioRevision).toBe(overlay.revision);
          expect(deepEqualStructural(withoutStressStamp(outcomeA), withoutStressStamp(outcomeB))).toBe(true);
          expect(deepEqualStructural(outcomeB, freshB[key])).toBe(true);
          if (isNoRouteResult(outcomeA)) noRoutesCompared += 1;
          else routesCompared += 1;
        }

        // --- Components and KPIs ---
        const componentsA = computeActiveComponents(graph, overlay, a);
        const componentsB = computeActiveComponents(graph, overlay, b);
        expect(deepEqualStructural(componentsA, componentsB)).toBe(true);

        const kpisA = computeLiveKpisWithRevisions(graph, overlay, componentsA, a);
        const kpisB = computeLiveKpisWithRevisions(graph, overlay, componentsB, b);
        expect(kpisA.scenarioRevision).toBe(overlay.revision);
        expect(kpisB.scenarioRevision).toBe(overlay.revision);
        expect(kpisA.stressRevision).toBe(a.revision);
        expect(kpisB.stressRevision).toBe(b.revision);
        expect(kpisA.kpis.status).toBe("available");
        expect(kpisB.kpis.status).toBe("available");
        if (kpisA.kpis.status !== "available" || kpisB.kpis.status !== "available") return;
        expect(withoutDisabledCounts(kpisB.kpis.value)).toEqual(withoutDisabledCounts(kpisA.kpis.value));
        // The only KPI difference is the stress bookkeeping: each added node is flooded and disabled.
        expect(kpisB.kpis.value.disabledIntersections - kpisA.kpis.value.disabledIntersections).toBe(addedIds.length);
        expect(kpisB.kpis.value.disabledFloodedIntersections - kpisA.kpis.value.disabledFloodedIntersections).toBe(
          addedIds.length,
        );

        // --- Ranking ---
        const rankingA = rankGaugesWithRevisions(indexes, overlay, a);
        const rankingB = rankGaugesWithRevisions(indexes, overlay, b);
        expect(rankingA.stressRevision).toBe(a.revision);
        expect(rankingB.stressRevision).toBe(b.revision);
        expect(rankingA.scenarioRevision).toBe(overlay.revision);
        expect(rankingB.scenarioRevision).toBe(overlay.revision);
        expect(rankingB.rows).toEqual(rankingA.rows);
        expect(rankingA.rows).toEqual(rankGauges(indexes, overlay));

        // --- Isolation diagnosis ---
        const diagnosisA = diagnoseIsolation(graph, indexes, overlay, originId, destinationId, componentsA, a);
        const diagnosisB = diagnoseIsolation(graph, indexes, overlay, originId, destinationId, componentsB, b);
        expect(diagnosisA.stressRevision).toBe(a.revision);
        expect(diagnosisB.stressRevision).toBe(b.revision);
        expect(diagnosisA.scenarioRevision).toBe(overlay.revision);
        expect(diagnosisB.scenarioRevision).toBe(overlay.revision);
        expect(deepEqualStructural(withoutStressStamp(diagnosisA), withoutStressStamp(diagnosisB))).toBe(true);
        // The composite-form call (CompositeActivity) gives the same diagnosis for B.
        expect(
          deepEqualStructural(
            diagnoseIsolation(graph, indexes, { scenario: overlay, stress: b }, originId, destinationId),
            diagnosisB,
          ),
        ).toBe(true);
        diagnosesCompared += 1;
      }),
      floodlinePropertyConfig(5),
    );

    // The generator must reach real routes, no-route outcomes, and diagnoses.
    expect(routesCompared).toBeGreaterThan(0);
    expect(noRoutesCompared).toBeGreaterThan(0);
    expect(diagnosesCompared).toBeGreaterThan(0);
  });

  // Feature: floodline-stress-testing, Property 5: Topology-preserving stress changes preserve analysis values
  it("a concrete topology-preserving change keeps values and moves the stamp to the current revision", () => {
    const graph = buildGraphSnapshot({
      intersections: [
        makeIntersection(1),
        makeIntersection(2),
        makeIntersection(3),
        makeIntersection(9, { is_flooded: true }),
      ],
      gauges: [],
      roads: [],
      floods: [],
    });
    const overlay = classifyScenario(
      graph,
      { severity: 100, presetId: "custom", nodeIntensity: 1, roadIntensity: 1 },
      FIXTURE_SCENARIO_REVISION,
    );
    expect(overlay.nodeState.get(9)).toBe("flooded");
    const indexes = buildGraphIndexes(graph);
    const controller = createStressController(indexes);
    const a = controller.disable(createInitialStressOverlay(), 2).overlay;
    const b = controller.disable(a, 9).overlay;
    expect([a.revision, b.revision]).toEqual([1, 2]);

    const kpisA = computeLiveKpisWithRevisions(graph, overlay, undefined, a);
    const kpisB = computeLiveKpisWithRevisions(graph, overlay, undefined, b);
    expect([kpisA.stressRevision, kpisB.stressRevision]).toEqual([1, 2]);
    if (kpisA.kpis.status !== "available" || kpisB.kpis.status !== "available") throw new Error("KPIs unavailable");
    expect(withoutDisabledCounts(kpisB.kpis.value)).toEqual(withoutDisabledCounts(kpisA.kpis.value));
    expect(kpisA.kpis.value.activeIntersections).toBe(2);
    expect(kpisB.kpis.value.disabledIntersections).toBe(2);
    expect(kpisB.kpis.value.disabledFloodedIntersections).toBe(1);

    // Disabling an active intersection is NOT topology-preserving: the values change.
    const c = controller.disable(a, 3).overlay;
    const kpisC = computeLiveKpisWithRevisions(graph, overlay, undefined, c);
    if (kpisC.kpis.status !== "available") throw new Error("KPIs unavailable");
    expect(kpisC.kpis.value.activeIntersections).toBe(1);
  });
});
