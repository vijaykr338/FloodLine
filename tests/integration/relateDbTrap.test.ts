/**
 * WebAssembly trap handling (task 13.3; Requirements 2.3, 2.4).
 *
 * A real trap cannot be produced from the production preview, and adding a test hook to the
 * production bundle would put test-only behavior in shipped code. The adapter, the shared WASM
 * module, and the loader already take an injectable module (`RelateWasmModule`), so the trap path
 * is exercised here against fakes that behave like the real module: a call throws a trap, the
 * module's `isWasmTrap` recognizes it, and a trapped module refuses to hand out another instance.
 *
 * What is asserted (Requirement 2.4):
 * - a trapped instance is discarded: the handle is never `free()`d and never `execute`d again;
 * - the failure tells the user to reload (`recovery: "reload"`);
 * - a later call on the adapter, or a new adapter on the same module, never reuses the handle.
 */
import { describe, expect, it } from "vitest";

import type { GraphAsset } from "../../src/data/graphAssetTypes";
import { createGraphDataLoader } from "../../src/data/graphLoader";
import { GraphQueryError, isGraphQueryError } from "../../src/data/graphQueryError";
import { createRelateDbAdapter, createRelateWasmModule } from "../../src/data/relateDbAdapter";
import type { RelateDbHandle, RelateWasmModule } from "../../src/data/relateDbAdapter";
import { isGraphLoadError } from "../../src/data/validatedGraphSession";
import type { GraphLoadError, LoaderPhaseEvent } from "../../src/data/validatedGraphSession";

class FakeTrap extends Error {
  constructor() {
    super("RuntimeError: unreachable");
    this.name = "RuntimeError";
  }
}

/** Handle whose `execute` succeeds until the Nth call (1-based), which throws a trap. */
class FakeHandle implements RelateDbHandle {
  executeCalls = 0;
  freeCalls = 0;
  constructor(private readonly trapOnCall: number | null) {}

  execute(_query: string, paramsJson?: string | null): string {
    this.executeCalls += 1;
    if (this.trapOnCall !== null && this.executeCalls >= this.trapOnCall) throw new FakeTrap();
    const rows = paramsJson === undefined || paramsJson === null ? [] : ((JSON.parse(paramsJson) as { rows?: unknown[] }).rows ?? []);
    return JSON.stringify({
      columns: [],
      rows: [],
      stats: { nodes_created: rows.length, relationships_created: rows.length },
      error: null,
    });
  }

  free(): void {
    this.freeCalls += 1;
  }
}

/**
 * A module that mirrors `createRelateWasmModule`: after `notifyTrap` it is poisoned and refuses to
 * initialize or create another database, because the underlying instance is process-wide.
 */
class FakeModule implements RelateWasmModule {
  readonly trapRecovery = "reload" as const;
  readonly handles: FakeHandle[] = [];
  initCalls = 0;
  notifyCalls = 0;
  private poisoned = false;

  constructor(private readonly trapOnCall: number | null) {}

  init(): Promise<void> {
    this.initCalls += 1;
    if (this.poisoned) {
      return Promise.reject(new GraphQueryError("GRAPH_WASM_RELOAD_REQUIRED", "The WebAssembly instance trapped earlier in this page."));
    }
    return Promise.resolve();
  }

  createDatabase(): RelateDbHandle {
    if (this.poisoned) throw new GraphQueryError("GRAPH_WASM_RELOAD_REQUIRED", "The WebAssembly instance trapped earlier in this page.");
    const handle = new FakeHandle(this.trapOnCall);
    this.handles.push(handle);
    return handle;
  }

  isWasmTrap(error: unknown): boolean {
    return error instanceof FakeTrap;
  }

  notifyTrap(): void {
    this.notifyCalls += 1;
    this.poisoned = true;
  }
}

