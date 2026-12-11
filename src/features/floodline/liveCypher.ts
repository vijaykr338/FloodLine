/**
 * The "Live RelateDB Cypher" state: the last allowlisted query the app ran against the graph
 * database, its parameters, its measured time, and its result. The Command Center shows this
 * exactly; nothing here fabricates a result.
 */
import { INCIDENT_ROADS_QUERY } from "../../data/readOnlyQueries";

export type ReadOnlyRunner = (
  query: string,
  params: Readonly<Record<string, unknown>>,
) => Promise<readonly Record<string, unknown>[]>;

export interface LiveCypherState {
  readonly status: "idle" | "running" | "done" | "error";
  readonly query: string;
  /** The parameter values, as they were sent. */
  readonly params: Readonly<Record<string, unknown>>;
  /** Measured wall time of the last run, in milliseconds. */
  readonly ms: number | null;
  /** The rows the database returned for the last successful run, exactly as received. */
  readonly rows: readonly Record<string, unknown>[] | null;
  /** `roadsIncidentToDisabled` from the last successful run. */
  readonly roadsIncidentToDisabled: number | null;
  readonly error: string | null;
  /** How many times the query has run this session; increases on every instruction. */
  readonly runs: number;
  /** What caused the last run, for example `command: restore all` or `page load`. */
  readonly trigger: string;
}

export const IDLE_CYPHER: LiveCypherState = Object.freeze({
  status: "idle",
  query: INCIDENT_ROADS_QUERY,
  params: Object.freeze({ disabled: [] }),
  ms: null,
  rows: null,
  roadsIncidentToDisabled: null,
  error: null,
  runs: 0,
  trigger: "page load",
});

/** A run request: the counter increases each time, so every instruction re-runs the query. */
export interface CypherRequest {
  readonly id: number;
  readonly trigger: string;
}

/** The parameters the incident-road query is sent with: the closed intersection ids, sorted. */
function incidentRoadsParams(disabledIds: readonly number[]): Readonly<Record<string, unknown>> {
  return Object.freeze({ disabled: [...disabledIds].sort((a, b) => a - b) });
}

/**
 * The state shown while a run is in flight: the query, parameters, and trigger of the run that is
 * starting, with no time or result yet. The previous run's result is not carried over, so the panel
 * never pairs new parameters with an old result.
 */
export function beginIncidentRoadsRun(disabledIds: readonly number[], request: CypherRequest): LiveCypherState {
  return {
    status: "running",
    query: INCIDENT_ROADS_QUERY,
    params: incidentRoadsParams(disabledIds),
    ms: null,
    rows: null,
    roadsIncidentToDisabled: null,
    error: null,
    runs: request.id,
    trigger: request.trigger,
  };
}

/**
 * Runs the incident-road count for the disabled intersections on the graph database and returns the
 * resulting state. Never throws: a failed run is reported in `error`.
 */
export async function runIncidentRoadsQuery(
  run: ReadOnlyRunner,
  disabledIds: readonly number[],
  request: CypherRequest = { id: 0, trigger: "page load" },
): Promise<LiveCypherState> {
  const params = incidentRoadsParams(disabledIds);
  const started = performance.now();
  const base = { query: INCIDENT_ROADS_QUERY, params, runs: request.id, trigger: request.trigger };
  try {
    const rows = await run(INCIDENT_ROADS_QUERY, params);
    const ms = performance.now() - started;
    const raw = rows[0]?.["roadsIncidentToDisabled"];
    const count = typeof raw === "number" ? raw : typeof raw === "bigint" ? Number(raw) : Number.NaN;
    if (!Number.isFinite(count)) {
      return { ...base, status: "error", ms, rows, roadsIncidentToDisabled: null, error: "The query returned no count." };
    }
    return { ...base, status: "done", ms, rows, roadsIncidentToDisabled: count, error: null };
  } catch (thrown) {
    const ms = performance.now() - started;
    const message = thrown instanceof Error ? thrown.message : "The query failed.";
    return { ...base, status: "error", ms, rows: null, roadsIncidentToDisabled: null, error: message };
  }
}

/** The query and its parameters on one line each, for the monospace box. */
export function describeCypherCall(state: LiveCypherState): string {
  return `${state.query}\n// $disabled = ${JSON.stringify(state.params["disabled"] ?? [])}`;
}

/** JSON for display. A bigint (which `JSON.stringify` rejects) prints as a number, or as text when it is too large. */
export function formatCypherJson(value: unknown, space = 2): string {
  return JSON.stringify(
    value,
    (_key, item: unknown) => {
      if (typeof item !== "bigint") return item;
      return item >= BigInt(Number.MIN_SAFE_INTEGER) && item <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(item) : item.toString();
    },
    space,
  );
}

/** One `$name = value` line per parameter, exactly the values that were sent. */
export function formatCypherParams(params: Readonly<Record<string, unknown>>): string {
  const names = Object.keys(params);
  if (names.length === 0) return "(no parameters)";
  return names.map((name) => `$${name} = ${formatCypherJson(params[name], 0)}`).join("\n");
}

/** At most this many returned rows are printed; the panel says how many more there are. */
export const MAX_DISPLAYED_ROWS = 10;

/** The returned rows as printed JSON, bounded to `MAX_DISPLAYED_ROWS`, with a note when rows are left out. */
export function formatCypherRows(rows: readonly Record<string, unknown>[]): string {
  if (rows.length === 0) return "(0 rows)";
  const shown = rows.slice(0, MAX_DISPLAYED_ROWS);
  const more = rows.length - shown.length;
  const text = formatCypherJson(shown);
  return more > 0 ? `${text}\n// ${more} more row${more === 1 ? "" : "s"} not shown` : text;
}
