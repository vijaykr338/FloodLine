/**
 * `GraphDataLoader`: loads the verified graph asset, hydrates a fresh
 * in-memory RelateDB/WASM database, validates the audited contract, builds the
 * typed snapshot and indexes, and returns a `ValidatedGraphSession`.
 *
 * One `loadAndValidate()` call is one attempt with its own lifecycle:
 *
 *   booting (load + verify asset)
 *     -> hydrating (WASM init + database hydration)
 *     -> validating (contract check, snapshot, indexes)
 *     -> ready
 *
 * Phases only move forward and `error` is terminal. `ready` is reported (and
 * the session returned) only after hydration, contract validation, snapshot
 * creation, and index construction all succeeded. Any failure disposes the
 * adapter, drops the loaded records, reports `error` once, and throws a
 * `GraphLoadError` that carries the user message, diagnostics, recovery
 * action, and (for contract mismatches) the full mismatch list.
 *
 * The RelateDB handle never leaves this module's adapter: the session has no
 * executor.
 *
 * Seams for tests: `source` (asset loading), `adapterFactory` (adapter
 * construction, e.g. a fake or a real adapter with `wasmInput` bytes), and
 * `contractValidator`.
 *
 * Pure of React and Leaflet.
 */
import { graphContractValidator } from "./contractValidator";
import { createGraphAssetSource, isGraphAssetError } from "./graphAssetSource";
import type { GraphAssetError, GraphSource } from "./graphAssetSource";
import type { ContractMismatch, GraphAsset } from "./graphAssetTypes";
import { buildGraphIndexes, GraphIndexError } from "./graphIndexes";
import { describeUnknownError, isGraphQueryError } from "./graphQueryError";
import type { GraphQueryError, GraphQueryErrorCode, GraphRecoveryAction } from "./graphQueryError";
import { buildGraphSnapshot } from "./graphSnapshot";
import { createRelateDbAdapter, createRelateWasmModule } from "./relateDbAdapter";
import type {
  GraphContractValidator,
  HydrationProgress,
  RelateDbAdapter,
  RelateWasmModule,
} from "./relateDbAdapter";
import {
  GraphLoadError,
  LoaderLifecycle,
  createValidatedGraphSession,
  isGraphLoadError,
} from "./validatedGraphSession";
import type {
  GraphLoadErrorKind,
  LoaderLifecycleCallbacks,
  LoaderPhase,
  ValidatedGraphSession,
} from "./validatedGraphSession";

export interface GraphDataLoader {
  loadAndValidate(signal?: AbortSignal): Promise<ValidatedGraphSession>;
}

/** What the loader gives the adapter factory; pass both through to `createRelateDbAdapter`. */
export interface GraphLoaderAdapterOptions {
  readonly contractValidator: GraphContractValidator;
  readonly onProgress: (progress: HydrationProgress) => void;
}

export type RelateDbAdapterFactory = (options: GraphLoaderAdapterOptions) => RelateDbAdapter;

export interface GraphDataLoaderOptions extends LoaderLifecycleCallbacks {
  /** Asset source. Defaults to the same-origin `createGraphAssetSource()`. */
  readonly source?: GraphSource;
  /**
   * Builds the adapter for one attempt. Defaults to a real adapter on the
   * shared WASM module. Tests pass fakes, or a real adapter built on
   * `createRelateWasmModule({ wasmInput })`.
   */
  readonly adapterFactory?: RelateDbAdapterFactory;
  /** Contract validator handed to the factory. Defaults to the audited `graphContractValidator`. */
  readonly contractValidator?: GraphContractValidator;
}

/** Number of steps reported while in the `validating` phase. */
const VALIDATION_STEPS = 3;
const MAX_DIAGNOSTIC_MISMATCHES = 25;
const MAX_QUERY_DIAGNOSTIC_LENGTH = 160;

// The WebAssembly instance is process-wide, so the module that remembers a
// trap must be shared by every loader and every attempt on this page.
let sharedWasmModule: RelateWasmModule | undefined;
function defaultWasmModule(): RelateWasmModule {
  sharedWasmModule ??= createRelateWasmModule();
  return sharedWasmModule;
}

const defaultAdapterFactory: RelateDbAdapterFactory = (options) =>
  createRelateDbAdapter({ ...options, module: defaultWasmModule() });

