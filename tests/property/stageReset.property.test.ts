/**
 * Property 9: Stage and reset transitions preserve or restore the correct scope.
 *
 * For any reachable FloodLine state (random sequences of stage selects, disables and restores,
 * candidate and gauge selection, intent text and responses through `FLOODLINE_APPLY_INTENT`, and
 * scenario, endpoint, and analysis changes):
 * - selecting a stage preserves scenario, stress, endpoints, and every current-key result;
 * - restore-all preserves scenario and endpoints and clears closures (one revision step only when
 *   the set was non-empty);
 * - reset-demo restores the documented preset, the resolvable demo endpoints (or the explicit
 *   fallback with the endpoint unset), empty closures, Baseline, and clears the selected candidate,
 *   selected gauge detail, `latestResponse`, and intent text, without touching the graph session.
 *
 * **Validates: Requirements 1.3, 2.5, 4.6, 15.1, 15.2, 15.3, 15.4, 15.5, 15.6**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { appReducer, currentAnalysisKey } from "../../src/app/appReducer";
import { GUIDED_STAGES } from "../../src/app/appState";
import type {
  AppAction,
  AppState,
  FloodLineAnalysisResult,
  FloodLineIntentMutation,
  GuidedStage,
  LatestResponse,
} from "../../src/app/appState";
import { sameFreshnessKey } from "../../src/analysis/freshnessKey";
import { DEFAULT_PRESET_ID, DEMO_DESTINATION_ID, DEMO_ORIGIN_ID } from "../../src/scenario/demoDefaults";
import { createScenarioController } from "../../src/scenario/scenarioController";
import type { ValidatedGraphSession } from "../../src/data/validatedGraphSession";
import { createFloodLineFixtureSession, createGraphReadyState } from "../../src/testFixtures/floodlineFixtures";
import { FLOODLINE_HARNESS_IDS, createDeterministicFixture } from "../../src/testFixtures/floodlineHarness";
import type { PresetId } from "../../src/testFixtures/scenarioGenerators";
import {
  presetIdArbitrary,
  stressFixtureCaseArbitrary,
  stressOperationArbitrary,
  validSeverityArbitrary,
} from "../../src/testFixtures/scenarioGenerators";
import { floodlinePropertyConfig } from "./propertyTestHelpers";

// ---------------------------------------------------------------------------
// Worlds: a graph session, the ids actions may name, and an analysis result to inject
// ---------------------------------------------------------------------------

interface World {
  readonly session: ValidatedGraphSession;
  readonly ids: readonly number[];
  /** A result for the fixture graph; re-stamped with the current key when injected. Null: no results. */
  readonly analysis: FloodLineAnalysisResult | null;
  /** Actions that apply the generated disabled set and endpoints before the random sequence. */
  readonly setup: readonly AppAction[];
}

const harnessIds = Object.values(FLOODLINE_HARNESS_IDS).filter((id) => id !== FLOODLINE_HARNESS_IDS.gaugeHwmId);

/** The fixture graph that contains the documented demo endpoints, with a real analysis result. */
const harnessWorldArbitrary: fc.Arbitrary<World> = fc.constant(null).map(() => {
  const fixture = createDeterministicFixture("graph-ready");
  if (fixture.graphSession === null || fixture.analysis === null) throw new Error("graph-ready fixture is incomplete");
  return { session: fixture.graphSession, ids: harnessIds, analysis: fixture.analysis, setup: [] };
});

/** A generated multigraph (demo endpoints absent, so reset-demo takes the fallback path). */
const generatedWorldArbitrary: fc.Arbitrary<World> = stressFixtureCaseArbitrary({ invalidCoordinates: false }).map(
  (fixture) => {
    const session = createFloodLineFixtureSession({ snapshot: fixture.graph });
    const setup: AppAction[] = [
      ...fixture.disabledIds.map((id): AppAction => ({ type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: id })),
      { type: "SELECT_ORIGIN", intersectionId: fixture.originId },
      { type: "SELECT_DESTINATION", intersectionId: fixture.destinationId },
    ];
    return { session, ids: fixture.graph.intersections.map((node) => node.id), analysis: null, setup };
  },
);

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

