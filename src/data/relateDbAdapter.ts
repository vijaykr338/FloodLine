/**
 * Browser-side adapter around `@relate/relate-wasm`.
 *
 * Responsibilities (design.md, "Browser database initialization"):
 * 1. initialize the WASM module with the Vite `.wasm` URL, once per adapter;
 * 2. hydrate a fresh in-memory `RelateDb` from the verified graph asset using
 *    bounded, parameterized `UNWIND` batches (no data value is ever
 *    interpolated into Cypher text);
 * 3. run parameterized queries through the JSON wire envelope and map engine
 *    errors to `GraphQueryError`;
 * 4. keep the `RelateDb` handle private: callers only get a read-only
 *    `CypherExecutor`, never `execute`/`reset`/`free` on the handle;
 * 5. classify unusable instances with `isWasmTrap`, discard them, and never
 *    reuse them;
 * 6. `free()` the handle exactly once on dispose.
 *
 * The WASM module is injectable (`RelateWasmModule`) so tests can substitute
 * a fake that traps on demand, and so Node tests can supply the `.wasm` bytes.
 *
 * Pure of React and Leaflet. `@relate/relate-wasm` is imported lazily and only
 * by {@link createRelateWasmModule}.
 */
import type { InitInput } from "@relate/relate-wasm";
import type { ContractValidationResult, GraphAsset, GraphManifest } from "./graphAssetTypes";
import { GraphQueryError, describeUnknownError, isGraphQueryError } from "./graphQueryError";
import type { GraphRecoveryAction } from "./graphQueryError";
import {
  envelopeRows,
  envelopeStat,
  parseWireEnvelope,
  serializeParams,
  type QueryParams,
  type WireEnvelope,
  type WireRow,
} from "./wireEnvelope";

// ---------------------------------------------------------------------------
// Module seam
// ---------------------------------------------------------------------------

/** The slice of `RelateDb` the adapter uses. */
export interface RelateDbHandle {
  execute(query: string, paramsJson?: string | null): string;
  free(): void;
}

/** Injectable wrapper over the WASM package (real in the browser, fake in tests). */
export interface RelateWasmModule {
  /** Initializes the WebAssembly module. May be called more than once; must be idempotent while healthy. */
  init(): Promise<void>;
  /** Creates a new, empty, writable in-memory database. */
  createDatabase(): RelateDbHandle;
  /** Whether a thrown value means the WASM instance is dead (`isWasmTrap`). */
  isWasmTrap(error: unknown): boolean;
  /**
   * How to recover once an instance trapped: `"reload"` when this module can
   * never hand out a healthy instance again in this page, `"fresh-instance"`
   * when a new adapter built on this module gets a new instance (for example
   * a new worker).
   */
  readonly trapRecovery: Extract<GraphRecoveryAction, "reload" | "fresh-instance">;
  /** Called once with the thrown value when an instance trapped. */
  notifyTrap?(error: unknown): void;
}

export interface RelateWasmModuleOptions {
  /**
   * Overrides the `.wasm` input passed to `init()`. Browser builds leave this
   * unset and get the Vite-resolved URL of `relate_bg.wasm`; Node tests pass
   * the file bytes because `fetch` cannot read a filesystem path.
   */
  readonly wasmInput?: InitInput;
}

/**
 * The real module. `@relate/relate-wasm` is a process-wide singleton:
 * `init()` returns the same instance on every call, so after a trap every
 * later `init()`/`createDatabase()` would run on the dead instance. This
 * module therefore latches a "poisoned" flag on a trap and refuses to init
 * again (`GRAPH_WASM_RELOAD_REQUIRED`); recovery is a page reload.
 */
