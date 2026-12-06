/**
 * Property 1: Stress mutations preserve immutable inputs
 * (floodline-stress-testing, task 2.3).
 *
 * For any valid graph snapshot, scenario overlay, stress overlay, and
 * candidate closure, applying the closure or evaluating its route impact
 * leaves the graph snapshot, the scenario overlay, and the original stress
 * overlay unchanged in value and in identity.
 *
 * Coverage in this task
 * - Closures: random disable / restore / restore-all sequences (known,
 *   unknown, and invalid IDs) through `createStressController`.
 * - Route-impact probes: stress-aware routing (task 3.1) and the route-impact
 *   module (task 4.2) do not exist yet, so a probe is built from the current
 *   API: `shortestPath` over a temporary blocked-node predicate layered on the
 *   composite road predicate, plus `createRoutingEngine().computeRoutes`,
 *   `computeActiveComponents`, and the composite predicates / incident-road
 *   projection from `classifyScenario`.
 * - Left for later tasks: re-running this property against the stress-aware
 *   routing engine (3.1), `chokepointDiscovery` (4.1), and `routeImpact` (4.2)
 *   once they accept the stress overlay.
 *
 * "Unchanged" is checked two ways: a value copy of each input taken before
 * the operation (Maps, Sets, arrays, and objects are copied structurally), and
 * a reference manifest (every reachable object, in traversal order) compared
 * with `Object.is`, so a replaced container or element is detected even when
 * its contents are equal.
 *
 * **Validates: Requirements 4.1, 4.2, 7.1, 14.5, 17.5, 17.6**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { computeActiveComponents } from "../../src/analysis/connectedComponents";
import { createRoutingEngine } from "../../src/analysis/routingEngine";
import { shortestPath } from "../../src/analysis/shortestPath";
import type { RoadFilter } from "../../src/analysis/shortestPath";
import { buildGraphIndexes } from "../../src/data/graphIndexes";
import type { GraphIndexes, GraphSnapshot, IntersectionId } from "../../src/data/graphTypes";
import {
  incidentRoadOrdinals,
  isCompositeIntersectionActive,
  isCompositeRoadActive,
} from "../../src/scenario/classifyScenario";
import type { CompositeActivity } from "../../src/scenario/classifyScenario";
import { createInitialStressOverlay, createStressController } from "../../src/scenario/stressController";
import type { ScenarioOverlay, StressOverlay, StressTransition } from "../../src/scenario/scenarioTypes";
import { stressFixtureCaseArbitrary, stressOperationArbitrary } from "../../src/testFixtures/scenarioGenerators";
import type { StressFixtureCase, StressOperationFixture } from "../../src/testFixtures/scenarioGenerators";
import { deepEqualStructural, floodlinePropertyComment, floodlinePropertyConfig } from "./propertyTestHelpers";

// ---------------------------------------------------------------------------
// Value and identity capture
// ---------------------------------------------------------------------------

/** Plain-data copy: Map -> entries, Set -> values, arrays and objects copied recursively. */
function valueCopy(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return "[cycle]";
  seen.add(value);
  let copy: unknown;
  if (value instanceof Map) {
    copy = { map: [...value.entries()].map(([k, v]) => [valueCopy(k, seen), valueCopy(v, seen)]) };
  } else if (value instanceof Set) {
    copy = { set: [...value.values()].map((v) => valueCopy(v, seen)) };
  } else if (Array.isArray(value)) {
    copy = value.map((item) => valueCopy(item, seen));
  } else {
    copy = Object.fromEntries(
      Object.keys(value).map((key) => [key, valueCopy((value as Record<string, unknown>)[key], seen)]),
    );
  }
  seen.delete(value);
  return copy;
}

/** Every object reachable from `root`, in a fixed depth-first order (iterative). */
function referenceManifest(root: object): object[] {
  const manifest: object[] = [];
  const visited = new Set<object>();
  const stack: object[] = [root];
  while (stack.length > 0) {
    const current = stack.pop() as object;
    if (visited.has(current)) continue;
    visited.add(current);
    manifest.push(current);
    const children: unknown[] = [];
    if (current instanceof Map) {
      for (const [k, v] of current) children.push(k, v);
    } else if (current instanceof Set) {
      children.push(...current);
    } else {
      for (const key of Object.keys(current)) children.push((current as Record<string, unknown>)[key]);
    }
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (typeof child === "object" && child !== null) stack.push(child);
    }
  }
  return manifest;
}