export function createGraphDataLoader(options: GraphDataLoaderOptions = {}): GraphDataLoader {
  const contractValidator = options.contractValidator ?? graphContractValidator;
  const adapterFactory = options.adapterFactory ?? defaultAdapterFactory;

  return {
    async loadAndValidate(signal?: AbortSignal): Promise<ValidatedGraphSession> {
      const lifecycle = new LoaderLifecycle(options);
      // Everything partially loaded lives in these two variables and is cleared on failure.
      let asset: GraphAsset | undefined;
      let adapter: RelateDbAdapter | undefined;

      try {
        throwIfAborted(signal, lifecycle);

        // booting: load and verify the asset
        lifecycle.enter("booting");
        lifecycle.progress({ phase: "booting", step: "asset", processed: 0, total: 1 });
        const source = options.source ?? createGraphAssetSource();
        asset = await source.load(signal);
        throwIfAborted(signal, lifecycle);
        lifecycle.progress({ phase: "booting", step: "asset", processed: 1, total: 1 });

        // hydrating: initialize WASM and hydrate a fresh database
        lifecycle.enter("hydrating");
        adapter = adapterFactory({
          contractValidator,
          onProgress: (progress) =>
            lifecycle.progress({ phase: "hydrating", step: progress.phase, processed: progress.processed, total: progress.total }),
        });
        await adapter.hydrate(asset, signal);
        throwIfAborted(signal, lifecycle);

        // validating: contract, snapshot, indexes
        lifecycle.enter("validating");
        lifecycle.progress({ phase: "validating", step: "contract", processed: 0, total: VALIDATION_STEPS });
        const validation = await adapter.validateContract();
        throwIfAborted(signal, lifecycle);
        if (!validation.ok || validation.mismatches.length > 0) {
          throw contractMismatchError(validation.mismatches, lifecycle.current);
        }

        lifecycle.progress({ phase: "validating", step: "snapshot", processed: 1, total: VALIDATION_STEPS });
        const built = buildGraphSnapshot(asset.records, asset.manifest);
        if (!built.ok) throw snapshotError(built.report, lifecycle.current);

        lifecycle.progress({ phase: "validating", step: "indexes", processed: 2, total: VALIDATION_STEPS });
        const indexes = buildGraphIndexes(built.snapshot);
        lifecycle.progress({ phase: "validating", step: "indexes", processed: 3, total: VALIDATION_STEPS });
        throwIfAborted(signal, lifecycle);

        // ready: every precondition has passed
        const owned = adapter;
        const session = createValidatedGraphSession(
          {
            snapshot: built.snapshot,
            indexes,
            manifest: asset.manifest,
            validation,
            // Read-only: the session only forwards allowlisted query text (see validatedGraphSession).
            readOnlyQuery: (query, params) => owned.executor.execute<Record<string, unknown>>(query, params as never),
          },
          () => owned.dispose(),
        );
        // Records now live only in the snapshot and indexes; the raw asset is not retained.
        asset = undefined;
        adapter = undefined;
        lifecycle.ready(session);
        return session;
      } catch (thrown) {
        const error = toGraphLoadError(thrown, lifecycle.current);
        // Clear all partially loaded state before reporting the failure.
        asset = undefined;
        disposeQuietly(adapter);
        adapter = undefined;
        lifecycle.fail(error);
        throw error;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Error construction
// ---------------------------------------------------------------------------

function disposeQuietly(adapter: RelateDbAdapter | undefined): void {
  if (adapter === undefined) return;
  try {
    adapter.dispose();
  } catch {
    // Disposal must never mask the original failure.
  }
}

function abortedError(phase: LoaderPhase | null, cause?: unknown): GraphLoadError {
  return new GraphLoadError({
    code: "GRAPH_LOAD_ABORTED",
    kind: "aborted",
    phase,
    message: "Loading the graph was cancelled.",
    userMessage: "Loading the graph was cancelled.",
    recovery: "retry",
    cause,
  });
}

function throwIfAborted(signal: AbortSignal | undefined, lifecycle: LoaderLifecycle): void {
  if (signal?.aborted === true) throw abortedError(lifecycle.current, signal.reason);
}

function describeCauses(error: unknown): string[] {
  const lines: string[] = [];
  let cause: unknown = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; cause !== undefined && depth < 3; depth += 1) {
    lines.push(`cause: ${describeUnknownError(cause)}`);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return lines;
}

function contractMismatchError(mismatches: readonly ContractMismatch[], phase: LoaderPhase | null): GraphLoadError {
  const count = mismatches.length;
  const shown = mismatches.slice(0, MAX_DIAGNOSTIC_MISMATCHES).map(
    (m) => `${m.path}: expected ${String(m.expected)}, actual ${m.actual === null ? "missing" : String(m.actual)}`,
  );
  if (count > shown.length) shown.push(`... and ${count - shown.length} more differences`);
  return new GraphLoadError({
    code: "GRAPH_CONTRACT_MISMATCH",
    kind: "contract-mismatch",
    phase,
    message: `The loaded graph differs from the audited contract in ${count} ${count === 1 ? "place" : "places"}.`,
    userMessage:
      count === 0
        ? "The loaded graph could not be confirmed against the audited data contract. Routing and simulation are disabled."
        : `The loaded graph differs from the audited data contract (${count} ${count === 1 ? "difference" : "differences"}). Routing and simulation are disabled.`,
    recovery: "none",
    diagnostics: shown,
    mismatches,
  });
}

function snapshotError(
  report: { readonly totalIssueCount: number; readonly issues: readonly { readonly message: string }[] },
  phase: LoaderPhase | null,
): GraphLoadError {
  const lines = report.issues.map((issue) => issue.message);
  if (report.totalIssueCount > lines.length) lines.push(`... and ${report.totalIssueCount - lines.length} more issues`);
  return new GraphLoadError({
    code: "GRAPH_SNAPSHOT_INVALID",
    kind: "snapshot",
    phase,
    message: `The graph records failed validation with ${report.totalIssueCount} issue(s).`,
    userMessage: "The graph data failed validation and was not loaded. Routing and simulation are disabled.",
    recovery: "none",
    diagnostics: lines,
  });
}

const ASSET_RECOVERY: Readonly<Record<GraphAssetError["code"], GraphRecoveryAction>> = {
  GRAPH_ASSET_ABORTED: "retry",
  GRAPH_ASSET_FETCH_FAILED: "retry",
  GRAPH_ASSET_JSON_INVALID: "reload",
  GRAPH_ASSET_MANIFEST_INVALID: "reload",
  GRAPH_ASSET_MANIFEST_MISMATCH: "reload",
  GRAPH_ASSET_SCHEMA_MISMATCH: "reload",
  GRAPH_ASSET_HASH_MISMATCH: "reload",
  GRAPH_ASSET_HASH_UNAVAILABLE: "none",
};

function assetUserMessage(code: GraphAssetError["code"]): string {
  switch (code) {
    case "GRAPH_ASSET_FETCH_FAILED":
      return "The graph data could not be downloaded. Check your connection and try again.";
    case "GRAPH_ASSET_HASH_UNAVAILABLE":
      return "The graph data cannot be verified in this browser context. Open the app over HTTPS or on localhost.";
    case "GRAPH_ASSET_ABORTED":
      return "Loading the graph was cancelled.";
    default:
      return "The graph data failed verification and was not loaded. Reload the page to fetch it again.";
  }
}

function queryKind(code: GraphQueryErrorCode): GraphLoadErrorKind {
  switch (code) {
    case "GRAPH_WASM_INIT_FAILED":
    case "GRAPH_WASM_TRAP":
    case "GRAPH_WASM_UNUSABLE":
    case "GRAPH_WASM_RELOAD_REQUIRED":
    case "GRAPH_WIRE_INVALID":
      return "wasm";
    case "GRAPH_HYDRATION_FAILED":
      return "hydration";
    case "GRAPH_HYDRATION_ABORTED":
      return "aborted";
    default:
      return "query";
  }
}

function queryDiagnostics(error: GraphQueryError): string[] {
  const lines = [`code: ${error.code}`, error.message];
  if (error.query !== undefined) {
    const firstLine = (error.query.split("\n")[0] ?? "").slice(0, MAX_QUERY_DIAGNOSTIC_LENGTH);
    lines.push(`query: ${firstLine}`);
  }
  return [...lines, ...describeCauses(error)];
}

/** Maps anything thrown during an attempt to the single typed failure. */
function toGraphLoadError(thrown: unknown, phase: LoaderPhase | null): GraphLoadError {
  if (isGraphLoadError(thrown)) return thrown;

  if (isGraphAssetError(thrown)) {
    if (thrown.code === "GRAPH_ASSET_ABORTED") return abortedError(phase, thrown);
    return new GraphLoadError({
      code: thrown.code,
      kind: "asset",
      phase,
      message: thrown.message,
      userMessage: assetUserMessage(thrown.code),
      recovery: ASSET_RECOVERY[thrown.code],
      diagnostics: [`code: ${thrown.code}`, thrown.message, ...thrown.details, ...describeCauses(thrown)],
      cause: thrown,
    });
  }

  if (isGraphQueryError(thrown)) {
    const kind = queryKind(thrown.code);
    if (kind === "aborted") return abortedError(phase, thrown);
    return new GraphLoadError({
      code: thrown.code,
      kind,
      phase,
      message: thrown.message,
      userMessage: thrown.userMessage,
      recovery: thrown.recovery,
      diagnostics: queryDiagnostics(thrown),
      cause: thrown,
    });
  }

  if (thrown instanceof GraphIndexError) {
    return new GraphLoadError({
      code: "GRAPH_INDEX_FAILED",
      kind: "index",
      phase,
      message: thrown.message,
      userMessage: "The graph data could not be indexed. Routing and simulation are disabled.",
      recovery: "none",
      diagnostics: [thrown.message],
      cause: thrown,
    });
  }

  return new GraphLoadError({
    code: "GRAPH_LOAD_FAILED",
    kind: "unexpected",
    phase,
    message: `Graph loading failed unexpectedly: ${describeUnknownError(thrown)}`,
    userMessage: "The graph could not be loaded because of an unexpected error. Reload the page and try again.",
    recovery: "reload",
    diagnostics: [describeUnknownError(thrown), ...describeCauses(thrown)],
    cause: thrown,
  });
}
