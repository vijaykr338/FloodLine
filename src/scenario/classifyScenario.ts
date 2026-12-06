/**
 * Deterministic, monotone scenario classification (design.md, "Scenario
 * models and presets").
 *
 * Node rule:
 *   rawNodeExposure = max(is_flooded ? 1 : 0, hwm_count / maxHwmCount)
 *   nodeExposure    = clamp(rawNodeExposure * nodeIntensity, 0, 1)
 *   flooded when severity > 0 and severity >= 100 * (1 - nodeExposure)
 *
 * Road rule (status risk dry = 0, frontier = 0.5, submerged = 1):
 *   rawRoadExposure = max(statusRisk, exposure of both endpoint nodes)
 *   roadExposure    = clamp(rawRoadExposure * roadIntensity, 0, 1)
 *   frontierAt      = 100 * (1 - roadExposure)
 *   submergedAt     = 100 * (1 - roadExposure / 2)
 *   severity > 0 and severity >= frontierAt  => frontier
 *   severity > 0 and severity >= submergedAt => submerged
 *   otherwise dry (frontierAt <= submergedAt, so the order is dry, frontier, submerged)
 *
 * Documented choices:
 * - Severity 0 forces every intersection active and every road dry, whatever
 *   the thresholds are (Requirement 4.3).
 * - Exposure 0 means "never": the literal threshold 100 * (1 - 0) = 100 would
 *   flood an unexposed node at severity 100, which is not sensible, so a node
 *   or road with exposure 0 stays active/dry at every severity. Monotonicity
 *   holds because the "never" set depends only on the graph and intensities,
 *   not on severity.
 * - `maxHwmCount = 0` (or no intersections) makes the hwm ratio 0 instead of
 *   dividing by zero.
 * - Missing endpoint intersections contribute exposure 0.
 *
 * Thresholds depend only on graph data and the two intensities, never on
 * severity, so each classification is a step function of severity and the
 * flooded / submerged sets only grow as severity rises (Requirement 4.6).
 * No randomness, clock, or iteration-order dependence is involved
 * (Requirement 4.5).
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphIndexes, GraphSnapshot, IntersectionId, RoadRecord, RoadStatus } from "../data/graphTypes";
import { isValidSeverity, SEVERITY_MAX, SEVERITY_MIN } from "./scenarioTypes";
import type { NodeState, ScenarioInput, ScenarioOverlay, StressOverlay } from "./scenarioTypes";

/** Audited road status mapped to its base exposure risk. */
export const ROAD_STATUS_RISK: Readonly<Record<RoadStatus, number>> = Object.freeze({
  dry: 0,
  frontier: 0.5,
  submerged: 1,
});

/** The snapshot parts classification reads. */
export type ClassifiableGraph = Pick<GraphSnapshot, "intersections" | "roads">;

/** Map whose mutators throw, so an overlay cannot be altered after creation. */
class ImmutableMap<K, V> extends Map<K, V> {
  constructor(entries: Iterable<readonly [K, V]>) {
    super();
    for (const [key, value] of entries) {
      super.set(key, value);
    }
    Object.freeze(this);
  }

  override set(): never {
    throw new TypeError("Scenario overlay maps are immutable");
  }

  override delete(): never {
    throw new TypeError("Scenario overlay maps are immutable");
  }

  override clear(): never {
    throw new TypeError("Scenario overlay maps are immutable");
  }
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Severity at or above which an intersection with this exposure floods. */
export function nodeFloodThreshold(nodeExposure: number): number {
  // Exposure 0 never floods (see module comment).
  return nodeExposure <= 0 ? Number.POSITIVE_INFINITY : 100 * (1 - nodeExposure);
}

/** Severity at or above which a road with this exposure becomes `frontier`. */
export function roadFrontierThreshold(roadExposure: number): number {
  return roadExposure <= 0 ? Number.POSITIVE_INFINITY : 100 * (1 - roadExposure);
}

/** Severity at or above which a road with this exposure becomes `submerged`. */
export function roadSubmergedThreshold(roadExposure: number): number {
  return roadExposure <= 0 ? Number.POSITIVE_INFINITY : 100 * (1 - roadExposure / 2);
}

/** Largest audited `hwm_count`, or 0 when there are no intersections. */
export function maxHwmCountOf(intersections: ClassifiableGraph["intersections"]): number {
  let max = 0;
  for (const intersection of intersections) {
    if (intersection.hwm_count > max) {
      max = intersection.hwm_count;
    }
  }
  return max;
}

/** Scenario-scaled node exposure in [0, 1]. */
export function nodeExposureOf(
  isFlooded: boolean,
  hwmCount: number,
  maxHwmCount: number,
  nodeIntensity: number,
): number {
  const hwmRatio = maxHwmCount > 0 ? hwmCount / maxHwmCount : 0;
  const raw = Math.max(isFlooded ? 1 : 0, hwmRatio);
  return clamp(raw * nodeIntensity, 0, 1);
}

/** Scenario-scaled road exposure in [0, 1]. */
export function roadExposureOf(
  status: RoadStatus,
  fromNodeExposure: number,
  toNodeExposure: number,
  roadIntensity: number,
): number {
  const raw = Math.max(ROAD_STATUS_RISK[status], fromNodeExposure, toNodeExposure);
  return clamp(raw * roadIntensity, 0, 1);
}

/** Road status for a severity and road exposure (severity 0 is always dry). */
export function roadStatusAt(severity: number, roadExposure: number): RoadStatus {
  if (severity <= 0 || roadExposure <= 0) {
    return "dry";
  }
  if (severity >= roadSubmergedThreshold(roadExposure)) {
    return "submerged";
  }
  if (severity >= roadFrontierThreshold(roadExposure)) {
    return "frontier";
  }
  return "dry";
}

function assertValidInput(input: ScenarioInput, revision: number): void {
  if (!isValidSeverity(input.severity)) {
    throw new RangeError(
      `Scenario severity must be a finite number from ${SEVERITY_MIN} through ${SEVERITY_MAX}; received ${String(input.severity)}`,
    );
  }
  for (const [name, value] of [
    ["nodeIntensity", input.nodeIntensity],
    ["roadIntensity", input.roadIntensity],
  ] as const) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw new RangeError(`Scenario ${name} must be a positive finite number; received ${String(value)}`);
    }
  }
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new RangeError(`Scenario revision must be a non-negative safe integer; received ${String(revision)}`);
  }
}