interface Capture {
  readonly label: string;
  readonly root: object;
  readonly values: unknown;
  readonly references: readonly object[];
}

function capture(label: string, root: object): Capture {
  return { label, root, values: valueCopy(root), references: referenceManifest(root) };
}

/** Describes the first difference between the captured state and the current state, or null. */
function firstChange(before: Capture): string | null {
  const references = referenceManifest(before.root);
  if (references.length !== before.references.length) {
    return `${before.label}: reachable object count ${before.references.length} -> ${references.length}`;
  }
  for (let index = 0; index < references.length; index += 1) {
    if (!Object.is(references[index], before.references[index])) {
      return `${before.label}: object identity at manifest position ${index} changed`;
    }
  }
  if (!deepEqualStructural(valueCopy(before.root), before.values)) {
    return `${before.label}: values changed`;
  }
  return null;
}

function expectUnchanged(before: Capture): void {
  expect(firstChange(before)).toBeNull();
}

// ---------------------------------------------------------------------------
// Probes built from the current API
// ---------------------------------------------------------------------------

/**
 * Route-impact probe for one candidate closure: the composite road predicate
 * plus a temporary blocked node. Nothing is written to the graph or overlays.
 */
function probeRouteImpact(
  indexes: GraphIndexes,
  activity: CompositeActivity,
  originId: IntersectionId,
  destinationId: IntersectionId,
  blockedId: IntersectionId,
): void {
  const roadFilter: RoadFilter = (road) =>
    isCompositeRoadActive(activity, road) && road.fromId !== blockedId && road.toId !== blockedId;
  shortestPath(indexes, originId, destinationId, { roadFilter });
}

/** Reads every stress-relevant view of the inputs: predicates, projection, components, routes. */
function readAll(
  graph: GraphSnapshot,
  indexes: GraphIndexes,
  scenario: ScenarioOverlay,
  stress: StressOverlay,
  originId: IntersectionId,
  destinationId: IntersectionId,
  probeIds: readonly IntersectionId[],
): void {
  const activity: CompositeActivity = { scenario, stress };
  for (const node of graph.intersections) isCompositeIntersectionActive(activity, node.id);
  for (const road of graph.roads) isCompositeRoadActive(activity, road);
  incidentRoadOrdinals(activity, indexes);
  computeActiveComponents(graph, scenario);
  createRoutingEngine(indexes).computeRoutes({ originId, destinationId, scenario });
  for (const blockedId of probeIds) probeRouteImpact(indexes, activity, originId, destinationId, blockedId);
}

// ---------------------------------------------------------------------------
// Property
// ---------------------------------------------------------------------------

interface ClosureCase {
  readonly fixture: StressFixtureCase;
  readonly operations: readonly StressOperationFixture[];
}

const closureCaseArbitrary: fc.Arbitrary<ClosureCase> = stressFixtureCaseArbitrary().chain((fixture) => {
  const ids = fixture.graph.intersections.map((node) => node.id);
  return fc
    .array(stressOperationArbitrary(ids), { minLength: 1, maxLength: 8 })
    .map((operations) => ({ fixture, operations }));
});

function applyOperation(
  controller: ReturnType<typeof createStressController>,
  overlay: StressOverlay,
  operation: StressOperationFixture,
): StressTransition {
  return operation.operation === "disable"
    ? controller.disable(overlay, operation.id)
    : controller.restore(overlay, operation.id);
}

