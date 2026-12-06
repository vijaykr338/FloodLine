/**
 * Lifecycle model and result type of a graph load attempt.
 *
 * - `LoaderPhase` / `LoaderLifecycle`: the monotonic
 *   `booting -> hydrating -> validating -> ready` progression, with `error`
 *   reachable from any non-terminal phase. `ready` and `error` are terminal
 *   for one loader attempt; a phase can never go backwards, and a failed
 *   attempt can never become ready (a new attempt needs a new lifecycle).
 * - `GraphLoadError`: the single typed failure the loader throws. It carries
 *   a user-readable recovery message, diagnostic detail, the recovery action,
 *   and, for contract mismatches, the full `ContractMismatch` list so the UI
 *   can show it and keep routing and simulation controls disabled.
 * - `ValidatedGraphSession`: what feature code receives once loading
 *   succeeded. It holds the typed snapshot, indexes, manifest, inventory,
 *   map warnings, and the passing validation result. It deliberately has no
 *   RelateDb handle, executor, or query function: after loading, analysis
 *   runs on the typed indexes only.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { ContractMismatch, ContractValidationResult, GraphManifest } from "./graphAssetTypes";
import type { GraphAssetErrorCode } from "./graphAssetSource";
import type { GraphQueryErrorCode, GraphRecoveryAction } from "./graphQueryError";
import type { GraphIndexes, GraphInventory, GraphSnapshot, MapDataWarnings } from "./graphTypes";
import { isAllowedReadOnlyQuery } from "./readOnlyQueries";

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------

export type LoaderPhase = "booting" | "hydrating" | "validating" | "ready" | "error";

/** Forward order of the non-error phases. */
export const LOADER_PHASE_ORDER: readonly Exclude<LoaderPhase, "error">[] = Object.freeze([
  "booting",
  "hydrating",
  "validating",
  "ready",
]);

const NEXT_PHASE: Readonly<Record<LoaderPhase, readonly LoaderPhase[]>> = {
  booting: ["hydrating", "error"],
  hydrating: ["validating", "error"],
  validating: ["ready", "error"],
  ready: [],
  error: [],
};

/**
 * `null` is the state before the attempt starts; only `booting` or `error`
 * (for example an already-aborted signal) may follow it.
 */
export function isLegalPhaseTransition(from: LoaderPhase | null, to: LoaderPhase): boolean {
  if (from === null) return to === "booting" || to === "error";
  return NEXT_PHASE[from].includes(to);
}

export function isTerminalPhase(phase: LoaderPhase | null): boolean {
  return phase === "ready" || phase === "error";
}

/** Progress inside a phase, for boot progress display. `processed <= total`. */
export interface LoaderProgress {
  readonly phase: Exclude<LoaderPhase, "ready" | "error">;
  /** Stable step name: `asset`, a hydration phase (`intersections`, ...), or a validation step. */
  readonly step: string;
  readonly processed: number;
  readonly total: number;
}

/** Emitted once per phase change. `ready` carries the session; `error` carries the typed failure. */
export type LoaderPhaseEvent =
  | { readonly phase: "booting" | "hydrating" | "validating"; readonly previous: LoaderPhase | null }
  | { readonly phase: "ready"; readonly previous: LoaderPhase; readonly session: ValidatedGraphSession }
  | { readonly phase: "error"; readonly previous: LoaderPhase | null; readonly error: GraphLoadError };

export interface LoaderLifecycleCallbacks {
  readonly onPhase?: (event: LoaderPhaseEvent) => void;
  readonly onProgress?: (progress: LoaderProgress) => void;
}

/**
 * Enforces the monotonic phase order for one load attempt and forwards
 * events. A throwing callback never breaks loading: UI listener bugs must not
 * turn a good load into a failure or leave a half-reported state.
 */
export class LoaderLifecycle {
  private phase: LoaderPhase | null = null;

  constructor(private readonly callbacks: LoaderLifecycleCallbacks = {}) {}

  get current(): LoaderPhase | null {
    return this.phase;
  }

  get terminal(): boolean {
    return isTerminalPhase(this.phase);
  }

  /** Moves to `booting`, `hydrating`, or `validating`. Throws on an illegal (backward, repeated, or post-terminal) move. */
  enter(phase: "booting" | "hydrating" | "validating"): void {
    const previous = this.transition(phase);
    this.emit({ phase, previous });
  }

