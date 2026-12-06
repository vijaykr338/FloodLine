/**
 * Property 8: Clear Conditions reset idempotence.
 *
 * From any valid prior scenario state, Clear Conditions produces the same
 * zero-severity classification content as a fresh session: the same input,
 * node states, road states, KPIs, and gauge ranking, with the Clear
 * Conditions preset active. The scenario revision is monotonic, so it is
 * deliberately not compared. Selecting Clear Conditions again changes
 * nothing: the controller returns the identical state object, `unchanged`,
 * with no new revision and no annotation reset.
 *
 * **Validates: Requirements 5.3**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { computeLiveKpis } from "../../src/analysis/fragmentationKpis";
import { rankGauges } from "../../src/analysis/gaugeRanking";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { GraphSnapshot } from "../../src/data/graphTypes";
import { createScenarioController } from "../../src/scenario/scenarioController";
import type { ScenarioController, ScenarioControllerState } from "../../src/scenario/scenarioController";
import type { ScenarioInput } from "../../src/scenario/scenarioTypes";
import { priorScenarioCaseArbitrary } from "../../src/testFixtures/scenarioGenerators";
import { deepEqualStructural, propertyConfig } from "./propertyTestHelpers";

/** Drives a controller from a fresh session into the prior state described by `prior`. */
function reachPrior(controller: ScenarioController, prior: ScenarioInput): ScenarioControllerState {
  let state = controller.createInitialState();
  if (prior.presetId !== "custom") {
    return controller.selectPreset(state, prior.presetId).state;
  }
  state = controller.setParameters(state, { nodeIntensity: prior.nodeIntensity, roadIntensity: prior.roadIntensity }).state;
  return controller.setSeverity(state, prior.severity).state;
}

/** Everything a scenario state classifies, except the monotonic revision. */
function classificationContent(graph: GraphSnapshot, state: ScenarioControllerState) {
  const { overlay } = state;
  const indexes = buildGraphIndexes(graph);
  return {
    input: overlay.input,
    nodeState: overlay.nodeState,
    roadState: overlay.roadState,
    floodedIntersectionIds: overlay.floodedIntersectionIds,
    submergedRoadOrdinals: overlay.submergedRoadOrdinals,
    activePresetId: state.activePresetId,
    selectedPresetForReset: state.selectedPresetForReset,
    kpis: computeLiveKpis(graph, overlay),
    ranking: rankGauges(indexes, overlay),
  };
}

describe("Property 8: Clear Conditions reset idempotence", () => {
  // Feature: flood-resilience-routing, Property 8: Clear Conditions reset idempotence
  it("Clear Conditions from any prior state equals a fresh session, and repeating it changes nothing", () => {
    fc.assert(
      fc.property(priorScenarioCaseArbitrary(), ({ graph, prior }) => {
        const controller = createScenarioController(graph);
        const fresh = controller.createInitialState();
        const priorState = reachPrior(controller, prior);

        const cleared = controller.clearConditions(priorState);
        expect(cleared.status === "applied" || cleared.status === "unchanged").toBe(true);
        expect(cleared.error).toBeNull();

        // Same classification content as a fresh session; revision is monotonic, not compared.
        expect(deepEqualStructural(classificationContent(graph, cleared.state), classificationContent(graph, fresh))).toBe(true);
        expect(cleared.state.overlay.revision).toBeGreaterThanOrEqual(priorState.overlay.revision);
        expect(cleared.state.overlay.input.severity).toBe(0);
        expect(cleared.state.activePresetId).toBe("clear-conditions");
        for (const state of cleared.state.overlay.nodeState.values()) expect(state).toBe("active");
        for (const status of cleared.state.overlay.roadState.values()) expect(status).toBe("dry");

        // Idempotence: a second Clear Conditions produces no state change at all.
        const again = controller.clearConditions(cleared.state);
        expect(again.status).toBe("unchanged");
        expect(again.state).toBe(cleared.state);
        expect(again.state.overlay.revision).toBe(cleared.state.overlay.revision);
        expect(again.clearedAnnotations).toBe(false);
        expect(again.error).toBeNull();

        // And the fresh session itself is already cleared.
        expect(controller.clearConditions(fresh).status).toBe("unchanged");
      }),
      propertyConfig(8),
    );
  });
});
