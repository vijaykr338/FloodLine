/**
 * Property 10: Contract mutation rejection.
 *
 * For graph descriptions that mutate exactly one required label,
 * relationship type, property name, property type, `FLOODS` property, or
 * audited entity count:
 * - `compareInventoryToContract` returns a mismatch at the changed contract
 *   path (`expectedPath`) carrying the expected and observed detail, and an
 *   unmutated description has none;
 * - the graph loader (driven through its injectable asset source and adapter
 *   factory, with a fake adapter whose contract result comes from the real
 *   comparison) rejects with `GRAPH_CONTRACT_MISMATCH`, lists the mismatch,
 *   disposes the adapter, never reports the `ready` phase, and never returns
 *   a graph-ready session. The unmutated description loads and is ready, so
 *   the rejection is caused by the mutation alone.
 *
 * **Validates: Requirements 1.2, 1.3**
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { compareInventoryToContract } from "../../src/data/contractValidator";
import type { ObservedGraphInventory } from "../../src/data/contractValidator";
import { GRAPH_CONTRACT } from "../../src/data/graphContract";
import type { GraphContract } from "../../src/data/graphContract";
import type { ContractMismatch, ContractValidationResult, GraphAsset, GraphManifest } from "../../src/data/graphAssetTypes";
import { createGraphDataLoader } from "../../src/data/graphLoader";
import type { RelateDbAdapter } from "../../src/data/relateDbAdapter";
import { isGraphLoadError } from "../../src/data/validatedGraphSession";
import type { LoaderPhase } from "../../src/data/validatedGraphSession";
import type { GraphSnapshot } from "../../src/data/graphTypes";
import {
  contractForSnapshot,
  contractMutationArbitrary,
  describeContract,
  graphSnapshotArbitrary,
} from "../../src/testFixtures/graphGenerators";
import type { MutatedContractCase } from "../../src/testFixtures/graphGenerators";
import { propertyConfig } from "./propertyTestHelpers";

/** Asserts the mismatch list names the mutated contract detail. */
function expectMutationReported(mismatches: readonly ContractMismatch[], { mutation }: MutatedContractCase): void {
  expect(mismatches.length).toBeGreaterThan(0);
  const reported = mismatches.find((mismatch) => mismatch.path === mutation.expectedPath);
  expect(reported, `no mismatch at ${mutation.expectedPath}: ${JSON.stringify(mismatches)}`).toBeDefined();
  if (reported === undefined) return;
  expect(reported.message.length).toBeGreaterThan(0);

  switch (mutation.kind) {
    case "label":
    case "relationshipType":
    case "propertyName":
      // The required name is missing; the replacement name is reported as unexpected.
      expect(reported.expected).toBe(mutation.expected);
      expect(reported.actual).toBeNull();
      break;
    case "propertyType":
    case "count":
      expect(reported.expected).toBe(mutation.expected);
      expect(reported.actual).toBe(mutation.observed);
      break;
    case "floodProperty":
      // FLOODS must have no properties: the added one is reported as unexpected.
      expect(reported.expected).toBe("absent");
      expect(reported.actual).toBe(mutation.observed);
      break;
  }
}

// ---------------------------------------------------------------------------
// Loader seams
// ---------------------------------------------------------------------------

interface LoadOutcome {
  readonly resolved: boolean;
  readonly error: unknown;
  readonly phases: readonly LoaderPhase[];
  /** Live count: it also reflects a later session.dispose(). */
  readonly disposeCalls: number;
  readonly session: Awaited<ReturnType<ReturnType<typeof createGraphDataLoader>["loadAndValidate"]>> | null;
}

function assetFor(graph: GraphSnapshot): GraphAsset {
  const counts = {
    intersections: graph.intersections.length,
    gauges: graph.gauges.length,
    roads: graph.roads.length,
    floods: graph.floods.length,
  };
  const manifest: GraphManifest = {
    sourceSha256: "0".repeat(64),
    relateVersion: "1.5.0",
    packageVersion: "1.5.0",
    schemaVersion: 1,
    counts,
    coordinateBounds: graph.inventory.coordinateBounds,
    recordCounts: counts,
    componentCount: graph.inventory.componentCount,
  };
  return {
    manifest,
    records: { intersections: graph.intersections, gauges: graph.gauges, roads: graph.roads, floods: graph.floods },
  };
}

/**
 * Runs the real loader with a fixture asset and a fake adapter. `validation`
 * is what the fake adapter's contract check reports.
 */