function sortedAscending(values: number[]): number[] {
  return values.sort((a, b) => a - b);
}

/**
 * Classifies every intersection and road of `graph` for `input` and returns an
 * immutable overlay carrying `revision` and a frozen copy of `input`.
 *
 * Throws `RangeError` for a severity outside [0, 100] or non-finite, a
 * non-positive intensity, or an invalid revision. Callers that must keep the
 * last valid scenario (the scenario controller) validate before calling.
 */
export function classifyScenario(graph: ClassifiableGraph, input: ScenarioInput, revision: number): ScenarioOverlay {
  assertValidInput(input, revision);

  const frozenInput: Readonly<ScenarioInput> = Object.freeze({
    severity: input.severity === 0 ? 0 : input.severity, // normalizes -0
    presetId: input.presetId,
    nodeIntensity: input.nodeIntensity,
    roadIntensity: input.roadIntensity,
  });
  const { severity, nodeIntensity, roadIntensity } = frozenInput;
  const { intersections, roads } = graph;

  const nodeEntries: Array<readonly [IntersectionId, NodeState]> = new Array(intersections.length);
  const roadEntries: Array<readonly [number, RoadStatus]> = new Array(roads.length);
  const floodedIds: IntersectionId[] = [];
  const submergedOrdinals: number[] = [];

  if (severity === 0) {
    // Zero-severity boundary: all active, all dry, regardless of thresholds.
    for (let i = 0; i < intersections.length; i += 1) {
      nodeEntries[i] = [intersections[i]!.id, "active"];
    }
    for (let i = 0; i < roads.length; i += 1) {
      roadEntries[i] = [roads[i]!.ordinal, "dry"];
    }
  } else {
    const maxHwmCount = maxHwmCountOf(intersections);
    const exposureById = new Map<IntersectionId, number>();

    for (let i = 0; i < intersections.length; i += 1) {
      const node = intersections[i]!;
      const exposure = nodeExposureOf(node.is_flooded, node.hwm_count, maxHwmCount, nodeIntensity);
      exposureById.set(node.id, exposure);
      const flooded = exposure > 0 && severity >= nodeFloodThreshold(exposure);
      nodeEntries[i] = [node.id, flooded ? "flooded" : "active"];
      if (flooded) {
        floodedIds.push(node.id);
      }
    }

    for (let i = 0; i < roads.length; i += 1) {
      const road = roads[i]!;
      const roadExposure = roadExposureOf(
        road.status,
        exposureById.get(road.fromId) ?? 0,
        exposureById.get(road.toId) ?? 0,
        roadIntensity,
      );
      const status = roadStatusAt(severity, roadExposure);
      roadEntries[i] = [road.ordinal, status];
      if (status === "submerged") {
        submergedOrdinals.push(road.ordinal);
      }
    }
  }

  return Object.freeze({
    revision,
    input: frozenInput,
    nodeState: new ImmutableMap<IntersectionId, NodeState>(nodeEntries),
    roadState: new ImmutableMap<number, RoadStatus>(roadEntries),
    floodedIntersectionIds: Object.freeze(sortedAscending(floodedIds)),
    submergedRoadOrdinals: Object.freeze(sortedAscending(submergedOrdinals)),
  });
}

/**
 * Flood scenario plus stress closures, read together at calculation time.
 * `ScenarioOverlay.nodeState` and `roadState` are never altered by stress.
 */
export interface CompositeActivity {
  readonly scenario: ScenarioOverlay;
  readonly stress: StressOverlay;
}

/**
 * True when the intersection is neither flooded in the scenario nor disabled
 * by stress. Mirrors the existing connectivity rule: only an explicit
 * `flooded` state deactivates a node.
 */
export function isCompositeIntersectionActive(activity: CompositeActivity, id: IntersectionId): boolean {
  return activity.scenario.nodeState.get(id) !== "flooded" && !activity.stress.disabledIntersectionSet.has(id);
}

/**
 * True when the road is not `submerged` and both endpoints are composite-active
 * (so no road incident to a disabled intersection is ever active).
 */
export function isCompositeRoadActive(activity: CompositeActivity, road: RoadRecord): boolean {
  return (
    activity.scenario.roadState.get(road.ordinal) !== "submerged" &&
    isCompositeIntersectionActive(activity, road.fromId) &&
    isCompositeIntersectionActive(activity, road.toId)
  );
}

/**
 * Ascending, deduplicated ROAD ordinals incident to any disabled intersection.
 * A self-loop and parallel roads each contribute their own ordinal once.
 */
export function incidentRoadOrdinals(
  activity: CompositeActivity,
  indexes: Pick<GraphIndexes, "incidentRoadsByIntersection">,
): readonly number[] {
  const ordinals = new Set<number>();
  for (const id of activity.stress.disabledIntersectionIds) {
    const roads = indexes.incidentRoadsByIntersection.get(id);
    if (roads === undefined) continue;
    for (const road of roads) ordinals.add(road.ordinal);
  }
  return Object.freeze([...ordinals].sort((a, b) => a - b));
}