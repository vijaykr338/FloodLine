/**
 * Scenario model: inputs, preset definitions, and the immutable overlay that
 * the deterministic classifier produces (design.md, "Scenario models and
 * presets").
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { IntersectionId, RoadStatus } from "../data/graphTypes";

/** Documented surge severity range (Requirement 4: 0 through 100). */
export const SEVERITY_MIN = 0;
export const SEVERITY_MAX = 100;

/** True for a finite severity within the documented range (-0 counts as 0). */
export function isValidSeverity(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= SEVERITY_MIN && value <= SEVERITY_MAX;
}

export type PresetId = "clear-conditions" | "moderate-surge" | "helene-peak" | "extreme-surge";

export type PresetName = "Clear Conditions" | "Moderate Surge" | "Helene Historic Peak" | "Extreme Surge";

export interface ScenarioInput {
  /** Finite number in [0, 100]. */
  severity: number;
  presetId: PresetId | "custom";
  /** Positive preset parameter scaling node exposure. */
  nodeIntensity: number;
  /** Positive preset parameter scaling road exposure. */
  roadIntensity: number;
}

/** The three values a preset fixes; every one of them changes classification. */
export interface PresetParameters {
  readonly severity: number;
  readonly nodeIntensity: number;
  readonly roadIntensity: number;
}

export interface PresetDefinition extends PresetParameters {
  readonly id: PresetId;
  readonly name: PresetName;
  /** Compact label for pills, without the severity (for example `Clear`). */
  readonly shortName: string;
}

export type NodeState = "active" | "flooded";

export interface ScenarioOverlay {
  /** Monotonic scenario revision supplied by the caller; carried unchanged. */
  readonly revision: number;
  /** Frozen copy of the input that produced this overlay. */
  readonly input: Readonly<ScenarioInput>;
  /** Every audited intersection id mapped to its state. Mutators throw. */
  readonly nodeState: ReadonlyMap<IntersectionId, NodeState>;
  /** Every audited road ordinal mapped to its simulated status. Mutators throw. */
  readonly roadState: ReadonlyMap<number, RoadStatus>;
  /** Flooded intersection ids in ascending numeric order. */
  readonly floodedIntersectionIds: readonly IntersectionId[];
  /** Submerged road ordinals in ascending numeric order. */
  readonly submergedRoadOrdinals: readonly number[];
}

/**
 * FloodLine stress overlay (floodline-stress-testing design, "Stress overlay
 * and composite activity"). Immutable; every accepted mutation produces a new
 * object whose revision is exactly one higher. A fresh graph session starts at
 * revision 0 with no disabled intersections.
 */
export interface StressOverlay {
  /** Monotonic stress revision; increments by exactly 1 per accepted mutation. */
  readonly revision: number;
  /** Sorted ascending, deduplicated, frozen audited Intersection IDs. */
  readonly disabledIntersectionIds: readonly IntersectionId[];
  /** Frozen lookup over the same IDs; mutators throw. */
  readonly disabledIntersectionSet: ReadonlySet<IntersectionId>;
}

/** Flood scenario plus stress closures; combined at calculation time only. */
export interface CompositeOverlay {
  readonly scenario: ScenarioOverlay;
  readonly stress: StressOverlay;
}

export type StressMutationErrorCode =
  | "UNKNOWN_INTERSECTION"
  | "INVALID_INTERSECTION_ID"
  | "ALREADY_DISABLED"
  | "NOT_DISABLED";

export interface StressMutationError {
  readonly code: StressMutationErrorCode;
  /** The offending value as supplied. */
  readonly intersectionId: unknown;
  readonly message: string;
}

/**
 * - `applied`   : the disabled set changed; `overlay` is new with revision + 1.
 * - `unchanged` : valid no-op (duplicate disable, restore of an enabled node,
 *                 restore-all on an empty set); `overlay` is the identical
 *                 input object. Duplicates carry a typed `ALREADY_DISABLED` /
 *                 `NOT_DISABLED` error so callers can announce them.
 * - `rejected`  : invalid or unknown ID; `overlay` is the identical input object.
 */
export interface StressTransition {
  readonly status: "applied" | "unchanged" | "rejected";
  readonly overlay: StressOverlay;
  readonly error: StressMutationError | null;
}

export interface StressController {
  createInitialOverlay(): StressOverlay;
  disable(overlay: StressOverlay, id: unknown): StressTransition;
  restore(overlay: StressOverlay, id: unknown): StressTransition;
  restoreAll(overlay: StressOverlay): StressTransition;
}