export function createRelateWasmModule(options: RelateWasmModuleOptions = {}): RelateWasmModule {
  type Loaded = {
    readonly RelateDb: typeof import("@relate/relate-wasm").RelateDb;
    readonly isWasmTrap: (error: unknown) => boolean;
  };
  let initPromise: Promise<Loaded> | undefined;
  let loaded: Loaded | undefined;
  let poisoned = false;

  const load = async (): Promise<Loaded> => {
    const [wasm, trap] = await Promise.all([
      import("@relate/relate-wasm"),
      import("@relate/relate-wasm/trap.js"),
    ]);
    const wasmInput: InitInput =
      options.wasmInput ?? (await import("@relate/relate-wasm/relate_bg.wasm?url")).default;
    await wasm.default({ module_or_path: wasmInput });
    return { RelateDb: wasm.RelateDb, isWasmTrap: trap.isWasmTrap };
  };

  return {
    trapRecovery: "reload",
    async init() {
      if (poisoned) {
        throw new GraphQueryError(
          "GRAPH_WASM_RELOAD_REQUIRED",
          "The WebAssembly instance trapped earlier in this page and cannot be re-initialized.",
        );
      }
      initPromise ??= load();
      try {
        loaded = await initPromise;
      } catch (error) {
        initPromise = undefined; // allow a retry after a failed download/compile
        throw error;
      }
    },
    createDatabase() {
      if (poisoned || loaded === undefined) {
        throw new GraphQueryError(
          poisoned ? "GRAPH_WASM_RELOAD_REQUIRED" : "GRAPH_DB_NOT_READY",
          poisoned ? "The WebAssembly instance trapped earlier in this page." : "WASM module is not initialized.",
        );
      }
      return new loaded.RelateDb();
    },
    isWasmTrap(error) {
      return loaded !== undefined ? loaded.isWasmTrap(error) : false;
    },
    notifyTrap() {
      poisoned = true;
    },
  };
}

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

export interface CypherExecutor {
  execute<T>(query: string, params?: QueryParams): Promise<T[]>;
}

/** Executor that can also return the full envelope (`columnTypes`, `stats`, ...). */
export interface EnvelopeCypherExecutor extends CypherExecutor {
  executeEnvelope<T = WireRow>(query: string, params?: QueryParams): Promise<WireEnvelope<T>>;
}

/**
 * Seam for task 4.3's contract validator. The adapter hands it a read-only
 * executor and the manifest of the asset that was hydrated; the validator runs
 * its bounded queries and returns individual mismatches.
 */
export interface GraphContractValidator {
  validate(
    executor: EnvelopeCypherExecutor,
    context: { readonly manifest: GraphManifest },
  ): Promise<ContractValidationResult>;
}

export type RelateDbAdapterState = "idle" | "hydrating" | "ready" | "failed" | "trapped" | "disposed";

export type HydrationPhase = "indexes" | "intersections" | "gauges" | "roads" | "floods";

export interface HydrationProgress {
  readonly phase: HydrationPhase;
  readonly processed: number;
  readonly total: number;
}

export interface RelateDbAdapter {
  hydrate(asset: GraphAsset, signal?: AbortSignal): Promise<void>;
  validateContract(): Promise<ContractValidationResult>;
  dispose(): void;
  /** Read-only query access; usable only while `state === "ready"`. */
  readonly executor: EnvelopeCypherExecutor;
  readonly state: RelateDbAdapterState;
  /**
   * Set once the instance trapped: how to get a working graph again. The
   * trapped handle is already discarded and is never reused.
   */
  readonly trapRecovery: GraphRecoveryAction | null;
}

export interface RelateDbAdapterOptions {
  /** WASM module seam. Defaults to {@link createRelateWasmModule}. */
  readonly module?: RelateWasmModule;
  /** Task 4.3's validator. `validateContract()` fails with `GRAPH_CONTRACT_VALIDATOR_MISSING` without one. */
  readonly contractValidator?: GraphContractValidator;
  /** Rows per `UNWIND` batch. Clamped to `[1, MAX_HYDRATION_BATCH_SIZE]`. */
  readonly batchSize?: number;
  /** Called after each batch. */
  readonly onProgress?: (progress: HydrationProgress) => void;
  /**
   * Awaited between batches so a long hydration does not freeze the page.
   * Defaults to a zero-delay timeout; tests may pass `async () => {}`.
   */
  readonly yieldControl?: () => Promise<void>;
}

