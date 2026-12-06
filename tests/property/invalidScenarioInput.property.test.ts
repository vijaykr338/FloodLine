/**
 * Property 9: Invalid-input preservation.
 *
 * For every valid scenario state and every generated finite or non-finite
 * severity outside [0, 100] (negative, above 100, NaN, +/-Infinity), the
 * controller rejects the input with `INVALID_SCENARIO_INPUT` and the accepted
 * range 0 through 100, returns the identical state object, and every
 * scenario-derived result (classifications, KPIs, gauge ranking, routes)
 * remains equal to its pre-input value. The low-level classifier refuses the
 * same inputs.
 *
 * **Validates: Requirements 4.4**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createScenarioController, INVALID_SCENARIO_INPUT } from "../../src/scenario/scenarioController";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import { graphWithEndpointsArbitrary } from "../../src/testFixtures/graphGenerators";
import { invalidInputCaseArbitrary, SEVERITY_MAX, SEVERITY_MIN } from "../../src/testFixtures/scenarioGenerators";
import { deriveResults } from "./analysisPropertySupport";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import { deepEqualStructural, propertyConfig } from "./propertyTestHelpers";

describe("Property 9: Invalid-input preservation", () => {
  // Feature: flood-resilience-routing, Property 9: Invalid-input preservation
  it("an out-of-range or non-finite severity is rejected and leaves every scenario result unchanged", () => {
    fc.assert(
      fc.property(
        graphWithEndpointsArbitrary(),
        invalidInputCaseArbitrary,
        ({ graph, originId, destinationId }, { validInput, invalidSeverity }) => {
          const controller = createScenarioController(graph);
          const indexes = buildGraphIndexes(graph);

          // Reach the last valid state: parameters, then severity.
          let state = controller.createInitialState();
          state = controller.setParameters(state, {
            nodeIntensity: validInput.nodeIntensity,
            roadIntensity: validInput.roadIntensity,
          }).state;
          state = controller.setSeverity(state, validInput.severity).state;

          const before = deriveResults(graph, { indexes, overlay: state.overlay }, originId, destinationId);
          const revisionBefore = state.overlay.revision;
          const inputBefore = { ...state.overlay.input };
          const presetBefore = state.activePresetId;

          const result = controller.setSeverity(state, invalidSeverity);

          expect(result.status).toBe("rejected");
          expect(result.error?.code).toBe(INVALID_SCENARIO_INPUT);
          expect(result.error?.field).toBe("severity");
          expect(result.error?.acceptedRange).toEqual({ min: SEVERITY_MIN, max: SEVERITY_MAX });
          expect(result.clearedAnnotations).toBe(false);

          // The very same state object: last valid scenario preserved.
          expect(result.state).toBe(state);
          expect(result.state.overlay.revision).toBe(revisionBefore);
          expect(result.state.overlay.input).toEqual(inputBefore);
          expect(result.state.activePresetId).toBe(presetBefore);

          // Scenario-derived results recomputed after the rejected input are equal.
          const after = deriveResults(graph, { indexes, overlay: result.state.overlay }, originId, destinationId);
          expect(deepEqualStructural(after.kpis, before.kpis)).toBe(true);
          expect(deepEqualStructural(after.ranking, before.ranking)).toBe(true);
          expect(deepEqualStructural(after.routes, before.routes)).toBe(true);
          expect(deepEqualStructural(result.state.overlay.nodeState, state.overlay.nodeState)).toBe(true);
          expect(deepEqualStructural(result.state.overlay.roadState, state.overlay.roadState)).toBe(true);

          // The low-level classifier also refuses the value instead of producing an overlay.
          expect(() => classifyScenario(graph, { ...validInput, severity: invalidSeverity }, 1)).toThrow(RangeError);
        },
      ),
      propertyConfig(9),
    );
  });
});
