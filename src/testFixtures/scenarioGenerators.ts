/**
 * fast-check generators for scenario inputs: valid severities and parameters,
 * ordered severity pairs, invalid severities, and combined graph + scenario +
 * endpoint cases.
 *
 * Scenario types, the severity range, and the preset parameter table come
 * from `src/scenario/scenarioTypes.ts` and `presetCatalog.ts`; the names
 * below are re-exported so existing imports keep working.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import * as fc from "fast-check";

import { PRESET_IDS, PRESET_PARAMETERS } from "../scenario/presetCatalog";
import { isValidSeverity, SEVERITY_MAX, SEVERITY_MIN } from "../scenario/scenarioTypes";
import { classifyScenario } from "../scenario/classifyScenario";
import type { PresetId, ScenarioInput, ScenarioOverlay } from "../scenario/scenarioTypes";
import type { GraphSnapshot, IntersectionId } from "../data/graphTypes";
import type { GraphFixtureOptions, GraphWithEndpoints, MultigraphFixtureOptions } from "./graphGenerators";
import {
  FLOODLINE_FIXTURE_LIMITS,
  absentIntersectionId,
  graphWithEndpointsArbitrary,
  invalidIntersectionIdArbitrary,
  multigraphSnapshotArbitrary,
  withInvalidCoordinates,
} from "./graphGenerators";

export type { PresetId, ScenarioInput };
export { isValidSeverity, PRESET_IDS, SEVERITY_MAX, SEVERITY_MIN };

/** Preset parameters from the design.md preset table (the production catalog values). */
export const FIXTURE_PRESET_PARAMETERS = PRESET_PARAMETERS;

// ---------------------------------------------------------------------------
// Severities
// ---------------------------------------------------------------------------

/** Boundary and preset severities that tests should always reach. */
const NOTABLE_SEVERITIES = [0, 1, 35, 50, 65, 85, 99, 99.999, 100] as const;

/** Severity in [0, 100]: boundaries and presets, integers, and arbitrary fractions. */
export const validSeverityArbitrary: fc.Arbitrary<number> = fc.oneof(
  { weight: 2, arbitrary: fc.constantFrom(...NOTABLE_SEVERITIES) },
  { weight: 4, arbitrary: fc.integer({ min: SEVERITY_MIN, max: SEVERITY_MAX }) },
  {
    weight: 3,
    arbitrary: fc
      .double({ min: SEVERITY_MIN, max: SEVERITY_MAX, noNaN: true, noDefaultInfinity: true })
      // Normalizes -0 to 0 (the control cannot distinguish them).
      .map((value) => Math.abs(value)),
  },
);

/** Severity outside [0, 100]: negative, above 100, NaN, or +/-Infinity. */
export const invalidSeverityArbitrary: fc.Arbitrary<number> = fc.oneof(
  { weight: 1, arbitrary: fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY) },
  { weight: 1, arbitrary: fc.constantFrom(-1, -0.000001, 100.000001, 101, -Number.MAX_VALUE, Number.MAX_VALUE) },
  {
    weight: 2,
    // Strictly negative; the upper bound avoids -0, which is a valid zero.
    arbitrary: fc.double({ min: -1e9, max: -Number.MIN_VALUE, noNaN: true, noDefaultInfinity: true }),
  },
  {
    weight: 2,
    arbitrary: fc.double({
      min: SEVERITY_MAX,
      minExcluded: true,
      max: 1e9,
      noNaN: true,
      noDefaultInfinity: true,
    }),
  },
);

/** Preset-style intensity: the catalog values or any positive number in [0.25, 3]. */
export const intensityArbitrary: fc.Arbitrary<number> = fc.oneof(
  { weight: 2, arbitrary: fc.constantFrom(1.0, 1.15, 1.2, 1.35, 1.4, 1.55, 1.65) },
  {
    weight: 3,
    arbitrary: fc.double({ min: 0.25, max: 3, noNaN: true, noDefaultInfinity: true }),
  },
);

export const presetIdArbitrary: fc.Arbitrary<PresetId> = fc.constantFrom(...PRESET_IDS);

// ---------------------------------------------------------------------------
// Scenario inputs
// ---------------------------------------------------------------------------

