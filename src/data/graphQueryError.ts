/**
 * Typed errors for everything that can go wrong between the application and
 * the RelateDB/WASM instance: WASM initialization, engine errors reported in
 * a wire envelope, unusable (trapped) instances, and hydration failures.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */

/**
 * How the application can get back to a working graph after the failure.
 *
 * - `reload`: the WebAssembly instance cannot be replaced in this page; the
 *   user must reload the page.
 * - `fresh-instance`: a brand-new instance (for example a new worker) can be
 *   created and hydrated again without a reload.
 * - `retry`: the failure did not poison the instance; a new load attempt may
 *   succeed (for example a transient initialization failure).
 * - `none`: nothing to recover; the caller made a usage error.
 */
export type GraphRecoveryAction = "reload" | "fresh-instance" | "retry" | "none";

export type GraphQueryErrorCode =
  /** The engine reported an error in the wire envelope, or a call threw a non-trap error. */
  | "GRAPH_QUERY_FAILED"
  /** The read-only executor refused a statement that could modify the graph. */
  | "GRAPH_QUERY_REJECTED"
  /** A query parameter cannot be represented safely in JSON. */
  | "GRAPH_QUERY_PARAMS_INVALID"
  /** The engine returned something that is not a valid wire envelope. */
  | "GRAPH_WIRE_INVALID"
  /** `init()` (WASM download, compile, or instantiate) failed. */
  | "GRAPH_WASM_INIT_FAILED"
  /** A call trapped the WebAssembly instance; the instance was discarded. */
  | "GRAPH_WASM_TRAP"
  /** A call was attempted on an instance that previously trapped. */
  | "GRAPH_WASM_UNUSABLE"
  /** A new instance was requested but the trapped module can only be replaced by a page reload. */
  | "GRAPH_WASM_RELOAD_REQUIRED"
  /** The database has not been hydrated (or hydration is still running). */
  | "GRAPH_DB_NOT_READY"
  /** The adapter was disposed. */
  | "GRAPH_DB_DISPOSED"
  /** Hydration failed; the partially loaded database was discarded. */
  | "GRAPH_HYDRATION_FAILED"
  /** Hydration was aborted through its `AbortSignal`. */
  | "GRAPH_HYDRATION_ABORTED"
  /** `validateContract()` was called but no contract validator was supplied. */
  | "GRAPH_CONTRACT_VALIDATOR_MISSING";

const DEFAULT_RECOVERY: Readonly<Record<GraphQueryErrorCode, GraphRecoveryAction>> = {
  GRAPH_QUERY_FAILED: "none",
  GRAPH_QUERY_REJECTED: "none",
  GRAPH_QUERY_PARAMS_INVALID: "none",
  GRAPH_WIRE_INVALID: "reload",
  GRAPH_WASM_INIT_FAILED: "retry",
  GRAPH_WASM_TRAP: "reload",
  GRAPH_WASM_UNUSABLE: "reload",
  GRAPH_WASM_RELOAD_REQUIRED: "reload",
  GRAPH_DB_NOT_READY: "none",
  GRAPH_DB_DISPOSED: "none",
  GRAPH_HYDRATION_FAILED: "retry",
  GRAPH_HYDRATION_ABORTED: "retry",
  GRAPH_CONTRACT_VALIDATOR_MISSING: "none",
};

const DEFAULT_USER_MESSAGE: Readonly<Record<GraphQueryErrorCode, string>> = {
  GRAPH_QUERY_FAILED: "The graph engine could not run a query. Reload the page and try again.",
  GRAPH_QUERY_REJECTED: "The graph is read-only; the requested operation is not allowed.",
  GRAPH_QUERY_PARAMS_INVALID: "A graph query was given a value that cannot be sent to the engine.",
  GRAPH_WIRE_INVALID: "The graph engine returned an unreadable response. Reload the page to continue.",
  GRAPH_WASM_INIT_FAILED:
    "The graph engine could not start in this browser. Check your connection and try again.",
  GRAPH_WASM_TRAP:
    "The graph engine stopped unexpectedly and cannot be used any more. Reload the page to continue.",
  GRAPH_WASM_UNUSABLE:
    "The graph engine stopped unexpectedly and cannot be used any more. Reload the page to continue.",
  GRAPH_WASM_RELOAD_REQUIRED:
    "The graph engine stopped unexpectedly and cannot be restarted. Reload the page to continue.",
  GRAPH_DB_NOT_READY: "The graph is not loaded yet.",
  GRAPH_DB_DISPOSED: "The graph session was closed. Reload the page to start a new session.",
  GRAPH_HYDRATION_FAILED: "The graph could not be loaded into the browser. Try again.",
  GRAPH_HYDRATION_ABORTED: "Loading the graph was cancelled.",
  GRAPH_CONTRACT_VALIDATOR_MISSING: "The graph cannot be verified because no validator is configured.",
};

export interface GraphQueryErrorOptions {
  readonly cause?: unknown;
  /** Overrides the default recovery action for the code. */
  readonly recovery?: GraphRecoveryAction;
  /** Overrides the default user-readable message for the code. */
  readonly userMessage?: string;
  /** The Cypher text that was running (never contains data values; values are parameters). */
  readonly query?: string;
}

export class GraphQueryError extends Error {
  override readonly name = "GraphQueryError";
  readonly code: GraphQueryErrorCode;
  readonly recovery: GraphRecoveryAction;
  /** Short message safe to show to a user. `message` keeps the technical detail for diagnostics. */
  readonly userMessage: string;
  readonly query: string | undefined;

  constructor(code: GraphQueryErrorCode, message: string, options: GraphQueryErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.recovery = options.recovery ?? DEFAULT_RECOVERY[code];
    this.userMessage = options.userMessage ?? DEFAULT_USER_MESSAGE[code];
    this.query = options.query;
  }

  /** True when the error means the WASM instance is dead and must not be used again. */
  get isTrap(): boolean {
    return this.code === "GRAPH_WASM_TRAP" || this.code === "GRAPH_WASM_UNUSABLE";
  }
}

export function isGraphQueryError(value: unknown): value is GraphQueryError {
  return value instanceof GraphQueryError;
}

/** Message text of an unknown thrown value, for diagnostics. */
export function describeUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}
