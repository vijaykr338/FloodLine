/**
 * JSON wire-envelope handling for `RelateDb.execute(query, paramsJson)`.
 *
 * Verified against `@relate/relate-wasm@1.5.0`:
 * - success: `{columns, columnTypes, rows, stats, notifications, ..., error: null}`;
 * - engine error: `{columns: [], rows: [], stats: {}, error: "<message>"}` (not thrown);
 * - a missing parameter is an engine error (`ParameterMissing`), never `null`;
 * - JSON numbers carry no int/float distinction (`0.0` is sent as `0` and is
 *   stored as INTEGER), so callers that need FLOAT must use `toFloat($x)` in
 *   Cypher; result floats like `1.0` come back as `1`, so use `columnTypes`
 *   when the distinction matters.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import { GraphQueryError, describeUnknownError } from "./graphQueryError";

export type WireRow = Record<string, unknown>;

export interface WireEnvelope<T = WireRow> {
  readonly columns: readonly string[];
  /** Engine-stamped per-column type names (`INTEGER`, `FLOAT`, `STRING`, ...), when reported. */
  readonly columnTypes?: readonly string[];
  readonly rows: readonly T[];
  readonly stats?: Readonly<Record<string, number>>;
  readonly notifications?: readonly Readonly<Record<string, unknown>>[];
  readonly elapsed_ms?: number;
  readonly error?: string | null;
}

export type QueryParams = Readonly<Record<string, unknown>>;

/**
 * Serializes query parameters for `execute(query, paramsJson)`.
 *
 * Returns `null` when there are no parameters. Rejects values that JSON would
 * silently corrupt: non-finite numbers (become `null`), integers beyond the
 * safe range (lose precision), and `bigint` (not serializable).
 */
export function serializeParams(params?: QueryParams | null): string | null {
  if (params === undefined || params === null) return null;
  if (typeof params !== "object" || Array.isArray(params)) {
    throw new GraphQueryError("GRAPH_QUERY_PARAMS_INVALID", "Query parameters must be a plain object.");
  }
  if (Object.keys(params).length === 0) return null;
  try {
    return JSON.stringify(params, (key, value: unknown) => {
      if (typeof value === "number") {
        if (!Number.isFinite(value)) {
          throw new TypeError(`parameter "${key}" is not a finite number`);
        }
        if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
          throw new TypeError(`parameter "${key}" is an integer beyond the safe range`);
        }
      }
      if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol") {
        throw new TypeError(`parameter "${key}" has unsupported type ${typeof value}`);
      }
      return value;
    });
  } catch (error) {
    throw new GraphQueryError(
      "GRAPH_QUERY_PARAMS_INVALID",
      `Query parameters cannot be serialized: ${describeUnknownError(error)}`,
      { cause: error },
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses and structurally checks a wire envelope. Does NOT interpret
 * `error`; an envelope that carries an engine error is returned as-is so the
 * caller can decide (see {@link envelopeRows}).
 *
 * @throws GraphQueryError `GRAPH_WIRE_INVALID` when the text is not JSON or
 *   lacks `columns`/`rows` arrays.
 */
export function parseWireEnvelope<T = WireRow>(json: string): WireEnvelope<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new GraphQueryError("GRAPH_WIRE_INVALID", `Wire envelope is not valid JSON: ${describeUnknownError(error)}`, {
      cause: error,
    });
  }
  if (!isRecord(parsed)) {
    throw new GraphQueryError("GRAPH_WIRE_INVALID", "Wire envelope is not a JSON object.");
  }
  const { columns, rows, error } = parsed;
  if (!Array.isArray(columns) || !Array.isArray(rows)) {
    throw new GraphQueryError("GRAPH_WIRE_INVALID", "Wire envelope is missing its `columns` or `rows` array.");
  }
  if (error !== undefined && error !== null && typeof error !== "string") {
    throw new GraphQueryError("GRAPH_WIRE_INVALID", "Wire envelope `error` is neither null nor a string.");
  }
  return parsed as unknown as WireEnvelope<T>;
}

/** The engine error message carried by an envelope, or `null` when it succeeded. */
export function envelopeError(envelope: WireEnvelope<unknown>): string | null {
  return typeof envelope.error === "string" && envelope.error.length > 0 ? envelope.error : null;
}

/**
 * Returns the rows of a successful envelope.
 *
 * @throws GraphQueryError `GRAPH_QUERY_FAILED` carrying the engine message
 *   when the envelope has an `error`.
 */
export function envelopeRows<T>(envelope: WireEnvelope<T>, query?: string): readonly T[] {
  const message = envelopeError(envelope);
  if (message !== null) {
    throw new GraphQueryError("GRAPH_QUERY_FAILED", message, query === undefined ? {} : { query });
  }
  return envelope.rows;
}

/** Number from `stats` (0 when absent), e.g. `nodes_created`. */
export function envelopeStat(envelope: WireEnvelope<unknown>, name: string): number {
  const value = envelope.stats?.[name];
  return typeof value === "number" ? value : 0;
}