/** Input exactly as produced by selecting a catalog preset. */
export const presetScenarioInputArbitrary: fc.Arbitrary<ScenarioInput> = presetIdArbitrary.map(
  (presetId) => ({ presetId, ...FIXTURE_PRESET_PARAMETERS[presetId] }),
);

/** User-controlled input: any valid severity and intensities, marked `custom`. */
export const customScenarioInputArbitrary: fc.Arbitrary<ScenarioInput> = fc.record({
  severity: validSeverityArbitrary,
  presetId: fc.constant("custom" as const),
  nodeIntensity: intensityArbitrary,
  roadIntensity: intensityArbitrary,
});

/** Any valid scenario: a catalog preset or a custom configuration. */
export const validScenarioInputArbitrary: fc.Arbitrary<ScenarioInput> = fc.oneof(
  { weight: 1, arbitrary: presetScenarioInputArbitrary },
  { weight: 2, arbitrary: customScenarioInputArbitrary },
);

/** Valid parameters at severity 0 (the zero-severity boundary, Property 3). */
export const zeroSeverityScenarioInputArbitrary: fc.Arbitrary<ScenarioInput> = fc.oneof(
  { weight: 1, arbitrary: fc.constant<ScenarioInput>({ presetId: "clear-conditions", ...FIXTURE_PRESET_PARAMETERS["clear-conditions"] }) },
  {
    weight: 2,
    arbitrary: fc.record({
      severity: fc.constant(0),
      presetId: fc.constant("custom" as const),
      nodeIntensity: intensityArbitrary,
      roadIntensity: intensityArbitrary,
    }),
  },
);

/** A valid scenario with its severity replaced by an invalid one. */
export const invalidScenarioInputArbitrary: fc.Arbitrary<ScenarioInput> = fc
  .tuple(validScenarioInputArbitrary, invalidSeverityArbitrary)
  .map(([input, severity]) => ({ ...input, severity }));

export interface SeverityPair {
  /** Severity A <= B, with identical presetId and intensities. */
  readonly lower: ScenarioInput;
  readonly higher: ScenarioInput;
}

/** Two otherwise identical custom inputs with `lower.severity <= higher.severity` (Property 2). */
export const severityPairArbitrary: fc.Arbitrary<SeverityPair> = fc
  .tuple(
    validSeverityArbitrary,
    validSeverityArbitrary,
    intensityArbitrary,
    intensityArbitrary,
    fc.boolean(),
  )
  .map(([a, b, nodeIntensity, roadIntensity, equal]) => {
    const low = Math.min(a, b);
    const high = equal ? low : Math.max(a, b);
    const base = { presetId: "custom" as const, nodeIntensity, roadIntensity };
    return { lower: { ...base, severity: low }, higher: { ...base, severity: high } };
  });

export interface InvalidInputCase {
  /** The last valid scenario state. */
  readonly validInput: ScenarioInput;
  /** Rejected severity, outside [0, 100] (Property 9). */
  readonly invalidSeverity: number;
}

export const invalidInputCaseArbitrary: fc.Arbitrary<InvalidInputCase> = fc
  .tuple(validScenarioInputArbitrary, invalidSeverityArbitrary)
  .map(([validInput, invalidSeverity]) => ({ validInput, invalidSeverity }));

// ---------------------------------------------------------------------------
// Combined cases
// ---------------------------------------------------------------------------

export interface ScenarioCase extends GraphWithEndpoints {
  readonly scenario: ScenarioInput;
}

/** Bounded graph, two of its intersection ids, and a valid scenario. */
export function scenarioCaseArbitrary(options: GraphFixtureOptions = {}): fc.Arbitrary<ScenarioCase> {
  return fc
    .tuple(graphWithEndpointsArbitrary(options), validScenarioInputArbitrary)
    .map(([fixture, scenario]) => ({ ...fixture, scenario }));
}

export interface ScenarioSequenceCase {
  readonly graph: GraphWithEndpoints["graph"];
  /** A prior valid state followed by `Clear Conditions` (Property 8). */
  readonly prior: ScenarioInput;
}