  /** Moves to `ready`. Call only after every readiness precondition passed. */
  ready(session: ValidatedGraphSession): void {
    const previous = this.transition("ready");
    this.emit({ phase: "ready", previous: previous as LoaderPhase, session });
  }

  /** Moves to `error` from any non-terminal phase; ignored once terminal so the first failure is kept. */
  fail(error: GraphLoadError): void {
    if (this.terminal) return;
    const previous = this.transition("error");
    this.emit({ phase: "error", previous, error });
  }

  /** Reports progress inside the current phase; dropped when the phase has moved on or ended. */
  progress(progress: LoaderProgress): void {
    if (this.phase !== progress.phase) return;
    try {
      this.callbacks.onProgress?.(progress);
    } catch {
      // Listener failures are ignored.
    }
  }

  private transition(to: LoaderPhase): LoaderPhase | null {
    const from = this.phase;
    if (!isLegalPhaseTransition(from, to)) {
      throw new Error(`Illegal graph loader phase transition: ${from ?? "(start)"} -> ${to}`);
    }
    this.phase = to;
    return from;
  }

  private emit(event: LoaderPhaseEvent): void {
    try {
      this.callbacks.onPhase?.(event);
    } catch {
      // Listener failures are ignored.
    }
  }
}

// ---------------------------------------------------------------------------
// Typed failure
// ---------------------------------------------------------------------------

export type GraphLoadErrorKind =
  /** The caller's `AbortSignal` fired. */
  | "aborted"
  /** Manifest/records fetch, parse, provenance, or hash failure (`GRAPH_ASSET_*`). */
  | "asset"
  /** WebAssembly initialization failed or the instance trapped. */
  | "wasm"
  /** A graph query failed or was rejected. */
  | "query"
  /** Hydration into the in-memory database failed. */
  | "hydration"
  /** The loaded graph differs from the audited contract; `mismatches` lists every difference. */
  | "contract-mismatch"
  /** The records could not be built into a typed snapshot. */
  | "snapshot"
  /** Index construction failed. */
  | "index"
  | "unexpected";

export type GraphLoadErrorCode =
  | GraphAssetErrorCode
  | GraphQueryErrorCode
  | "GRAPH_LOAD_ABORTED"
  | "GRAPH_CONTRACT_MISMATCH"
  | "GRAPH_SNAPSHOT_INVALID"
  | "GRAPH_INDEX_FAILED"
  | "GRAPH_LOAD_FAILED";

export interface GraphLoadErrorInit {
  readonly code: GraphLoadErrorCode;
  readonly kind: GraphLoadErrorKind;
  /** Phase the attempt was in when it failed; `null` before it started. */
  readonly phase: LoaderPhase | null;
  /** Technical message (kept in `Error.message` for diagnostics). */
  readonly message: string;
  /** Short message safe to show to a user. */
  readonly userMessage: string;
  readonly recovery: GraphRecoveryAction;
  readonly diagnostics?: readonly string[];
  readonly mismatches?: readonly ContractMismatch[];
  readonly cause?: unknown;
}

export class GraphLoadError extends Error {
  override readonly name = "GraphLoadError";
  readonly code: GraphLoadErrorCode;
  readonly kind: GraphLoadErrorKind;
  readonly phase: LoaderPhase | null;
  readonly userMessage: string;
  /** What the user or the app can do next (`reload`, `fresh-instance`, `retry`, or `none`). */
  readonly recovery: GraphRecoveryAction;
  /** Technical lines for diagnostic output; never contains record contents. */
  readonly diagnostics: readonly string[];
  /** Every contract difference when `kind === "contract-mismatch"`; empty otherwise. */
  readonly mismatches: readonly ContractMismatch[];

  constructor(init: GraphLoadErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.code = init.code;
    this.kind = init.kind;
    this.phase = init.phase;
    this.userMessage = init.userMessage;
    this.recovery = init.recovery;
    this.diagnostics = Object.freeze([...(init.diagnostics ?? [])]);
    this.mismatches = Object.freeze([...(init.mismatches ?? [])]);
  }

  /** True when the graph loaded but differs from the audited contract (`mismatches` is non-empty). */
  get isContractMismatch(): boolean {
    return this.kind === "contract-mismatch";
  }
}

