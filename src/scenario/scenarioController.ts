/**
 * Scenario controller: range validation, preset selection, Custom-state
 * transitions, Clear Conditions reset, and last-valid-state preservation
 * (Requirements 4.2, 4.4, 5.3, 5.4; design.md, "Scenario models and presets").
 *
 * The controller is a set of pure functions over immutable
 * `ScenarioControllerState` values. Every transition returns a
 * `ScenarioTransitionResult` instead of throwing:
 *
 * - `applied`   : the input changed; `state` is a new object with a new
 *                 overlay and a revision one higher than before.
 * - `unchanged` : the request was valid but equals the current input
 *                 (including repeated Clear Conditions); `state` is the very
 *                 same object that was passed in and the revision is not
 *                 bumped.
 * - `rejected`  : the request was invalid; `state` is the very same object
 *                 that was passed in (identity, not just equality), so every
 *                 scenario-derived result (overlay, KPIs, ranking, routes)
 *                 remains exactly the last valid one. `error` carries
 *                 `INVALID_SCENARIO_INPUT` and the accepted range.
 *
 * The error is deliberately NOT stored in the state: storing it would force a
 * new state object on rejection and break last-valid-state identity.
 *
 * Revision policy: the revision increases by exactly 1 for every `applied`
 * transition and never otherwise. Classification is deterministic, so an
 * identical input yields identical content; skipping the bump for identical
 * input also makes Clear Conditions idempotent (Property 7). A fresh session
 * starts at revision 0 with Clear Conditions active, and "Clear Conditions
 * from any scenario" yields the same classification content as the fresh
 * state (only the revision differs, because it is monotonic).
 *
 * Custom state (Requirement 5.4): `setSeverity` / `setParameters` that change
 * the input mark the active configuration `custom`. The most recently
 * selected preset stays in `selectedPresetForReset` so the UI can offer it as
 * a reset option. A fresh session reports `clear-conditions` as that preset.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import { CLEAR_CONDITIONS_PRESET_ID, getPreset, PRESET_IDS, scenarioInputForPreset } from "./presetCatalog";
import { classifyScenario } from "./classifyScenario";
import type { ClassifiableGraph } from "./classifyScenario";
import { isValidSeverity, SEVERITY_MAX, SEVERITY_MIN } from "./scenarioTypes";
import type { PresetDefinition, PresetId, ScenarioInput, ScenarioOverlay } from "./scenarioTypes";

export { createInitialStressOverlay, createStressController } from "./stressController";
export type { StressGraph } from "./stressController";
export type {
  CompositeOverlay,
  StressController,
  StressMutationError,
  StressMutationErrorCode,
  StressOverlay,
  StressTransition,
} from "./scenarioTypes";

export const INVALID_SCENARIO_INPUT = "INVALID_SCENARIO_INPUT" as const;

/** Which request field failed validation. */
export type ScenarioInputField = "severity" | "nodeIntensity" | "roadIntensity" | "presetId";

export interface ScenarioInputError {
  readonly code: typeof INVALID_SCENARIO_INPUT;
  readonly field: ScenarioInputField;
  /** The rejected value as supplied (NaN, Infinity, 101, ...). */
  readonly value: unknown;
  /** Accepted severity range; present only when `field` is `severity`. */
  readonly acceptedRange?: { readonly min: number; readonly max: number };
  /** User-readable message; severity messages state "0 through 100". */
  readonly message: string;
}

export interface ScenarioControllerState {
  /** Overlay for the current scenario; `overlay.revision` is the revision. */
  readonly overlay: ScenarioOverlay;
  /** The preset the configuration still equals, or `custom` after a manual change. */
  readonly activePresetId: PresetId | "custom";
  /** Last selected preset, kept as the reset option while `custom` (5.4). */
  readonly selectedPresetForReset: PresetId | null;
}

export type ScenarioTransitionStatus = "applied" | "unchanged" | "rejected";