type Step =
  | { readonly kind: "stage"; readonly stage: GuidedStage }
  | { readonly kind: "stress"; readonly operation: "disable" | "restore"; readonly id: unknown }
  | { readonly kind: "restore-all" }
  | { readonly kind: "candidate"; readonly pick: number | null }
  | { readonly kind: "gauge"; readonly pick: "known" | "unknown" | null }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "intent"; readonly mutation: FloodLineIntentMutation | null; readonly responseId: string }
  | { readonly kind: "preset"; readonly presetId: PresetId }
  | { readonly kind: "severity"; readonly severity: number }
  | { readonly kind: "origin"; readonly id: number | null }
  | { readonly kind: "destination"; readonly id: number | null }
  | { readonly kind: "analyze" }
  | { readonly kind: "reset-demo" };

function stepArbitrary(world: World): fc.Arbitrary<Step> {
  const idArb = fc.constantFrom(...world.ids);
  const stageArb = fc.constantFrom(...GUIDED_STAGES);
  const mutationArb: fc.Arbitrary<FloodLineIntentMutation | null> = fc.oneof(
    fc.constant(null),
    stageArb.map((stage): FloodLineIntentMutation => ({ kind: "select-stage", stage })),
    idArb.map((intersectionId): FloodLineIntentMutation => ({ kind: "disable-intersection", intersectionId })),
    idArb.map((intersectionId): FloodLineIntentMutation => ({ kind: "restore-intersection", intersectionId })),
    fc.constant<FloodLineIntentMutation>({ kind: "restore-all" }),
    fc.constant<FloodLineIntentMutation>({ kind: "reset-demo" }),
  );
  return fc.oneof(
    { weight: 3, arbitrary: stageArb.map((stage): Step => ({ kind: "stage", stage })) },
    {
      weight: 4,
      arbitrary: stressOperationArbitrary(world.ids).map(
        (op): Step => ({ kind: "stress", operation: op.operation, id: op.id }),
      ),
    },
    { weight: 2, arbitrary: fc.constant<Step>({ kind: "restore-all" }) },
    {
      weight: 2,
      arbitrary: fc.option(idArb, { nil: null }).map((pick): Step => ({ kind: "candidate", pick })),
    },
    {
      weight: 5,
      arbitrary: fc.constantFrom<"known" | "unknown" | null>("known", "known", "known", "unknown", null).map(
        (pick): Step => ({ kind: "gauge", pick }),
      ),
    },
    { weight: 2, arbitrary: fc.string({ maxLength: 20 }).map((text): Step => ({ kind: "text", text })) },
    {
      weight: 3,
      arbitrary: fc
        .tuple(mutationArb, fc.string({ minLength: 1, maxLength: 8 }))
        .map(([mutation, responseId]): Step => ({ kind: "intent", mutation, responseId })),
    },
    { weight: 1, arbitrary: presetIdArbitrary.map((presetId): Step => ({ kind: "preset", presetId })) },
    { weight: 1, arbitrary: validSeverityArbitrary.map((severity): Step => ({ kind: "severity", severity })) },
    { weight: 1, arbitrary: fc.option(idArb, { nil: null }).map((id): Step => ({ kind: "origin", id })) },
    { weight: 1, arbitrary: fc.option(idArb, { nil: null }).map((id): Step => ({ kind: "destination", id })) },
    { weight: 6, arbitrary: fc.constant<Step>({ kind: "analyze" }) },
    { weight: 1, arbitrary: fc.constant<Step>({ kind: "reset-demo" }) },
  );
}

function responseFor(responseId: string): LatestResponse {
  return { commandText: `cmd ${responseId}`, responseText: `response ${responseId}`, intentKind: "status", responseId };
}