export const DEFAULT_HYDRATION_BATCH_SIZE = 5000;
export const MAX_HYDRATION_BATCH_SIZE = 20000;

// ---------------------------------------------------------------------------
// Hydration Cypher. Every data value travels in `$rows`; text is constant.
// `toFloat` is required because JSON cannot distinguish 0.0 from 0 and the
// audited schema declares `lat`, `lon`, and `length_m` as Float.
// ---------------------------------------------------------------------------

const CREATE_INDEX_INTERSECTION_ID = "CREATE INDEX intersection_id FOR (n:Intersection) ON (n.id)";
const CREATE_INDEX_GAUGE_HWM_ID = "CREATE INDEX flood_gauge_hwm_id FOR (n:FloodGauge) ON (n.hwm_id)";

const CREATE_INTERSECTIONS = `UNWIND $rows AS r
CREATE (:Intersection {
  id: r.id, lat: toFloat(r.lat), lon: toFloat(r.lon), component_id: r.component_id,
  is_flooded: r.is_flooded, is_lcc: r.is_lcc, hwm_count: r.hwm_count
})`;

const CREATE_GAUGES = `UNWIND $rows AS r
CREATE (:FloodGauge {hwm_id: r.hwm_id, affected_count: r.affected_count})`;

const CREATE_ROADS = `UNWIND $rows AS r
MATCH (a:Intersection {id: r.fromId})
MATCH (b:Intersection {id: r.toId})
CREATE (a)-[:ROAD {length_m: toFloat(r.length_m), status: r.status}]->(b)`;

const CREATE_FLOODS = `UNWIND $rows AS r
MATCH (g:FloodGauge {hwm_id: r.hwm_id})
MATCH (n:Intersection {id: r.intersectionId})
CREATE (g)-[:FLOODS]->(n)`;

// ---------------------------------------------------------------------------
// Read-only guard for the public executor (defence in depth; the database is
// writable only because hydration needs it).
// ---------------------------------------------------------------------------