export interface ScenarioTransitionResult {
  readonly status: ScenarioTransitionStatus;
  /** New state when `applied`; the identical input state otherwise. */
  readonly state: ScenarioControllerState;
  /** Non-null only when `status` is `rejected`. */
  readonly error: ScenarioInputError | null;
  /**
   * True only when a Clear Conditions request was `applied`: scenario-only
   * route and isolation annotations must be cleared (Requirement 5.3).
   */
  readonly clearedAnnotations: boolean;
}

export interface ScenarioParameterChange {
  readonly nodeIntensity?: number;
  readonly roadIntensity?: number;
}

/** What the UI shows as the Scenario summary (Requirement 5.2). */
export interface ScenarioSummary {
  readonly activePresetId: PresetId | "custom";
  /** `Custom` or the preset name. */
  readonly activeLabel: string;
  readonly severity: number;
  readonly nodeIntensity: number;
  readonly roadIntensity: number;
  readonly revision: number;
  /** Preset offered as a reset option, or null. */
  readonly resetPreset: PresetDefinition | null;
}

export interface ScenarioController {
  /** Fresh session: Clear Conditions at revision 0. */
  createInitialState(): ScenarioControllerState;
  selectPreset(state: ScenarioControllerState, id: PresetId): ScenarioTransitionResult;
  setSeverity(state: ScenarioControllerState, severity: number): ScenarioTransitionResult;
  setParameters(state: ScenarioControllerState, change: ScenarioParameterChange): ScenarioTransitionResult;
  /** Equivalent to selecting Clear Conditions, plus the annotation-clear signal. */
  clearConditions(state: ScenarioControllerState): ScenarioTransitionResult;
}

/** Message for an out-of-range or non-finite severity. */
export function severityRangeMessage(value: unknown): string {
  return `Surge severity must be a number from ${SEVERITY_MIN} through ${SEVERITY_MAX}; received ${describeValue(value)}.`;
}