/** Graph and a prior valid scenario state, for reset-idempotence tests. */
export function priorScenarioCaseArbitrary(
  options: GraphFixtureOptions = {},
): fc.Arbitrary<ScenarioSequenceCase> {
  return fc
    .tuple(graphWithEndpointsArbitrary(options), validScenarioInputArbitrary)
    .map(([{ graph }, prior]) => ({ graph, prior }));
}

// ===========================================================================
// FloodLine stress-testing fixtures (floodline-stress-testing, task 1.2)
//
// The stress overlay type does not exist yet, so disabled intersections are
// plain ascending, duplicate-free id arrays here.
// ===========================================================================

/** Revision used for the scenario overlay classified inside fixture cases. */
export const FIXTURE_SCENARIO_REVISION = 1;

export type EndpointKind = "ordinary" | "same" | "disabled" | "flooded" | "unknown";

export interface StressFixtureOptions extends MultigraphFixtureOptions {
  /** Default true: a random subset of intersections gets a missing, non-finite, or out-of-range coordinate. */
  readonly invalidCoordinates?: boolean;
}

export interface StressFixtureCase {
  /** Multigraph, possibly with invalid coordinates (`invalidCoordinateIds`). */
  readonly graph: GraphSnapshot;
  readonly invalidCoordinateIds: readonly IntersectionId[];
  readonly scenario: ScenarioInput;
  readonly scenarioRevision: number;
  readonly overlay: ScenarioOverlay;
  /** Ascending and duplicate-free. A mix of flooded and active intersections. */
  readonly disabledIds: readonly IntersectionId[];
  /** Disabled and flooded at once: counted once, not twice. */
  readonly floodedAndDisabledIds: readonly IntersectionId[];
  /** Flooded by the scenario and not disabled. */
  readonly floodedOnlyIds: readonly IntersectionId[];
  /** Disabled and not flooded. */
  readonly disabledOnlyIds: readonly IntersectionId[];
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
  /** What the endpoints actually are; see `describeEndpointKind`. */
  readonly endpointKind: EndpointKind;
}

const ascending = (values: Iterable<number>): number[] => [...values].sort((a, b) => a - b);

/**
 * Actual endpoint category, highest priority first: `unknown` (an endpoint is
 * not in the graph), `same` (origin equals destination), `disabled`, `flooded`,
 * else `ordinary`.
 */
export function describeEndpointKind(
  graph: GraphSnapshot,
  overlay: ScenarioOverlay,
  disabledIds: readonly IntersectionId[],
  originId: IntersectionId,
  destinationId: IntersectionId,
): EndpointKind {
  const known = new Set(graph.intersections.map((node) => node.id));
  if (!known.has(originId) || !known.has(destinationId)) return "unknown";
  if (originId === destinationId) return "same";
  const disabled = new Set(disabledIds);
  if (disabled.has(originId) || disabled.has(destinationId)) return "disabled";
  if (overlay.nodeState.get(originId) === "flooded" || overlay.nodeState.get(destinationId) === "flooded") {
    return "flooded";
  }
  return "ordinary";
}

const endpointStrategyArb = fc.constantFrom<EndpointKind>("ordinary", "same", "disabled", "flooded", "unknown");

/**
 * Bounded multigraph, valid scenario, and a disabled set that deliberately
 * overlaps flooded intersections, plus endpoints that cover same, disabled,
 * flooded, and unknown cases. With `invalidCoordinates` (default) some
 * intersections also lack renderable coordinates, which must not change
 * analysis. Needs at least one intersection.
 */
