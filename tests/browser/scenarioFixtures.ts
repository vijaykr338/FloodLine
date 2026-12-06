/**
 * Node-side fixtures for the scenario browser tests (task 13.2).
 *
 * The browser test needs real audited intersection ids whose routing outcome is known for the
 * scenarios it drives. Hard-coded ids would silently rot when the graph asset changes, so this
 * module rebuilds the graph from `public/graph-compact.records.json` with the production pure
 * modules (snapshot, indexes, classification, routing, KPIs, diagnosis) and searches a fixed,
 * deterministic candidate sequence for:
 *
 * - `routePair`:     baseline and flood-safe routes both exist, and the flood-safe route is a
 *                    detour (longer than the baseline) under Helene Historic Peak and the custom scenario.
 * - `isolationPair`: both endpoints are active and a baseline route exists, but no flood-safe
 *                    route exists, under Helene Historic Peak, the custom scenario, and Extreme Surge.
 *
 * The same module computes the expected KPI and route values so the browser assertions compare
 * what the page shows against the production calculation for the same scenario.
 *
 * Only the browser test runner imports this file. It is Node-only (uses `fs`).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { computeActiveComponents } from "../../src/analysis/connectedComponents";
import { computeLiveKpis } from "../../src/analysis/fragmentationKpis";
import type { LiveKpis } from "../../src/analysis/fragmentationKpis";
import { diagnoseNoRoute, createRoutingEngine, isNoRouteResult } from "../../src/analysis/routingEngine";
import type { RouteResult } from "../../src/analysis/routingEngine";
import { formatDistance } from "../../src/analysis/dispatchTelemetry";
import type { GraphAssetRecords } from "../../src/data/graphAssetTypes";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import { buildGraphSnapshot } from "../../src/data/graphSnapshot";
import type { GraphIndexes, GraphSnapshot, IntersectionId } from "../../src/data/graphTypes";
import { classifyScenario } from "../../src/scenario/classifyScenario";
import { PRESET_DEFINITIONS, getPreset, scenarioInputForPreset } from "../../src/scenario/presetCatalog";
import type { ScenarioInput, ScenarioOverlay } from "../../src/scenario/scenarioTypes";

/** Severity the test sets after choosing Helene Historic Peak. Keeps Helene Historic Peak's node and road intensity. */
export const CUSTOM_SEVERITY = 80;

/** Scenario produced by selecting Helene Historic Peak and then changing severity to `CUSTOM_SEVERITY`. */
export const CUSTOM_INPUT: ScenarioInput = Object.freeze({
  severity: CUSTOM_SEVERITY,
  presetId: "custom",
  nodeIntensity: getPreset("helene-peak").nodeIntensity,
  roadIntensity: getPreset("helene-peak").roadIntensity,
}) as ScenarioInput;

export interface EndpointPair {
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
}

export interface ScenarioFixtures {
  readonly snapshot: GraphSnapshot;
  readonly indexes: GraphIndexes;
  readonly routePair: EndpointPair;
  readonly isolationPair: EndpointPair;
  /** Expected values for any scenario input, computed with the production modules. */
  expectedKpis(input: ScenarioInput): LiveKpis;
  /** Expected flood-safe route for a pair under a scenario input, or null for no route. */
  expectedFloodSafeRoute(pair: EndpointPair, input: ScenarioInput): RouteResult | null;
  expectedBaselineRoute(pair: EndpointPair, input: ScenarioInput): RouteResult | null;
  /** Expected isolation diagnosis facts for a pair, or null when no diagnosis applies. */
  expectedDiagnosis(
    pair: EndpointPair,
    input: ScenarioInput,
  ): { readonly reachableFromOriginCount: number; readonly blockingRoadCount: number } | null;
}

const RECORDS_PATH = resolve(process.cwd(), "public", "graph-compact.records.json");

/** Upper bound on candidate pairs examined; the search normally stops within the first few dozen. */
const MAX_CANDIDATES = 4_000;

function overlayFor(snapshot: GraphSnapshot, input: ScenarioInput, revision = 1): ScenarioOverlay {
  return classifyScenario(snapshot, input, revision);
}

/** Deterministic pseudo-random sequence (LCG), so the chosen pair never depends on run order. */
function* candidatePairs(ids: readonly IntersectionId[]): Generator<EndpointPair> {
  let seed = 20_240_611;
  const next = (): number => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed;
  };
  for (let n = 0; n < MAX_CANDIDATES; n += 1) {
    const originId = ids[next() % ids.length] as IntersectionId;
    const destinationId = ids[next() % ids.length] as IntersectionId;
    if (originId !== destinationId) yield { originId, destinationId };
  }
}

let cached: ScenarioFixtures | null = null;