/** Applies one step through the production reducer; `analyze` injects a result stamped with the current key. */
function applyStep(state: AppState, step: Step, world: World, nextToken: () => number): AppState {
  const run = (action: AppAction): AppState => appReducer(state, action);
  switch (step.kind) {
    case "stage":
      return run({ type: "FLOODLINE_SELECT_STAGE", stage: step.stage });
    case "stress":
      return run(
        step.operation === "disable"
          ? { type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: step.id }
          : { type: "FLOODLINE_RESTORE_INTERSECTION", intersectionId: step.id },
      );
    case "restore-all":
      return run({ type: "FLOODLINE_RESTORE_ALL" });
    case "candidate": {
      const known = state.floodLine.candidates?.candidates[0]?.intersectionId;
      return run({
        type: "FLOODLINE_SELECT_CANDIDATE",
        intersectionId: step.pick === null ? null : (known ?? step.pick),
      });
    }
    case "gauge":
      return run({
        type: "FLOODLINE_SELECT_GAUGE",
        gaugeId: step.pick === null ? null : step.pick === "known" ? FLOODLINE_HARNESS_IDS.gaugeHwmId : 987_654_321,
        source: "ranking",
      });
    case "text":
      return run({ type: "FLOODLINE_SET_INTENT_TEXT", text: step.text });
    case "intent":
      return run({
        type: "FLOODLINE_APPLY_INTENT",
        response: responseFor(step.responseId),
        ...(step.mutation === null ? {} : { mutation: step.mutation }),
      });
    case "preset":
      return run({ type: "SELECT_PRESET", presetId: step.presetId });
    case "severity":
      return run({ type: "SET_SEVERITY", severity: step.severity });
    case "origin":
      return run({ type: "SELECT_ORIGIN", intersectionId: step.id });
    case "destination":
      return run({ type: "SELECT_DESTINATION", intersectionId: step.id });
    case "reset-demo":
      return run({ type: "FLOODLINE_RESET_DEMO" });
    case "analyze": {
      const key = currentAnalysisKey(state);
      const analysis = world.analysis;
      if (key === null || analysis === null) return state;
      const token = nextToken();
      const started = appReducer(state, { type: "ANALYSIS_STARTED", requestToken: token, key });
      const result: FloodLineAnalysisResult = {
        ...analysis,
        key,
        ranking: { ...analysis.ranking, scenarioRevision: key.scenarioRevision, stressRevision: key.stressRevision },
        chokepoints: { ...analysis.chokepoints, key },
        impacts: { ...analysis.impacts, key },
      };
      return appReducer(started, { type: "ANALYSIS_COMPLETED", token, result });
    }
  }
}

interface Case {
  readonly world: World;
  readonly steps: readonly Step[];
}

const caseArbitrary: fc.Arbitrary<Case> = fc
  .oneof({ weight: 1, arbitrary: harnessWorldArbitrary }, { weight: 1, arbitrary: generatedWorldArbitrary })
  .chain((world) =>
    fc.record({
      world: fc.constant(world),
      steps: fc.array(stepArbitrary(world), { maxLength: 14 }),
    }),
  );

/** Builds the state reached by the case's setup and random steps. */
function reachState({ world, steps }: Case): AppState {
  let state = createGraphReadyState(world.session);
  for (const action of world.setup) state = appReducer(state, action);
  let token = 0;
  const nextToken = (): number => (token += 1);
  for (const step of steps) state = applyStep(state, step, world, nextToken);
  return state;
}

// ---------------------------------------------------------------------------
// Expectations
// ---------------------------------------------------------------------------

const RESULT_FIELDS = ["baselineRoute", "floodSafeRoute", "diagnosis", "kpis", "previousKpis", "ranking", "analysisKey"] as const;

function expectedDemoInput(session: ValidatedGraphSession) {
  const controller = createScenarioController(session.snapshot);
  const applied = controller.selectPreset(controller.createInitialState(), DEFAULT_PRESET_ID);
  return applied.state.overlay.input;
}

