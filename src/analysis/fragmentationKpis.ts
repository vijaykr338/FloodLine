/**
 * Live_KPI derivation and the KPI panel view model (Requirement 8; design.md,
 * "KPI and gauge ranking models").
 *
 * Two pure entry points:
 *
 * - `computeLiveKpis(snapshot, overlay, components?)` derives the eight
 *   Scenario KPIs. It returns an explicit `{ status: "unavailable", reason }`
 *   instead of a number whenever its inputs are missing or inconsistent
 *   (Requirement 8.5). It never fabricates, defaults, or repairs a value.
 * - `buildKpiViewModel(current, previous)` turns current and prior KPIs into
 *   per-metric rows holding the current value, prior value, and a direction
 *   indicator (Requirement 8.4).
 *
 * Definitions:
 *
 * - A "flooded road" is a ROAD whose scenario overlay status is `submerged`.
 *   `frontier` roads are exposed risk, not flooded, and are not counted.
 * - Fragmentation_Index is `1 - largestActiveComponentSize / activeIntersections`,
 *   `0` when there are no active intersections, clamped to [0, 1] (8.3).
 * - FloodLine stress: with a stress overlay the active, component, and
 *   fragmentation values are composite (disabled intersections excluded),
 *   `floodedIntersections` stays scenario-flooded only, and
 *   `active + flooded + (disabled - disabledFlooded) = total`.
 * - Flooded road length is the sum of `length_m` over flooded roads, added in
 *   ascending ROAD ordinal order with compensated (Neumaier) summation, so the
 *   result does not depend on snapshot array order.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphSnapshot, IntersectionId } from "../data/graphTypes";
import type { CompositeActivity } from "../scenario/classifyScenario";
import type { ScenarioOverlay, StressOverlay } from "../scenario/scenarioTypes";
import {
  computeActiveComponents,
  isCompositeActivity,
  type ActiveComponents,
  type ConnectivityActivity,
} from "./connectedComponents";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LiveKpis {
  readonly totalIntersections: number;
  /** Scenario-flooded intersections only; stress closures are counted in `disabledIntersections`. */
  readonly floodedIntersections: number;
  /** Composite-active intersections: neither scenario-flooded nor disabled. */
  readonly activeIntersections: number;
  readonly activeComponentCount: number;
  readonly largestActiveComponentSize: number;
  readonly fragmentationIndex: number;
  readonly floodedRoadCount: number;
  readonly floodedRoadLengthM: number;
  /** Stress-disabled intersections in the graph; 0 without stress. */
  readonly disabledIntersections: number;
  /** Disabled intersections that are also scenario-flooded; 0 without stress. */
  readonly disabledFloodedIntersections: number;
}

/**
 * KPIs stamped with the revisions they were derived for (FloodLine). The
 * stamp lives on the wrapper, not on `LiveKpis`, so KPI values stay equal
 * across revisions when a change leaves the topology unchanged.
 */
export interface StampedKpiResult {
  readonly scenarioRevision: number;
  /** 0 for a fresh session or when no stress overlay was supplied. */
  readonly stressRevision: number;
  readonly kpis: KpiResult<LiveKpis>;
}

/** Either a computed value or an explicit unavailable state with a reason. */
export type KpiResult<T = LiveKpis> =
  | { readonly status: "available"; readonly value: T }
  | { readonly status: "unavailable"; readonly reason: string };

export type KpiKey = keyof LiveKpis;
export type KpiDirection = "up" | "down" | "unchanged" | "none";
export type KpiUnit = "count" | "ratio" | "meters";
/** Which direction of change is worse for responders; null when neither is. */
export type KpiWorseWhen = "increase" | "decrease" | null;
/** Whether the observed change is good, bad, or neutral for responders. */
export type KpiAssessment = "worse" | "better" | "neutral" | "none";