/** Builds (once per process) the graph, the expected-value helpers, and the endpoint pairs. */
export function loadScenarioFixtures(): ScenarioFixtures {
  if (cached !== null) return cached;

  const records = JSON.parse(readFileSync(RECORDS_PATH, "utf8")) as GraphAssetRecords;
  const built = buildGraphSnapshot(records);
  if (!built.ok) {
    throw new Error(`graph-compact.records.json failed snapshot validation (${built.report.totalIssueCount} issues)`);
  }
  const { snapshot } = built;
  const indexes = buildGraphIndexes(snapshot);

  const hurricane = PRESET_DEFINITIONS.find((preset) => preset.id === "extreme-surge");
  if (hurricane === undefined) throw new Error("Extreme Surge preset is missing from the catalog");
  const hurricaneInput: ScenarioInput = {
    severity: hurricane.severity,
    presetId: hurricane.id,
    nodeIntensity: hurricane.nodeIntensity,
    roadIntensity: hurricane.roadIntensity,
  };

  const majorOverlay = overlayFor(snapshot, scenarioInputForPreset("helene-peak"));
  const customOverlay = overlayFor(snapshot, CUSTOM_INPUT);
  const hurricaneOverlay = overlayFor(snapshot, hurricaneInput);
  const routing = createRoutingEngine(indexes);

  const ids = snapshot.intersections.map((node) => node.id);
  let routePair: EndpointPair | null = null;
  let isolationPair: EndpointPair | null = null;

  for (const pair of candidatePairs(ids)) {
    if (routePair !== null && isolationPair !== null) break;
    // Both endpoints must be active in every scenario the tests drive, so a failure is a real
    // routing outcome rather than a flooded endpoint.
    const active = [majorOverlay, customOverlay, hurricaneOverlay].every(
      (overlay) => overlay.nodeState.get(pair.originId) === "active" && overlay.nodeState.get(pair.destinationId) === "active",
    );
    if (!active) continue;
    const major = routing.computeRoutes({ ...pair, scenario: majorOverlay });
    const custom = routing.computeRoutes({ ...pair, scenario: customOverlay });
    if (isNoRouteResult(major.baseline) || isNoRouteResult(custom.baseline)) continue;

    if (routePair === null) {
      if (
        !isNoRouteResult(major.floodSafe) &&
        !isNoRouteResult(custom.floodSafe) &&
        major.floodSafe.totalDistanceM > major.baseline.totalDistanceM + 1 &&
        custom.floodSafe.totalDistanceM > custom.baseline.totalDistanceM + 1
      ) {
        routePair = pair;
        continue;
      }
    }
    if (isolationPair === null && isNoRouteResult(major.floodSafe) && isNoRouteResult(custom.floodSafe)) {
      const severe = routing.computeRoutes({ ...pair, scenario: hurricaneOverlay });
      if (isNoRouteResult(severe.floodSafe) && severe.floodSafe.reason === "no-route") isolationPair = pair;
    }
  }

  if (routePair === null || isolationPair === null) {
    throw new Error(
      `Could not find deterministic endpoint pairs in ${MAX_CANDIDATES} candidates ` +
        `(route pair: ${String(routePair !== null)}, isolation pair: ${String(isolationPair !== null)}). ` +
        "The graph asset or scenario catalog changed; adjust CUSTOM_SEVERITY or MAX_CANDIDATES.",
    );
  }

  const route = (kind: "baseline" | "floodSafe", pair: EndpointPair, input: ScenarioInput): RouteResult | null => {
    const outcome = createRoutingEngine(indexes).computeRoutes({ ...pair, scenario: overlayFor(snapshot, input) })[kind];
    return isNoRouteResult(outcome) ? null : outcome;
  };

  cached = {
    snapshot,
    indexes,
    routePair,
    isolationPair,
    expectedKpis(input) {
      const overlay = overlayFor(snapshot, input);
      const result = computeLiveKpis(snapshot, overlay, computeActiveComponents(snapshot, overlay));
      if (result.status !== "available") throw new Error(`KPIs unavailable for fixture scenario: ${result.reason}`);
      return result.value;
    },
    expectedFloodSafeRoute: (pair, input) => route("floodSafe", pair, input),
    expectedBaselineRoute: (pair, input) => route("baseline", pair, input),
    expectedDiagnosis(pair, input) {
      const overlay = overlayFor(snapshot, input);
      const outcome = createRoutingEngine(indexes).computeRoutes({ ...pair, scenario: overlay }).floodSafe;
      const diagnosis = diagnoseNoRoute(snapshot, indexes, overlay, outcome);
      return diagnosis === null
        ? null
        : { reachableFromOriginCount: diagnosis.reachableFromOriginCount, blockingRoadCount: diagnosis.blockingRoads.length };
    },
  };
  return cached;
}

export { formatDistance };