export function stressFixtureCaseArbitrary(options: StressFixtureOptions = {}): fc.Arbitrary<StressFixtureCase> {
  const source: fc.Arbitrary<{ graph: GraphSnapshot; invalidCoordinateIds: readonly IntersectionId[] }> =
    options.invalidCoordinates === false
      ? multigraphSnapshotArbitrary(options).map((graph) => ({ graph, invalidCoordinateIds: [] }))
      : withInvalidCoordinates(multigraphSnapshotArbitrary(options)).map((result) => ({
          graph: result.snapshot,
          invalidCoordinateIds: ascending(result.invalidIntersectionIds),
        }));

  return fc.tuple(source, validScenarioInputArbitrary).chain(([{ graph, invalidCoordinateIds }, scenario]) => {
    const overlay = classifyScenario(graph, scenario, FIXTURE_SCENARIO_REVISION);
    const allIds = ascending(graph.intersections.map((node) => node.id));
    const floodedIds = [...overlay.floodedIntersectionIds];
    const activeIds = allIds.filter((id) => overlay.nodeState.get(id) !== "flooded");
    return fc
      .record({
        floodedPick: fc.subarray(floodedIds),
        activePick: fc.subarray(activeIds),
        strategy: endpointStrategyArb,
        aRaw: fc.nat(10_000),
        bRaw: fc.nat(10_000),
        swap: fc.boolean(),
      })
      .map(({ floodedPick, activePick, strategy, aRaw, bRaw, swap }): StressFixtureCase => {
        const disabledIds = ascending([...floodedPick, ...activePick]);
        const disabledSet = new Set(disabledIds);
        const pick = (pool: readonly IntersectionId[], raw: number): IntersectionId =>
          (pool.length === 0 ? allIds : pool)[raw % (pool.length === 0 ? allIds.length : pool.length)] as IntersectionId;

        let first: IntersectionId;
        let second: IntersectionId;
        if (strategy === "same") {
          first = second = pick(allIds, aRaw);
        } else if (strategy === "disabled") {
          first = pick(disabledIds, aRaw);
          second = pick(allIds, bRaw);
        } else if (strategy === "flooded") {
          first = pick(floodedIds, aRaw);
          second = pick(allIds, bRaw);
        } else if (strategy === "unknown") {
          first = absentIntersectionId(allIds);
          second = pick(allIds, bRaw);
        } else {
          first = pick(allIds, aRaw);
          second = pick(allIds, bRaw);
        }
        const originId = swap ? second : first;
        const destinationId = swap ? first : second;
        return {
          graph,
          invalidCoordinateIds,
          scenario,
          scenarioRevision: FIXTURE_SCENARIO_REVISION,
          overlay,
          disabledIds,
          floodedAndDisabledIds: floodedIds.filter((id) => disabledSet.has(id)),
          floodedOnlyIds: floodedIds.filter((id) => !disabledSet.has(id)),
          disabledOnlyIds: disabledIds.filter((id) => overlay.nodeState.get(id) !== "flooded"),
          originId,
          destinationId,
          endpointKind: describeEndpointKind(graph, overlay, disabledIds, originId, destinationId),
        };
      });
  });
}

/** `stressFixtureCaseArbitrary` with every coordinate valid. */
export function disabledOverlapCaseArbitrary(
  options: MultigraphFixtureOptions = {},
): fc.Arbitrary<StressFixtureCase> {
  return stressFixtureCaseArbitrary({ ...options, invalidCoordinates: false });
}

// ---------------------------------------------------------------------------
// Stress operations
// ---------------------------------------------------------------------------

export type StressOperationKind = "disable" | "restore";
export type StressIdKind = "known" | "unknown" | "invalid";

export interface StressOperationFixture {
  readonly operation: StressOperationKind;
  /** `known`: in `ids`. `unknown`: a valid safe id not in `ids`. `invalid`: not a safe positive integer. */
  readonly idKind: StressIdKind;
  readonly id: unknown;
}

/** One disable or restore request over `ids` (must be non-empty), with known, unknown, or invalid ids. */
export function stressOperationArbitrary(ids: readonly IntersectionId[]): fc.Arbitrary<StressOperationFixture> {
  const known: fc.Arbitrary<{ idKind: StressIdKind; id: unknown }> =
    ids.length === 0
      ? fc.constant({ idKind: "unknown" as const, id: absentIntersectionId(ids) })
      : fc.constantFrom(...ids).map((id) => ({ idKind: "known" as const, id }));
  return fc
    .record({
      operation: fc.constantFrom<StressOperationKind>("disable", "restore"),
      target: fc.oneof(
        { weight: 6, arbitrary: known },
        { weight: 2, arbitrary: fc.constant({ idKind: "unknown" as const, id: absentIntersectionId(ids) }) },
        {
          weight: 2,
          arbitrary: invalidIntersectionIdArbitrary.map((id) => ({ idKind: "invalid" as const, id })),
        },
      ),
    })
    .map(({ operation, target }) => ({ operation, idKind: target.idKind, id: target.id }));
}