export function isGraphLoadError(value: unknown): value is GraphLoadError {
  return value instanceof GraphLoadError;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/** Thrown when a disposed session's data is read. */
export class GraphSessionDisposedError extends Error {
  constructor() {
    super("The graph session was disposed; its data is no longer available.");
    this.name = "GraphSessionDisposedError";
  }
}

/**
 * The only graph object feature code receives. Everything here is derived,
 * immutable data: there is no database handle and no way to run a query.
 * Reading data from a disposed session throws `GraphSessionDisposedError`.
 */
export interface ValidatedGraphSession {
  readonly snapshot: GraphSnapshot;
  readonly indexes: GraphIndexes;
  readonly manifest: GraphManifest;
  readonly inventory: GraphInventory;
  /** Entities the map must omit because of unrenderable coordinates. */
  readonly mapWarnings: MapDataWarnings;
  /** The passing contract validation (`ok === true`, no mismatches). */
  readonly validation: ContractValidationResult;
  readonly disposed: boolean;
  /**
   * Runs one allowlisted read-only query (see `readOnlyQueries.ts`) on the graph database and resolves
   * its rows. Any other query text is rejected before it reaches the database.
   */
  runReadOnlyQuery(query: string, params: Readonly<Record<string, unknown>>): Promise<readonly Record<string, unknown>[]>;
  /** Releases the database and drops all data references. Idempotent. */
  dispose(): void;
}

export interface ValidatedGraphSessionParts {
  readonly snapshot: GraphSnapshot;
  readonly indexes: GraphIndexes;
  readonly manifest: GraphManifest;
  readonly validation: ContractValidationResult;
  /** Read-only query access to the database that holds the graph; absent when no database is attached. */
  readonly readOnlyQuery?: (query: string, params: Readonly<Record<string, unknown>>) => Promise<readonly Record<string, unknown>[]>;
}

class ValidatedGraphSessionImpl implements ValidatedGraphSession {
  private parts: ValidatedGraphSessionParts | null;
  private release: (() => void) | null;

  constructor(parts: ValidatedGraphSessionParts, release: () => void) {
    this.parts = parts;
    this.release = release;
  }

  private get live(): ValidatedGraphSessionParts {
    if (this.parts === null) throw new GraphSessionDisposedError();
    return this.parts;
  }

  get snapshot(): GraphSnapshot {
    return this.live.snapshot;
  }
  get indexes(): GraphIndexes {
    return this.live.indexes;
  }
  get manifest(): GraphManifest {
    return this.live.manifest;
  }
  get inventory(): GraphInventory {
    return this.live.snapshot.inventory;
  }
  get mapWarnings(): MapDataWarnings {
    return this.live.indexes.mapWarnings;
  }
  get validation(): ContractValidationResult {
    return this.live.validation;
  }
  get disposed(): boolean {
    return this.parts === null;
  }

  async runReadOnlyQuery(query: string, params: Readonly<Record<string, unknown>>): Promise<readonly Record<string, unknown>[]> {
    const live = this.live;
    // Reject unknown query text first, whether or not a database is attached.
    if (!isAllowedReadOnlyQuery(query)) {
      throw new RangeError("Only the allowlisted read-only graph queries can run on a graph session.");
    }
    if (live.readOnlyQuery === undefined) throw new Error("This graph session has no database attached for queries.");
    return live.readOnlyQuery(query, params);
  }

  dispose(): void {
    const release = this.release;
    this.parts = null;
    this.release = null;
    if (release === null) return;
    try {
      release();
    } catch {
      // Releasing a broken database must not throw into teardown.
    }
  }
}

/**
 * Creates the session. `release` frees the underlying database (the loader
 * passes the adapter's `dispose`); it runs once, on the first `dispose()`.
 * The validation result must be passing: a session never represents a graph
 * that failed the contract.
 */
export function createValidatedGraphSession(
  parts: ValidatedGraphSessionParts,
  release: () => void,
): ValidatedGraphSession {
  if (!parts.validation.ok || parts.validation.mismatches.length > 0) {
    throw new Error("A ValidatedGraphSession requires a passing contract validation.");
  }
  return new ValidatedGraphSessionImpl(parts, release);
}