export interface KpiRow {
  readonly key: KpiKey;
  readonly label: string;
  readonly unit: KpiUnit;
  /** Current value, or null when it is unavailable (never a placeholder number). */
  readonly current: number | null;
  /** Prior value, or null when there is none or it is unavailable. */
  readonly previous: number | null;
  /** `current - previous`, or null when either value is null. */
  readonly change: number | null;
  /** `none` when either value is null or the metric has no meaningful direction. */
  readonly direction: KpiDirection;
  /** False for metrics (total intersections) whose change has no meaning. */
  readonly hasMeaningfulDirection: boolean;
  readonly worseWhen: KpiWorseWhen;
  readonly assessment: KpiAssessment;
  /** Present exactly when `current` is null. */
  readonly unavailableReason?: string;
}

export interface KpiViewModel {
  readonly rows: readonly KpiRow[];
  /** True when every row has a current value. */
  readonly allAvailable: boolean;
}

// ---------------------------------------------------------------------------
// Metric catalogue (order follows Requirement 8.1)
// ---------------------------------------------------------------------------

interface MetricDefinition {
  readonly key: KpiKey;
  readonly label: string;
  readonly unit: KpiUnit;
  readonly hasMeaningfulDirection: boolean;
  readonly worseWhen: KpiWorseWhen;
}