/** Smallest asset that still runs one hydration batch per stream. */
const ASSET = {
  manifest: { schemaVersion: 1 },
  records: {
    intersections: [
      { kind: "Intersection", id: 1, lat: 35.5, lon: -82.5, component_id: 0, is_flooded: false, is_lcc: true, hwm_count: 0 },
      { kind: "Intersection", id: 2, lat: 35.51, lon: -82.51, component_id: 0, is_flooded: false, is_lcc: true, hwm_count: 0 },
    ],
    gauges: [{ kind: "FloodGauge", hwm_id: 1, affected_count: 1 }],
    roads: [{ kind: "ROAD", ordinal: 0, fromId: 1, toId: 2, length_m: 10, status: "dry" }],
    floods: [{ kind: "FLOODS", hwm_id: 1, intersectionId: 1 }],
  },
} as unknown as GraphAsset;

const noYield = async (): Promise<void> => {};

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

describe("RelateDb adapter: WASM trap (Req 2.4)", () => {
  it("discards the instance when a call traps during hydration and never reuses it", async () => {
    // Call 1 and 2 create the two indexes; call 3 is the first intersection batch.
    const module = new FakeModule(3);
    const adapter = createRelateDbAdapter({ module, yieldControl: noYield });

    const failure = await rejection(adapter.hydrate(ASSET));
    expect(isGraphQueryError(failure)).toBe(true);
    const error = failure as GraphQueryError;
    expect(error.code).toBe("GRAPH_WASM_TRAP");
    expect(error.isTrap).toBe(true);
    expect(error.recovery, "a trapped page-wide instance can only be replaced by a reload").toBe("reload");

    expect(adapter.state).toBe("trapped");
    expect(adapter.trapRecovery).toBe("reload");
    expect(module.notifyCalls).toBe(1);

    const handle = module.handles[0] as FakeHandle;
    const callsAtTrap = handle.executeCalls;
    expect(handle.freeCalls, "a dead instance is not freed").toBe(0);

    // A later query on the same adapter does not reach the handle.
    const query = await rejection(adapter.executor.execute("RETURN 1"));
    expect((query as GraphQueryError).code).toBe("GRAPH_WASM_UNUSABLE");
    expect((query as GraphQueryError).recovery).toBe("reload");
    // Neither does validation, nor another hydration.
    expect(((await rejection(adapter.validateContract())) as GraphQueryError).code).toBe("GRAPH_WASM_UNUSABLE");
    expect(((await rejection(adapter.hydrate(ASSET))) as GraphQueryError).code).toBe("GRAPH_WASM_UNUSABLE");

    expect(handle.executeCalls, "the trapped handle is never executed again").toBe(callsAtTrap);
    expect(module.handles, "no second database was created from the trapped module").toHaveLength(1);

    adapter.dispose();
    expect(adapter.state).toBe("disposed");
    expect(handle.freeCalls, "dispose does not free a trapped handle").toBe(0);
  });

  it("discards the instance when a read-only query traps after a successful load", async () => {
    // Hydration needs 2 index calls + 4 batches = 6 successful calls; the 7th call traps.
    const module = new FakeModule(7);
    const adapter = createRelateDbAdapter({ module, yieldControl: noYield });
    await adapter.hydrate(ASSET);
    expect(adapter.state).toBe("ready");

    const handle = module.handles[0] as FakeHandle;
    const failure = (await rejection(adapter.executor.execute("MATCH (n) RETURN count(n) AS c"))) as GraphQueryError;
    expect(failure.code).toBe("GRAPH_WASM_TRAP");
    expect(failure.recovery).toBe("reload");
    expect(failure.query).toContain("MATCH (n)");
    expect(adapter.state).toBe("trapped");

    const callsAtTrap = handle.executeCalls;
    const again = (await rejection(adapter.executor.executeEnvelope("RETURN 1"))) as GraphQueryError;
    expect(again.code).toBe("GRAPH_WASM_UNUSABLE");
    expect(handle.executeCalls).toBe(callsAtTrap);
    expect(handle.freeCalls).toBe(0);
  });

  it("a new adapter on the trapped module cannot start a fresh instance", async () => {
    const module = new FakeModule(3);
    const first = createRelateDbAdapter({ module, yieldControl: noYield });
    await rejection(first.hydrate(ASSET));
    expect(first.state).toBe("trapped");

    const second = createRelateDbAdapter({ module, yieldControl: noYield });
    const failure = (await rejection(second.hydrate(ASSET))) as GraphQueryError;
    expect(failure.code).toBe("GRAPH_WASM_RELOAD_REQUIRED");
    expect(failure.recovery).toBe("reload");
    expect(module.handles, "the poisoned module created no second database").toHaveLength(1);
  });
});