describe("Property 1: Stress mutations preserve immutable inputs", () => {
  it("closures and route-impact probes leave the graph, scenario overlay, and prior stress overlays unchanged", () => {
    // Feature: floodline-stress-testing, Property 1: Stress mutations preserve immutable inputs
    expect(floodlinePropertyComment(1)).toContain("Property 1: Stress mutations preserve immutable inputs");
    fc.assert(
      fc.property(closureCaseArbitrary, ({ fixture, operations }) => {
        const { graph, overlay: scenario, originId, destinationId } = fixture;

        // Capture before anything (including index construction) touches the inputs.
        const graphBefore = capture("graph snapshot", graph);
        const scenarioBefore = capture("scenario overlay", scenario);
        const indexes = buildGraphIndexes(graph);
        const indexesBefore = capture("graph indexes", indexes);
        const controller = createStressController(indexes);

        // Every stress overlay produced so far, each with the capture taken when it was produced.
        const history: { overlay: StressOverlay; before: Capture }[] = [];
        const remember = (overlay: StressOverlay): void => {
          history.push({ overlay, before: capture(`stress overlay r${overlay.revision}`, overlay) });
        };

        let current = createInitialStressOverlay();
        remember(current);

        // Valid closures taken from the fixture (a mix of flooded and active intersections).
        for (const id of fixture.disabledIds) {
          const prior = capture("input stress overlay", current);
          const transition = controller.disable(current, id);
          expect(transition.status).toBe("applied");
          expectUnchanged(prior);
          expect(transition.overlay).not.toBe(current);
          current = transition.overlay;
          remember(current);
        }

        const probeIds = [...new Set([...fixture.disabledIds.slice(0, 3), originId, destinationId])];

        for (const operation of operations) {
          const input = current;
          const inputBefore = capture("input stress overlay", input);
          const transition = applyOperation(controller, input, operation);

          // The input overlay is untouched and identity is preserved on no-ops.
          expectUnchanged(inputBefore);
          if (transition.status === "applied") {
            expect(transition.overlay).not.toBe(input);
            expect(transition.overlay.revision).toBe(input.revision + 1);
            remember(transition.overlay);
          } else {
            expect(transition.overlay).toBe(input);
          }
          current = transition.overlay;

          // Route-impact probes and composite reads against the new and the original overlay.
          const candidateIds = operation.idKind === "known" ? [operation.id as IntersectionId] : [];
          readAll(graph, indexes, scenario, current, originId, destinationId, [...probeIds, ...candidateIds]);
          readAll(graph, indexes, scenario, input, originId, destinationId, probeIds);
        }

        // Restore-all is also a valid closure operation and must not touch its input.
        const beforeRestoreAll = capture("input stress overlay", current);
        const restored = controller.restoreAll(current);
        expectUnchanged(beforeRestoreAll);
        if (restored.status === "applied") {
          expect(restored.overlay).not.toBe(current);
          remember(restored.overlay);
        } else {
          expect(restored.overlay).toBe(current);
        }

        // Nothing produced along the way altered any input, prior overlay, or its identity.
        expectUnchanged(graphBefore);
        expectUnchanged(scenarioBefore);
        expectUnchanged(indexesBefore);
        for (const entry of history) {
          expectUnchanged(entry.before);
          expect(Object.isFrozen(entry.overlay)).toBe(true);
          expect(Object.isFrozen(entry.overlay.disabledIntersectionIds)).toBe(true);
          expect(() => (entry.overlay.disabledIntersectionSet as Set<number>).add(0)).toThrow(TypeError);
        }
        expect(fixture.overlay).toBe(scenario);
      }),
      floodlinePropertyConfig(1),
    );
  });

  it("the change detector reports in-place mutation and replaced containers", () => {
    const base = createInitialStressOverlay();
    const ids = [3, 1, 2];
    const holder = { list: ids, map: new Map([[1, "a"]]), nested: { value: 1 } };
    const before = capture("holder", holder);
    expect(firstChange(before)).toBeNull();

    holder.map.set(2, "b");
    expect(firstChange(before)).not.toBeNull();
    holder.map.delete(2);
    expect(firstChange(before)).toBeNull();

    holder.list = [...ids];
    expect(firstChange(before)).toMatch(/identity|object count/);
    holder.list = ids;
    expect(firstChange(before)).toBeNull();

    holder.nested.value = 2;
    expect(firstChange(before)).toBe("holder: values changed");

    const stressBefore = capture("stress", base);
    expect(firstChange(stressBefore)).toBeNull();
  });
});