export const KPI_METRICS: readonly MetricDefinition[] = Object.freeze([
  { key: "totalIntersections", label: "Total intersections", unit: "count", hasMeaningfulDirection: false, worseWhen: null },
  { key: "floodedIntersections", label: "Flooded intersections", unit: "count", hasMeaningfulDirection: true, worseWhen: "increase" },
  { key: "activeIntersections", label: "Active intersections", unit: "count", hasMeaningfulDirection: true, worseWhen: "decrease" },
  { key: "activeComponentCount", label: "Active components", unit: "count", hasMeaningfulDirection: true, worseWhen: "increase" },
  { key: "largestActiveComponentSize", label: "Largest active component", unit: "count", hasMeaningfulDirection: true, worseWhen: "decrease" },
  { key: "fragmentationIndex", label: "Fragmentation index", unit: "ratio", hasMeaningfulDirection: true, worseWhen: "increase" },
  { key: "floodedRoadCount", label: "Flooded roads", unit: "count", hasMeaningfulDirection: true, worseWhen: "increase" },
  { key: "floodedRoadLengthM", label: "Flooded road length (m)", unit: "meters", hasMeaningfulDirection: true, worseWhen: "increase" },
] as const satisfies readonly MetricDefinition[]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const unavailable = (reason: string): KpiResult<never> => ({ status: "unavailable", reason });

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const hasGet = (value: unknown): boolean =>
  typeof value === "object" && value !== null && typeof (value as { get?: unknown }).get === "function";

const hasHas = (value: unknown): boolean =>
  typeof value === "object" && value !== null && typeof (value as { has?: unknown }).has === "function";

/** Fragmentation per Requirement 8.3, clamped to [0, 1] after the division. */
export function computeFragmentationIndex(largestActiveComponentSize: number, activeIntersections: number): number {
  if (activeIntersections === 0) return 0;
  const raw = 1 - largestActiveComponentSize / activeIntersections;
  return Math.min(1, Math.max(0, raw));
}

/** Neumaier compensated sum, in the order given. */
function compensatedSum(values: readonly number[]): number {
  let sum = 0;
  let compensation = 0;
  for (const value of values) {
    const next = sum + value;
    compensation += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + compensation;
}

/** Returns a reason when `components` is not internally consistent, else null. */
function componentsProblem(components: ActiveComponents, totalIntersections: number): string | null {
  const {
    componentSizes,
    componentCount,
    largestComponentSize,
    activeIntersectionCount,
    floodedIntersectionCount,
  } = components;
  if (!isCount(activeIntersectionCount) || !isCount(floodedIntersectionCount)) {
    return "Active component data has a non-numeric or negative intersection count.";
  }
  if (!isCount(componentCount) || !isCount(largestComponentSize)) {
    return "Active component data has a non-numeric or negative component count or size.";
  }
  if (!hasGet(componentSizes) || typeof componentSizes.values !== "function") {
    return "Active component sizes are missing.";
  }
  let sizeSum = 0;
  let largest = 0;
  for (const size of componentSizes.values()) {
    if (!isCount(size) || size === 0) return "Active component data has an invalid component size.";
    sizeSum += size;
    if (size > largest) largest = size;
  }
  if (activeIntersectionCount + floodedIntersectionCount !== totalIntersections) {
    return `Active (${activeIntersectionCount}) plus flooded (${floodedIntersectionCount}) intersections do not equal the ${totalIntersections} intersections in the graph.`;
  }
  if (sizeSum !== activeIntersectionCount) {
    return "Active component sizes do not sum to the active intersection count.";
  }
  if (componentCount !== componentSizes.size) {
    return "Active component count does not match the number of component sizes.";
  }
  if (largestComponentSize !== largest) {
    return "Largest active component size does not match the component sizes.";
  }
  return null;
}

/**
 * How the intersections of a snapshot split between the scenario and stress.
 * `scenarioFlooded` counts every scenario-flooded intersection (a disabled one
 * too); `disabledOnly` counts disabled intersections that are not flooded, so
 * `active + scenarioFlooded + disabledOnly === total` when `active` is the
 * composite-active count.
 */
export interface IntersectionAccounting {
  readonly total: number;
  readonly scenarioFlooded: number;
  readonly disabled: number;
  readonly disabledFlooded: number;
  /** `disabled - disabledFlooded`. */
  readonly disabledOnly: number;
}

/** Splits the snapshot intersections into scenario-flooded, disabled, and overlap counts. */
export function accountIntersections(
  intersections: readonly { readonly id: IntersectionId }[],
  activity: ConnectivityActivity,
): IntersectionAccounting {
  const scenario = isCompositeActivity(activity) ? activity.scenario : activity;
  const disabledSet = isCompositeActivity(activity) ? activity.stress.disabledIntersectionSet : null;
  let scenarioFlooded = 0;
  let disabled = 0;
  let disabledFlooded = 0;
  for (const { id } of intersections) {
    const flooded = scenario.nodeState.get(id) === "flooded";
    const isDisabled = disabledSet !== null && disabledSet.has(id);
    if (flooded) scenarioFlooded += 1;
    if (isDisabled) disabled += 1;
    if (flooded && isDisabled) disabledFlooded += 1;
  }
  return Object.freeze({
    total: intersections.length,
    scenarioFlooded,
    disabled,
    disabledFlooded,
    disabledOnly: disabled - disabledFlooded,
  });
}

// ---------------------------------------------------------------------------
// KPI derivation
// ---------------------------------------------------------------------------

/**
 * Derives Live_KPI values from the snapshot and scenario overlay. Pass a
 * precomputed `components` (computed from the same overlay and stress) to
 * avoid recomputing connected components; otherwise they are computed here.
 *
 * Stress (FloodLine): pass a `CompositeActivity` as `overlay`, or a
 * `ScenarioOverlay` plus `stress`, to derive over the composite network.
 * Active intersections and component metrics then exclude disabled
 * intersections; `floodedIntersections` still counts scenario-flooded
 * intersections only; `disabledIntersections` and
 * `disabledFloodedIntersections` are added; and the result is unavailable
 * unless `active + floodedIntersections + (disabled - disabledFlooded)` equals
 * the total. Flooded-road metrics stay scenario facts (`submerged` roads).
 * Without stress, every pre-existing value is unchanged and the disabled
 * counts are 0. Revisions are stamped by `computeLiveKpisWithRevisions`.
 */
export function computeLiveKpis(
  snapshot: Pick<GraphSnapshot, "intersections" | "roads">,
  overlay: ScenarioOverlay | CompositeActivity,
  components?: ActiveComponents,
  stress?: StressOverlay,
): KpiResult<LiveKpis> {
  if (snapshot == null || !Array.isArray(snapshot.intersections) || !Array.isArray(snapshot.roads)) {
    return unavailable("The graph snapshot is not available.");
  }
  let scenario: ScenarioOverlay | null | undefined;
  let stressOverlay: StressOverlay | undefined;
  if (overlay != null && isCompositeActivity(overlay)) {
    scenario = overlay.scenario;
    stressOverlay = overlay.stress;
  } else {
    scenario = overlay;
    stressOverlay = stress;
  }
  if (scenario == null || !hasGet(scenario.roadState) || !hasGet(scenario.nodeState)) {
    return unavailable("No scenario overlay is available.");
  }
  if (stressOverlay !== undefined && !hasHas(stressOverlay.disabledIntersectionSet)) {
    return unavailable("No stress overlay is available.");
  }
  const activity: ConnectivityActivity =
    stressOverlay === undefined ? scenario : { scenario, stress: stressOverlay };

  const totalIntersections = snapshot.intersections.length;

  let active: ActiveComponents;
  if (components !== undefined) {
    active = components;
  } else {
    try {
      active = computeActiveComponents(snapshot, scenario, stressOverlay);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return unavailable(`Active components could not be calculated: ${detail}`);
    }
  }
  if (active == null) return unavailable("Active component data is not available.");

  const problem = componentsProblem(active, totalIntersections);
  if (problem !== null) return unavailable(problem);

  // Flooded road = overlay status "submerged". Lengths are summed in ascending
  // ordinal order so the total does not depend on snapshot array order.
  const floodedRoads: { ordinal: number; length: number }[] = [];
  for (const road of snapshot.roads) {
    const status = scenario.roadState.get(road.ordinal);
    if (status === undefined) {
      return unavailable(`ROAD ${road.ordinal} has no scenario status.`);
    }
    if (status !== "submerged") continue;
    if (!isFiniteNonNegative(road.length_m)) {
      return unavailable(`Submerged ROAD ${road.ordinal} has an invalid length.`);
    }
    floodedRoads.push({ ordinal: road.ordinal, length: road.length_m });
  }
  floodedRoads.sort((a, b) => a.ordinal - b.ordinal);
  const floodedRoadLengthM = compensatedSum(floodedRoads.map((road) => road.length));
  if (!Number.isFinite(floodedRoadLengthM)) {
    return unavailable("Flooded road length is not a finite number.");
  }

  // Without stress, the flooded count is the component module's inactive count
  // (unchanged behavior). With stress, scenario-flooded and disabled
  // intersections are counted separately and must conserve the total.
  let floodedIntersections = active.floodedIntersectionCount;
  let disabledIntersections = 0;
  let disabledFloodedIntersections = 0;
  if (stressOverlay !== undefined) {
    const accounting = accountIntersections(snapshot.intersections, activity);
    if (active.activeIntersectionCount + accounting.scenarioFlooded + accounting.disabledOnly !== accounting.total) {
      return unavailable(
        `Active (${active.activeIntersectionCount}), flooded (${accounting.scenarioFlooded}), and disabled-only (${accounting.disabledOnly}) intersections do not equal the ${accounting.total} intersections in the graph.`,
      );
    }
    floodedIntersections = accounting.scenarioFlooded;
    disabledIntersections = accounting.disabled;
    disabledFloodedIntersections = accounting.disabledFlooded;
  }

  return {
    status: "available",
    value: Object.freeze({
      totalIntersections,
      floodedIntersections,
      activeIntersections: active.activeIntersectionCount,
      activeComponentCount: active.componentCount,
      largestActiveComponentSize: active.largestComponentSize,
      fragmentationIndex: computeFragmentationIndex(active.largestComponentSize, active.activeIntersectionCount),
      floodedRoadCount: floodedRoads.length,
      floodedRoadLengthM,
      disabledIntersections,
      disabledFloodedIntersections,
    }),
  };
}

/** `computeLiveKpis` wrapped with the scenario and stress revisions of its inputs. */
export function computeLiveKpisWithRevisions(
  snapshot: Pick<GraphSnapshot, "intersections" | "roads">,
  overlay: ScenarioOverlay | CompositeActivity,
  components?: ActiveComponents,
  stress?: StressOverlay,
): StampedKpiResult {
  const scenario = isCompositeActivity(overlay) ? overlay.scenario : overlay;
  const stressOverlay = isCompositeActivity(overlay) ? overlay.stress : stress;
  return Object.freeze({
    scenarioRevision: scenario.revision,
    stressRevision: stressOverlay === undefined ? 0 : stressOverlay.revision,
    kpis: computeLiveKpis(snapshot, overlay, components, stress),
  });
}

// ---------------------------------------------------------------------------
// View model
// ---------------------------------------------------------------------------

export const DEFAULT_KPI_UNAVAILABLE_REASON = "KPIs have not been calculated for the current scenario.";

/** Returns the first problem with a KPI value, or null when it is displayable. */
function metricProblem(metric: MetricDefinition, value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return `${metric.label} is not a finite number.`;
  if (value < 0) return `${metric.label} is negative.`;
  if (metric.unit === "count" && !Number.isSafeInteger(value)) return `${metric.label} is not a whole number.`;
  if (metric.unit === "ratio" && value > 1) return `${metric.label} is above 1.`;
  return null;
}

function sameValue(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

function assess(worseWhen: KpiWorseWhen, direction: KpiDirection): KpiAssessment {
  if (worseWhen === null || direction === "none") return "none";
  if (direction === "unchanged") return "neutral";
  const increased = direction === "up";
  return (worseWhen === "increase") === increased ? "worse" : "better";
}

function toKpis(input: LiveKpis | KpiResult<LiveKpis> | null): { kpis: LiveKpis | null; reason: string | null } {
  if (input === null) return { kpis: null, reason: null };
  if ("status" in input) {
    return input.status === "available"
      ? { kpis: input.value, reason: null }
      : { kpis: null, reason: input.reason };
  }
  return { kpis: input, reason: null };
}

/**
 * Builds one row per KPI, in Requirement 8.1 order. Either argument may be a
 * `LiveKpis`, a `KpiResult`, or null. A metric that is missing, non-finite,
 * negative, or out of range is shown as unavailable with a reason (current
 * is null), never as a substituted number. An invalid prior value is treated
 * as having no prior value.
 *
 * @param unavailableReason Used for rows when `current` is null and carries
 *   no reason of its own.
 */
export function buildKpiViewModel(
  current: LiveKpis | KpiResult<LiveKpis> | null,
  previous: LiveKpis | KpiResult<LiveKpis> | null,
  unavailableReason: string = DEFAULT_KPI_UNAVAILABLE_REASON,
): KpiViewModel {
  const now = toKpis(current);
  const before = toKpis(previous).kpis;

  const rows = KPI_METRICS.map((metric): KpiRow => {
    let currentValue: number | null = null;
    let reason: string | null = null;
    if (now.kpis === null) {
      reason = now.reason ?? unavailableReason;
    } else {
      const raw: unknown = now.kpis[metric.key];
      reason = metricProblem(metric, raw);
      if (reason === null) currentValue = raw as number;
    }

    let previousValue: number | null = null;
    if (before !== null) {
      const raw: unknown = before[metric.key];
      if (metricProblem(metric, raw) === null) previousValue = raw as number;
    }

    let direction: KpiDirection = "none";
    let change: number | null = null;
    if (currentValue !== null && previousValue !== null) {
      change = currentValue - previousValue;
      if (metric.hasMeaningfulDirection) {
        direction = sameValue(currentValue, previousValue) ? "unchanged" : currentValue > previousValue ? "up" : "down";
      }
    }

    const row: KpiRow = {
      key: metric.key,
      label: metric.label,
      unit: metric.unit,
      current: currentValue,
      previous: previousValue,
      change,
      direction,
      hasMeaningfulDirection: metric.hasMeaningfulDirection,
      worseWhen: metric.worseWhen,
      assessment: assess(metric.worseWhen, direction),
    };
    return reason === null ? row : { ...row, unavailableReason: reason };
  });

  return Object.freeze({ rows: Object.freeze(rows), allAvailable: rows.every((row) => row.current !== null) });
}