function describeValue(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function severityError(value: unknown): ScenarioInputError {
  return Object.freeze({
    code: INVALID_SCENARIO_INPUT,
    field: "severity",
    value,
    acceptedRange: Object.freeze({ min: SEVERITY_MIN, max: SEVERITY_MAX }),
    message: severityRangeMessage(value),
  });
}

function intensityError(field: "nodeIntensity" | "roadIntensity", value: unknown): ScenarioInputError {
  return Object.freeze({
    code: INVALID_SCENARIO_INPUT,
    field,
    value,
    message: `${field} must be a positive finite number; received ${describeValue(value)}.`,
  });
}

function presetError(value: unknown): ScenarioInputError {
  return Object.freeze({
    code: INVALID_SCENARIO_INPUT,
    field: "presetId",
    value,
    message: `Unknown disaster preset ${describeValue(value)}; expected one of ${PRESET_IDS.join(", ")}.`,
  });
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function sameInput(a: Readonly<ScenarioInput>, b: Readonly<ScenarioInput>): boolean {
  return (
    a.severity === b.severity &&
    a.nodeIntensity === b.nodeIntensity &&
    a.roadIntensity === b.roadIntensity &&
    a.presetId === b.presetId
  );
}

function rejected(state: ScenarioControllerState, error: ScenarioInputError): ScenarioTransitionResult {
  return { status: "rejected", state, error, clearedAnnotations: false };
}

function unchanged(state: ScenarioControllerState): ScenarioTransitionResult {
  return { status: "unchanged", state, error: null, clearedAnnotations: false };
}

/** Builds a controller bound to one validated graph (or fixture). */
export function createScenarioController(graph: ClassifiableGraph): ScenarioController {
  function stateFor(
    input: ScenarioInput,
    revision: number,
    selectedPresetForReset: PresetId | null,
  ): ScenarioControllerState {
    const overlay = classifyScenario(graph, input, revision);
    return Object.freeze({
      overlay,
      activePresetId: overlay.input.presetId,
      selectedPresetForReset,
    });
  }

  function createInitialState(): ScenarioControllerState {
    return stateFor(scenarioInputForPreset(CLEAR_CONDITIONS_PRESET_ID), 0, CLEAR_CONDITIONS_PRESET_ID);
  }

  /** Applies an already validated input, bumping the revision only on change. */
  function transition(
    state: ScenarioControllerState,
    input: ScenarioInput,
    selectedPresetForReset: PresetId | null,
    clearedAnnotationsOnApply: boolean,
  ): ScenarioTransitionResult {
    if (sameInput(state.overlay.input, input) && state.selectedPresetForReset === selectedPresetForReset) {
      return unchanged(state);
    }
    const next = stateFor(input, state.overlay.revision + 1, selectedPresetForReset);
    return { status: "applied", state: next, error: null, clearedAnnotations: clearedAnnotationsOnApply };
  }

  function selectPreset(state: ScenarioControllerState, id: PresetId): ScenarioTransitionResult {
    if (!PRESET_IDS.includes(id)) {
      return rejected(state, presetError(id));
    }
    return transition(state, scenarioInputForPreset(id), id, id === CLEAR_CONDITIONS_PRESET_ID);
  }

  function setSeverity(state: ScenarioControllerState, severity: number): ScenarioTransitionResult {
    if (!isValidSeverity(severity)) {
      return rejected(state, severityError(severity));
    }
    const current = state.overlay.input;
    const next: ScenarioInput = {
      severity: severity === 0 ? 0 : severity, // normalizes -0
      presetId: "custom",
      nodeIntensity: current.nodeIntensity,
      roadIntensity: current.roadIntensity,
    };
    return applyManualChange(state, next);
  }

  function setParameters(state: ScenarioControllerState, change: ScenarioParameterChange): ScenarioTransitionResult {
    const current = state.overlay.input;
    const nodeIntensity = change.nodeIntensity ?? current.nodeIntensity;
    const roadIntensity = change.roadIntensity ?? current.roadIntensity;
    if (!isPositiveFinite(nodeIntensity)) {
      return rejected(state, intensityError("nodeIntensity", nodeIntensity));
    }
    if (!isPositiveFinite(roadIntensity)) {
      return rejected(state, intensityError("roadIntensity", roadIntensity));
    }
    return applyManualChange(state, {
      severity: current.severity,
      presetId: "custom",
      nodeIntensity,
      roadIntensity,
    });
  }

  /**
   * A manual change that equals the current values is a no-op, so a preset is
   * not turned into `custom` without a real change.
   */
  function applyManualChange(state: ScenarioControllerState, next: ScenarioInput): ScenarioTransitionResult {
    const current = state.overlay.input;
    if (
      next.severity === current.severity &&
      next.nodeIntensity === current.nodeIntensity &&
      next.roadIntensity === current.roadIntensity
    ) {
      return unchanged(state);
    }
    return transition(state, next, state.selectedPresetForReset, false);
  }

  function clearConditions(state: ScenarioControllerState): ScenarioTransitionResult {
    return selectPreset(state, CLEAR_CONDITIONS_PRESET_ID);
  }

  return { createInitialState, selectPreset, setSeverity, setParameters, clearConditions };
}

/** Summary of the active scenario for the preset selector and summary panel. */
export function summarizeScenario(state: ScenarioControllerState): ScenarioSummary {
  const { input, revision } = state.overlay;
  return Object.freeze({
    activePresetId: state.activePresetId,
    activeLabel: state.activePresetId === "custom" ? "Custom" : getPreset(state.activePresetId).name,
    severity: input.severity,
    nodeIntensity: input.nodeIntensity,
    roadIntensity: input.roadIntensity,
    revision,
    resetPreset: state.selectedPresetForReset === null ? null : getPreset(state.selectedPresetForReset),
  });
}