describe("real WASM module wrapper: poisoned after a trap (Req 2.4)", () => {
  it("refuses to initialize or create a database once notified of a trap", async () => {
    const module = createRelateWasmModule();
    expect(module.trapRecovery).toBe("reload");
    module.notifyTrap?.(new FakeTrap());

    const init = (await rejection(module.init())) as GraphQueryError;
    expect(init.code).toBe("GRAPH_WASM_RELOAD_REQUIRED");
    expect(init.recovery).toBe("reload");
    expect(() => module.createDatabase()).toThrowError(/trapped earlier in this page/);
    expect(() => module.createDatabase()).toThrowError(expect.objectContaining({ code: "GRAPH_WASM_RELOAD_REQUIRED" }));
    // Before anything was loaded the module has no trap classifier and claims nothing is a trap.
    expect(module.isWasmTrap(new FakeTrap())).toBe(false);
  });
});

describe("graph loader: WASM trap is a reload-only failure (Req 2.3, 2.4)", () => {
  function loaderWith(module: FakeModule, phases: LoaderPhaseEvent[]) {
    return createGraphDataLoader({
      source: { load: () => Promise.resolve(ASSET) },
      adapterFactory: (options) => createRelateDbAdapter({ ...options, module, yieldControl: noYield }),
      onPhase: (event) => phases.push(event),
    });
  }

  it("fails once with a reload recovery, clears partial state, and a second attempt cannot reuse the instance", async () => {
    const module = new FakeModule(3);
    const phases: LoaderPhaseEvent[] = [];

    const failure = await rejection(loaderWith(module, phases).loadAndValidate());
    expect(isGraphLoadError(failure)).toBe(true);
    const error = failure as GraphLoadError;
    expect(error.code).toBe("GRAPH_WASM_TRAP");
    expect(error.kind).toBe("wasm");
    expect(error.recovery).toBe("reload");
    expect(error.phase).toBe("hydrating");
    expect(error.userMessage).toContain("Reload the page");
    expect(error.diagnostics.join("\n")).toContain("GRAPH_WASM_TRAP");

    // The lifecycle reported the error exactly once and never reached ready.
    expect(phases.map((event) => event.phase)).toEqual(["booting", "hydrating", "error"]);

    const handle = module.handles[0] as FakeHandle;
    expect(handle.freeCalls, "the loader's cleanup does not free a dead instance").toBe(0);
    const callsAtTrap = handle.executeCalls;

    // "Try again" in the same page: the module is poisoned, so the next attempt fails with a reload requirement.
    const secondPhases: LoaderPhaseEvent[] = [];
    const second = await rejection(loaderWith(module, secondPhases).loadAndValidate());
    const secondError = second as GraphLoadError;
    expect(secondError.code).toBe("GRAPH_WASM_RELOAD_REQUIRED");
    expect(secondError.recovery).toBe("reload");
    expect(secondPhases.map((event) => event.phase)).toEqual(["booting", "hydrating", "error"]);
    expect(handle.executeCalls, "the trapped handle was not used by the second attempt").toBe(callsAtTrap);
    expect(module.handles).toHaveLength(1);
  });
});