async function runLoader(graph: GraphSnapshot, validation: ContractValidationResult): Promise<LoadOutcome> {
  const phases: LoaderPhase[] = [];
  let disposeCalls = 0;
  const adapter = {
    async hydrate(): Promise<void> {},
    async validateContract(): Promise<ContractValidationResult> {
      return validation;
    },
    dispose(): void {
      disposeCalls += 1;
    },
    state: "ready",
    trapRecovery: null,
    executor: {},
  } as unknown as RelateDbAdapter;
  const loader = createGraphDataLoader({
    source: { load: async () => assetFor(graph) },
    adapterFactory: () => adapter,
    onPhase: (event) => phases.push(event.phase),
  });
  try {
    const session = await loader.loadAndValidate();
    return { resolved: true, error: null, phases, get disposeCalls() { return disposeCalls; }, session };
  } catch (error) {
    return { resolved: false, error, phases, get disposeCalls() { return disposeCalls; }, session: null };
  }
}

function validationFor(
  observed: ObservedGraphInventory,
  contract: GraphContract,
  claimOk: boolean,
): ContractValidationResult {
  const mismatches = compareInventoryToContract(observed, contract);
  return { ok: claimOk || mismatches.length === 0, expected: contract, actual: {}, mismatches };
}

/** A bounded graph, the contract that exactly describes it, and one mutation of that contract. */
const fixtureMutationArbitrary = graphSnapshotArbitrary().chain((graph) => {
  const contract = contractForSnapshot(graph);
  return fc.record({
    graph: fc.constant(graph),
    contract: fc.constant(contract),
    mutated: contractMutationArbitrary(contract),
    claimOk: fc.boolean(),
  });
});

describe("Property 10: Contract mutation rejection", () => {
  // Feature: flood-resilience-routing, Property 10: Contract mutation rejection
  it("compareInventoryToContract reports every single-field mutation of the audited contract", () => {
    fc.assert(
      fc.property(contractMutationArbitrary(), (mutated) => {
        expectMutationReported(compareInventoryToContract(mutated.observed, GRAPH_CONTRACT), mutated);
      }),
      propertyConfig(10),
    );
  });

  // Feature: flood-resilience-routing, Property 10: Contract mutation rejection
  it("an unmutated description matches the contract exactly (control)", () => {
    expect(compareInventoryToContract(describeContract(GRAPH_CONTRACT), GRAPH_CONTRACT)).toEqual([]);
    fc.assert(
      fc.property(graphSnapshotArbitrary(), (graph) => {
        const contract = contractForSnapshot(graph);
        expect(compareInventoryToContract(describeContract(contract), contract)).toEqual([]);
      }),
      propertyConfig(10),
    );
  });

  // Feature: flood-resilience-routing, Property 10: Contract mutation rejection
  it("the loader rejects a mutated graph and never produces a graph-ready session", async () => {
    await fc.assert(
      fc.asyncProperty(fixtureMutationArbitrary, async ({ graph, contract, mutated, claimOk }) => {
        // Pure comparison against the fixture-sized contract.
        const validation = validationFor(mutated.observed, contract, claimOk);
        expectMutationReported(validation.mismatches, mutated);

        // Loader: rejected, mismatch listed, adapter disposed, never ready.
        const rejected = await runLoader(graph, validation);
        expect(rejected.resolved).toBe(false);
        expect(rejected.session).toBeNull();
        expect(rejected.phases).not.toContain("ready");
        expect(rejected.phases[rejected.phases.length - 1]).toBe("error");
        expect(rejected.disposeCalls).toBe(1);
        expect(isGraphLoadError(rejected.error)).toBe(true);
        if (isGraphLoadError(rejected.error)) {
          expect(rejected.error.code).toBe("GRAPH_CONTRACT_MISMATCH");
          expect(rejected.error.kind).toBe("contract-mismatch");
          expect(rejected.error.isContractMismatch).toBe(true);
          expectMutationReported(rejected.error.mismatches, mutated);
        }

        // Control: the same fixture with no mutation loads and reaches ready.
        const control = await runLoader(graph, validationFor(describeContract(contract), contract, false));
        expect(control.resolved).toBe(true);
        expect(control.phases).toEqual(["booting", "hydrating", "validating", "ready"]);
        expect(control.session?.snapshot.inventory.intersections).toBe(graph.intersections.length);
        control.session?.dispose();
        expect(control.disposeCalls).toBe(1);
      }),
      propertyConfig(10),
    );
  });
});