const LITERALS_AND_COMMENTS = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const WRITE_KEYWORDS = /\b(?:CREATE|MERGE|SET|DELETE|REMOVE|DROP|LOAD|FOREACH|DETACH|ALTER|GRANT|DENY|REVOKE|RENAME)\b/i;
const NON_READ_CALL = /\bCALL\s+(?!\{|\(|db\.(?:schema\.|labels\b|relationshipTypes\b|propertyKeys\b))/i;

/** Throws `GRAPH_QUERY_REJECTED` for statements that could modify the graph. */
export function assertReadOnlyQuery(query: string): void {
  const stripped = query.replace(LITERALS_AND_COMMENTS, " ");
  if (WRITE_KEYWORDS.test(stripped) || NON_READ_CALL.test(stripped)) {
    throw new GraphQueryError("GRAPH_QUERY_REJECTED", "The graph executor is read-only.", { query });
  }
}

const defaultYield = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

function clampBatchSize(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_HYDRATION_BATCH_SIZE;
  return Math.min(MAX_HYDRATION_BATCH_SIZE, Math.max(1, Math.floor(value)));
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

class WasmRelateDbAdapter implements RelateDbAdapter {
  private readonly module: RelateWasmModule;
  private readonly contractValidator: GraphContractValidator | undefined;
  private readonly batchSize: number;
  private readonly onProgress: ((progress: HydrationProgress) => void) | undefined;
  private readonly yieldControl: () => Promise<void>;

  /** The only reference to the database. Never exposed. */
  private handle: RelateDbHandle | null = null;
  private currentState: RelateDbAdapterState = "idle";
  private recovery: GraphRecoveryAction | null = null;
  private trapCause: unknown;
  private manifest: GraphManifest | null = null;
  private initPromise: Promise<void> | undefined;
  /** Incremented by every hydrate/dispose so a stale hydration notices it was superseded. */
  private generation = 0;

  readonly executor: EnvelopeCypherExecutor;

  constructor(options: RelateDbAdapterOptions) {
    this.module = options.module ?? createRelateWasmModule();
    this.contractValidator = options.contractValidator;
    this.batchSize = clampBatchSize(options.batchSize);
    this.onProgress = options.onProgress;
    this.yieldControl = options.yieldControl ?? defaultYield;
    this.executor = {
      execute: <T>(query: string, params?: QueryParams) =>
        this.executeReadOnly<WireRow>(query, params).then((envelope) => envelope.rows as unknown as T[]),
      executeEnvelope: <T = WireRow>(query: string, params?: QueryParams) =>
        this.executeReadOnly<T>(query, params),
    };
  }

  get state(): RelateDbAdapterState {
    return this.currentState;
  }

  get trapRecovery(): GraphRecoveryAction | null {
    return this.recovery;
  }

  async hydrate(asset: GraphAsset, signal?: AbortSignal): Promise<void> {
    this.assertCanHydrate();
    this.throwIfAborted(signal);

    // A fresh database every time: release whatever was loaded before.
    this.releaseHandle();
    this.manifest = null;
    this.currentState = "hydrating";
    const generation = ++this.generation;

    try {
      await this.ensureInitialized();
      this.assertCurrent(generation, signal);
      this.handle = this.createDatabase();

      await this.createIndexes(generation, signal);
      await this.loadIntersections(asset, generation, signal);
      await this.loadGauges(asset, generation, signal);
      await this.loadRoads(asset, generation, signal);
      await this.loadFloods(asset, generation, signal);
    } catch (error) {
      throw this.failHydration(error, generation);
    }
    this.manifest = asset.manifest;
    this.currentState = "ready";
  }

  async validateContract(): Promise<ContractValidationResult> {
    this.assertReady();
    if (this.contractValidator === undefined || this.manifest === null) {
      throw new GraphQueryError(
        "GRAPH_CONTRACT_VALIDATOR_MISSING",
        "No contract validator was supplied to the RelateDB adapter.",
      );
    }
    return this.contractValidator.validate(this.executor, { manifest: this.manifest });
  }

  dispose(): void {
    if (this.currentState === "disposed") return;
    this.generation += 1; // supersede any hydration still awaiting a batch
    this.releaseHandle();
    this.manifest = null;
    // A trapped adapter stays recoverable-by-reload information only; state becomes disposed.
    this.currentState = "disposed";
  }

  // ----- state guards ------------------------------------------------------

  private assertCanHydrate(): void {
    switch (this.currentState) {
      case "trapped":
        throw this.unusableError();
      case "disposed":
        throw new GraphQueryError("GRAPH_DB_DISPOSED", "The RelateDB adapter was disposed.");
      case "hydrating":
        throw new GraphQueryError("GRAPH_DB_NOT_READY", "Hydration is already in progress.");
      default:
        return;
    }
  }

  private assertReady(): void {
    switch (this.currentState) {
      case "ready":
        return;
      case "trapped":
        throw this.unusableError();
      case "disposed":
        throw new GraphQueryError("GRAPH_DB_DISPOSED", "The RelateDB adapter was disposed.");
      default:
        throw new GraphQueryError("GRAPH_DB_NOT_READY", `The graph is not loaded (adapter state: ${this.currentState}).`);
    }
  }

  private unusableError(): GraphQueryError {
    return new GraphQueryError(
      "GRAPH_WASM_UNUSABLE",
      "The WebAssembly instance trapped and was discarded; it is never reused.",
      { cause: this.trapCause, recovery: this.recovery ?? "reload" },
    );
  }

  private throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
      throw new GraphQueryError("GRAPH_HYDRATION_ABORTED", "Graph hydration was aborted.", { cause: signal.reason });
    }
  }

  /** Throws when this hydration was aborted, disposed, or trapped while awaiting. */
  private assertCurrent(generation: number, signal: AbortSignal | undefined): void {
    if (this.currentState === "trapped") throw this.unusableError();
    if (generation !== this.generation || this.currentState === "disposed") {
      throw new GraphQueryError("GRAPH_DB_DISPOSED", "The RelateDB adapter was disposed during hydration.");
    }
    this.throwIfAborted(signal);
  }

  // ----- WASM lifecycle ----------------------------------------------------

  private ensureInitialized(): Promise<void> {
    this.initPromise ??= this.module.init().catch((error: unknown) => {
      this.initPromise = undefined; // a later hydrate() may retry
      if (isGraphQueryError(error)) throw error;
      throw new GraphQueryError("GRAPH_WASM_INIT_FAILED", `WebAssembly initialization failed: ${describeUnknownError(error)}`, {
        cause: error,
      });
    });
    return this.initPromise;
  }

  private createDatabase(): RelateDbHandle {
    try {
      return this.module.createDatabase();
    } catch (error) {
      if (isGraphQueryError(error)) throw error;
      throw this.classifyThrown(error, undefined);
    }
  }

  /** Frees the handle (once) and drops the reference. A trapped handle is never freed or reused. */
  private releaseHandle(): void {
    const handle = this.handle;
    this.handle = null;
    if (handle === null || this.currentState === "trapped") return;
    try {
      handle.free();
    } catch {
      // Freeing a broken handle must never mask the original failure.
    }
  }

  /**
   * Turns a thrown value from a call into the engine into a `GraphQueryError`.
   * A trap discards the handle, latches the adapter as `trapped`, and tells
   * the module so it can refuse later initialization.
   */
  private classifyThrown(error: unknown, query: string | undefined): GraphQueryError {
    if (isGraphQueryError(error)) return error;
    const queryOption = query === undefined ? {} : { query };
    if (this.module.isWasmTrap(error)) {
      this.markTrapped(error);
      return new GraphQueryError(
        "GRAPH_WASM_TRAP",
        `RelateDB WebAssembly instance trapped: ${describeUnknownError(error)}`,
        { cause: error, recovery: this.recovery ?? "reload", ...queryOption },
      );
    }
    return new GraphQueryError("GRAPH_QUERY_FAILED", `RelateDB call failed: ${describeUnknownError(error)}`, {
      cause: error,
      ...queryOption,
    });
  }

  private markTrapped(error: unknown): void {
    this.currentState = "trapped";
    this.trapCause = error;
    this.recovery = this.module.trapRecovery;
    this.handle = null; // discard; do not call free() on a dead instance
    this.manifest = null;
    try {
      this.module.notifyTrap?.(error);
    } catch {
      // Notification is best-effort.
    }
  }

  private failHydration(error: unknown, generation: number): GraphQueryError {
    // Trap and dispose already cleaned up; abort/other failures discard the partial database.
    if (this.currentState === "trapped") {
      return isGraphQueryError(error) ? error : this.unusableError();
    }
    if (this.currentState === "disposed" || generation !== this.generation) {
      return isGraphQueryError(error)
        ? error
        : new GraphQueryError("GRAPH_DB_DISPOSED", "The RelateDB adapter was disposed during hydration.", { cause: error });
    }
    this.releaseHandle();
    this.manifest = null;
    if (isGraphQueryError(error) && error.code === "GRAPH_HYDRATION_ABORTED") {
      this.currentState = "idle";
      return error;
    }
    this.currentState = "failed";
    if (isGraphQueryError(error) && error.code !== "GRAPH_QUERY_FAILED") return error;
    return new GraphQueryError(
      "GRAPH_HYDRATION_FAILED",
      `Graph hydration failed: ${describeUnknownError(error)}`,
      { cause: error },
    );
  }

  // ----- query execution ---------------------------------------------------

  /** Runs one statement on the private handle; the single place that calls `execute`. */
  private run<T>(query: string, params: QueryParams | undefined): WireEnvelope<T> {
    const handle = this.handle;
    if (handle === null) {
      throw new GraphQueryError("GRAPH_DB_NOT_READY", "No database instance is available.", { query });
    }
    const paramsJson = serializeParams(params);
    let raw: string;
    try {
      raw = handle.execute(query, paramsJson);
    } catch (error) {
      throw this.classifyThrown(error, query);
    }
    const envelope = parseWireEnvelope<T>(raw);
    envelopeRows(envelope, query); // throws GRAPH_QUERY_FAILED with the engine message
    return envelope;
  }

  private async executeReadOnly<T>(query: string, params: QueryParams | undefined): Promise<WireEnvelope<T>> {
    this.assertReady();
    assertReadOnlyQuery(query);
    return this.run<T>(query, params);
  }

  // ----- hydration steps ---------------------------------------------------

  private async step(generation: number, signal: AbortSignal | undefined): Promise<void> {
    await this.yieldControl();
    this.assertCurrent(generation, signal);
  }

  private async createIndexes(generation: number, signal: AbortSignal | undefined): Promise<void> {
    this.run(CREATE_INDEX_INTERSECTION_ID, undefined);
    this.run(CREATE_INDEX_GAUGE_HWM_ID, undefined);
    this.onProgress?.({ phase: "indexes", processed: 2, total: 2 });
    await this.step(generation, signal);
  }

  private async loadBatches<R, P>(
    phase: HydrationPhase,
    records: readonly R[],
    query: string,
    toRow: (record: R) => P,
    stat: "nodes_created" | "relationships_created",
    generation: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    for (let start = 0; start < records.length; start += this.batchSize) {
      const rows = records.slice(start, start + this.batchSize).map(toRow);
      const envelope = this.run<WireRow>(query, { rows });
      const created = envelopeStat(envelope, stat);
      if (created !== rows.length) {
        throw new GraphQueryError(
          "GRAPH_HYDRATION_FAILED",
          `Hydration of ${phase} created ${created} of ${rows.length} expected ${stat === "nodes_created" ? "nodes" : "relationships"} in the batch starting at record ${start}.`,
        );
      }
      this.onProgress?.({ phase, processed: start + rows.length, total: records.length });
      await this.step(generation, signal);
    }
  }

  private loadIntersections(asset: GraphAsset, generation: number, signal: AbortSignal | undefined): Promise<void> {
    return this.loadBatches(
      "intersections",
      asset.records.intersections,
      CREATE_INTERSECTIONS,
      (r) => ({
        id: r.id,
        lat: r.lat,
        lon: r.lon,
        component_id: r.component_id,
        is_flooded: r.is_flooded,
        is_lcc: r.is_lcc,
        hwm_count: r.hwm_count,
      }),
      "nodes_created",
      generation,
      signal,
    );
  }

  private loadGauges(asset: GraphAsset, generation: number, signal: AbortSignal | undefined): Promise<void> {
    return this.loadBatches(
      "gauges",
      asset.records.gauges,
      CREATE_GAUGES,
      (r) => ({ hwm_id: r.hwm_id, affected_count: r.affected_count }),
      "nodes_created",
      generation,
      signal,
    );
  }

  private loadRoads(asset: GraphAsset, generation: number, signal: AbortSignal | undefined): Promise<void> {
    return this.loadBatches(
      "roads",
      asset.records.roads,
      CREATE_ROADS,
      (r) => ({ fromId: r.fromId, toId: r.toId, length_m: r.length_m, status: r.status }),
      "relationships_created",
      generation,
      signal,
    );
  }

  private loadFloods(asset: GraphAsset, generation: number, signal: AbortSignal | undefined): Promise<void> {
    return this.loadBatches(
      "floods",
      asset.records.floods,
      CREATE_FLOODS,
      (r) => ({ hwm_id: r.hwm_id, intersectionId: r.intersectionId }),
      "relationships_created",
      generation,
      signal,
    );
  }
}

/** Creates an adapter. Each adapter owns at most one live database handle. */
export function createRelateDbAdapter(options: RelateDbAdapterOptions = {}): RelateDbAdapter {
  return new WasmRelateDbAdapter(options);
}