// ---------------------------------------------------------------------------
// Superseded analysis requests
// ---------------------------------------------------------------------------

export interface AnalysisRequestFixture {
  readonly token: number;
  readonly scenarioRevision: number;
  readonly stressRevision: number;
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
}

/** What makes the newer request supersede the older one (besides a larger token). */
export type SupersessionDifference =
  | "token-only"
  | "scenarioRevision"
  | "stressRevision"
  | "origin"
  | "destination";

export interface SupersededRequestCase {
  readonly graph: GraphSnapshot;
  /** Issued first, superseded by `newer`. */
  readonly older: AnalysisRequestFixture;
  /** `newer.token > older.token`; differs from `older` in exactly `difference`. */
  readonly newer: AnalysisRequestFixture;
  readonly difference: SupersessionDifference;
  /** The order in which the two analyses finish. */
  readonly completionOrder: "older-first" | "newer-first";
}

/** `scenario:stress:origin:destination`, the freshness key without the request token. */
export function requestFreshnessKey(request: AnalysisRequestFixture): string {
  return `${request.scenarioRevision}:${request.stressRevision}:${request.originId}:${request.destinationId}`;
}

/**
 * Pair of requests over a graph with at least two intersections where the
 * newer one has a larger token and differs in one freshness field (or in the
 * token alone). Both completion orders occur.
 */
export function supersededRequestCaseArbitrary(
  options: MultigraphFixtureOptions = {},
): fc.Arbitrary<SupersededRequestCase> {
  return multigraphSnapshotArbitrary({
    ...options,
    minIntersections: Math.max(2, options.minIntersections ?? 2),
    maxIntersections: Math.max(2, options.maxIntersections ?? FLOODLINE_FIXTURE_LIMITS.maxIntersections),
  }).chain(
    (graph) => {
      const ids = graph.intersections.map((node) => node.id);
      return fc
        .record({
          difference: fc.constantFrom<SupersessionDifference>(
            "token-only",
            "scenarioRevision",
            "stressRevision",
            "origin",
            "destination",
          ),
          token: fc.integer({ min: 1, max: 1_000 }),
          tokenStep: fc.integer({ min: 1, max: 5 }),
          scenarioRevision: fc.integer({ min: 0, max: 1_000 }),
          stressRevision: fc.integer({ min: 0, max: 1_000 }),
          revisionStep: fc.integer({ min: 1, max: 5 }),
          originRaw: fc.nat(10_000),
          destinationRaw: fc.nat(10_000),
          shiftRaw: fc.integer({ min: 1, max: 10_000 }),
          completionOrder: fc.constantFrom<SupersededRequestCase["completionOrder"]>("older-first", "newer-first"),
        })
        .map((raw): SupersededRequestCase => {
          const older: AnalysisRequestFixture = {
            token: raw.token,
            scenarioRevision: raw.scenarioRevision,
            stressRevision: raw.stressRevision,
            originId: ids[raw.originRaw % ids.length] as IntersectionId,
            destinationId: ids[raw.destinationRaw % ids.length] as IntersectionId,
          };
          // A different id: shift by 1..n-1 positions, which never wraps onto the original.
          const otherThan = (current: IntersectionId): IntersectionId => {
            const index = ids.indexOf(current);
            return ids[(index + 1 + (raw.shiftRaw % (ids.length - 1))) % ids.length] as IntersectionId;
          };
          const newer: AnalysisRequestFixture = {
            token: older.token + raw.tokenStep,
            scenarioRevision:
              raw.difference === "scenarioRevision" ? older.scenarioRevision + raw.revisionStep : older.scenarioRevision,
            stressRevision:
              raw.difference === "stressRevision" ? older.stressRevision + raw.revisionStep : older.stressRevision,
            originId: raw.difference === "origin" ? otherThan(older.originId) : older.originId,
            destinationId:
              raw.difference === "destination" ? otherThan(older.destinationId) : older.destinationId,
          };
          return { graph, older, newer, difference: raw.difference, completionOrder: raw.completionOrder };
        });
    },
  );
}