describe("Property 9: Stage and reset transitions preserve or restore the correct scope", () => {
  // Feature: floodline-stress-testing, Property 9: Stage and reset transitions preserve or restore the correct scope
  it("selecting a stage changes only the stage and keeps scenario, stress, endpoints, selection, and current-key results", () => {
    fc.assert(
      fc.property(caseArbitrary, (testCase) => {
        const before = reachState(testCase);
        for (const stage of GUIDED_STAGES) {
          const after = appReducer(before, { type: "FLOODLINE_SELECT_STAGE", stage });
          if (stage === before.floodLine.stage) {
            expect(after).toBe(before);
            continue;
          }
          expect(after.floodLine.stage).toBe(stage);
          expect(after.graph).toBe(before.graph);
          expect(after.scenario).toBe(before.scenario);
          expect(after.scenarioState).toBe(before.scenarioState);
          expect(after.floodLine.stress).toBe(before.floodLine.stress);
          expect([after.originId, after.destinationId]).toEqual([before.originId, before.destinationId]);
          for (const field of RESULT_FIELDS) expect(after[field]).toBe(before[field]);
          expect(after.floodLine.candidates).toBe(before.floodLine.candidates);
          expect(after.floodLine.impacts).toBe(before.floodLine.impacts);
          expect(after.floodLine.selectedCandidateId).toBe(before.floodLine.selectedCandidateId);
          expect(after.floodLine.selectedGaugeId).toBe(before.floodLine.selectedGaugeId);
          expect(after.floodLine.selectedGaugeDetail).toBe(before.floodLine.selectedGaugeDetail);
          expect(after.floodLine.latestResponse).toBe(before.floodLine.latestResponse);
          expect(after.floodLine.intentText).toBe(before.floodLine.intentText);
          expect(after.phase).toBe(before.phase);
          expect(after.pendingAnalysis).toBe(before.pendingAnalysis);
          expect(currentAnalysisKey(after)).toEqual(currentAnalysisKey(before));
        }
      }),
      floodlinePropertyConfig(9),
    );
  });

  // Feature: floodline-stress-testing, Property 9: Stage and reset transitions preserve or restore the correct scope
  it("restore-all clears closures, keeps scenario and endpoints, and steps the stress revision once only when non-empty", () => {
    fc.assert(
      fc.property(caseArbitrary, (testCase) => {
        const before = reachState(testCase);
        const after = appReducer(before, { type: "FLOODLINE_RESTORE_ALL" });
        const closed = before.floodLine.stress.disabledIntersectionIds.length;

        expect(after.graph).toBe(before.graph);
        expect(after.scenario).toBe(before.scenario);
        expect(after.scenarioState).toBe(before.scenarioState);
        expect([after.originId, after.destinationId]).toEqual([before.originId, before.destinationId]);
        expect(after.floodLine.stress.disabledIntersectionIds).toEqual([]);
        expect(after.floodLine.stress.disabledIntersectionSet.size).toBe(0);
        // Restore-all is not a reset: stage, selection, and the latest response survive.
        expect(after.floodLine.stage).toBe(before.floodLine.stage);
        expect(after.floodLine.latestResponse).toBe(before.floodLine.latestResponse);
        expect(after.floodLine.intentText).toBe(before.floodLine.intentText);

        if (closed === 0) {
          expect(after.floodLine.stress).toBe(before.floodLine.stress);
          expect(after.floodLine.stress.revision).toBe(before.floodLine.stress.revision);
          expect(after.floodLine).toBe(before.floodLine);
          for (const field of RESULT_FIELDS) expect(after[field]).toBe(before[field]);
          expect(after.phase).toBe(before.phase);
          expect(after.announcement).toBe("Restore all: no disabled intersections were present. Nothing changed.");
        } else {
          expect(after.floodLine.stress.revision).toBe(before.floodLine.stress.revision + 1);
          // Fresh analysis is scheduled: the previous bundle is withdrawn and the phase is `analysis`.
          expect(after.floodLine.candidates).toBeNull();
          expect(after.floodLine.impacts).toBeNull();
          expect(after.baselineRoute).toBeNull();
          expect(after.floodSafeRoute).toBeNull();
          expect(after.diagnosis).toBeNull();
          expect(after.phase).toBe("analysis");
          expect(after.announcement).toContain("Restore all: removed");
          expect(after.announcement).not.toContain("Reset demo");
        }
      }),
      floodlinePropertyConfig("9: restore-all"),
    );
  });

  // Feature: floodline-stress-testing, Property 9: Stage and reset transitions preserve or restore the correct scope
  it("reset-demo restores the demo preset and endpoints (or the explicit fallback), clears closures and transient state, and keeps the session", () => {
    fc.assert(
      fc.property(caseArbitrary, (testCase) => {
        const before = reachState(testCase);
        const session = testCase.world.session;
        const after = appReducer(before, { type: "FLOODLINE_RESET_DEMO" });

        // No reload and no graph rehydration: the same live session, still operational.
        expect(after.graph).toBe(session);
        expect(session.disposed).toBe(false);
        expect(["ready", "analysis"]).toContain(after.phase);

        // Documented preset.
        expect(after.scenario?.input).toEqual(expectedDemoInput(session));
        expect(after.scenario?.input.presetId).toBe(DEFAULT_PRESET_ID);

        // Demo endpoints, resolved per endpoint; an unresolved one is left unset with a typed reason.
        const has = (id: number): boolean => session.indexes.intersectionById.has(id);
        const expectedOrigin = has(DEMO_ORIGIN_ID) ? DEMO_ORIGIN_ID : null;
        const expectedDestination = has(DEMO_DESTINATION_ID) ? DEMO_DESTINATION_ID : null;
        expect(after.originId).toBe(expectedOrigin);
        expect(after.destinationId).toBe(expectedDestination);
        const missing = expectedOrigin === null || expectedDestination === null;
        if (missing) {
          expect(after.floodLine.error?.code).toBe("DEMO_ENDPOINT_UNAVAILABLE");
          expect(after.announcement).toContain("left unset");
        } else {
          expect(after.floodLine.error).toBeNull();
        }

        // Closures cleared; revision steps once only when closures existed.
        const closed = before.floodLine.stress.disabledIntersectionIds.length;
        expect(after.floodLine.stress.disabledIntersectionIds).toEqual([]);
        expect(after.floodLine.stress.disabledIntersectionSet.size).toBe(0);
        expect(after.floodLine.stress.revision).toBe(before.floodLine.stress.revision + (closed > 0 ? 1 : 0));

        // Baseline stage and cleared transient selection and intent state.
        expect(after.floodLine.stage).toBe("baseline");
        expect(after.floodLine.selectedCandidateId).toBeNull();
        expect(after.floodLine.selectedGaugeId).toBeNull();
        expect(after.floodLine.selectedGaugeDetail).toBeNull();
        expect(after.floodLine.latestResponse).toBeNull();
        expect(after.floodLine.intentText).toBe("");
        expect(after.endpointError).toBeNull();
        expect(after.scenarioError).toBeNull();

        // Results: kept only while the freshness key is unchanged; otherwise withdrawn and re-analysis scheduled.
        const keyChanged = !sameFreshnessKey(currentAnalysisKey(before), currentAnalysisKey(after));
        if (keyChanged) {
          expect(after.floodLine.candidates).toBeNull();
          expect(after.floodLine.impacts).toBeNull();
          expect(after.baselineRoute).toBeNull();
          expect(after.floodSafeRoute).toBeNull();
          expect(after.diagnosis).toBeNull();
          expect(after.phase).toBe("analysis");
        } else {
          expect(after.floodLine.candidates).toBe(before.floodLine.candidates);
          expect(after.floodLine.impacts).toBe(before.floodLine.impacts);
          expect(after.baselineRoute).toBe(before.baselineRoute);
        }
        expect(after.announcement).toContain("Reset demo");

        // A second reset is a fixed point for the documented scope.
        const again = appReducer(after, { type: "FLOODLINE_RESET_DEMO" });
        expect(again.scenario).toBe(after.scenario);
        expect(again.floodLine.stress).toBe(after.floodLine.stress);
        expect([again.originId, again.destinationId]).toEqual([after.originId, after.destinationId]);
        expect(again.floodLine.stage).toBe("baseline");
      }),
      floodlinePropertyConfig("9: reset-demo"),
    );
  });

  // Feature: floodline-stress-testing, Property 9: Stage and reset transitions preserve or restore the correct scope
  it("an intent-driven reset-demo or restore-all matches the visible control and leaves latestResponse and text as documented", () => {
    fc.assert(
      fc.property(caseArbitrary, (testCase) => {
        const before = reachState(testCase);
        const response = responseFor("intent");

        const viaReset = appReducer(before, {
          type: "FLOODLINE_APPLY_INTENT",
          response,
          mutation: { kind: "reset-demo" },
        });
        expect(viaReset).toEqual(appReducer(before, { type: "FLOODLINE_RESET_DEMO" }));
        expect(viaReset.floodLine.latestResponse).toBeNull();
        expect(viaReset.floodLine.intentText).toBe("");

        const viaRestore = appReducer(before, {
          type: "FLOODLINE_APPLY_INTENT",
          response,
          mutation: { kind: "restore-all" },
        });
        const control = appReducer(before, { type: "FLOODLINE_RESTORE_ALL" });
        expect(viaRestore.floodLine.stress.revision).toBe(control.floodLine.stress.revision);
        expect(viaRestore.floodLine.stress.disabledIntersectionIds).toEqual(control.floodLine.stress.disabledIntersectionIds);
        expect(viaRestore.scenario).toBe(before.scenario);
        expect([viaRestore.originId, viaRestore.destinationId]).toEqual([before.originId, before.destinationId]);
        expect(viaRestore.floodLine.stage).toBe(before.floodLine.stage);
        expect(viaRestore.floodLine.latestResponse).toEqual(response);
        expect(viaRestore.floodLine.intentText).toBe("");

        const viaStage = appReducer(before, {
          type: "FLOODLINE_APPLY_INTENT",
          response,
          mutation: { kind: "select-stage", stage: "decide" },
        });
        expect(viaStage.floodLine.stage).toBe("decide");
        expect(viaStage.scenario).toBe(before.scenario);
        expect(viaStage.floodLine.stress).toBe(before.floodLine.stress);
        expect([viaStage.originId, viaStage.destinationId]).toEqual([before.originId, before.destinationId]);
        for (const field of RESULT_FIELDS) expect(viaStage[field]).toBe(before[field]);
        expect(viaStage.floodLine.candidates).toBe(before.floodLine.candidates);
      }),
      floodlinePropertyConfig("9: intent parity"),
    );
  });
});
