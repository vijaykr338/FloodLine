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

/**
 * Runs the incident-road count for the disabled intersections on the graph database and returns the
 * resulting state. Never throws: a failed run is reported in `error`.
 */
export async function runIncidentRoadsQuery(
  run: ReadOnlyRunner,
  disabledIds: readonly number[],
  request: CypherRequest = { id: 0, trigger: "page load" },
): Promise<LiveCypherState> {
  const params = Object.freeze({ disabled: [...disabledIds].sort((a, b) => a - b) });
  const started = performance.now();
  const base = { query: INCIDENT_ROADS_QUERY, params, runs: request.id, trigger: request.trigger };
  try {
    const rows = await run(INCIDENT_ROADS_QUERY, params);
    const ms = performance.now() - started;
    const raw = rows[0]?.["roadsIncidentToDisabled"];
    const count = typeof raw === "number" ? raw : typeof raw === "bigint" ? Number(raw) : Number.NaN;
    if (!Number.isFinite(count)) {
      return { ...base, status: "error", ms, roadsIncidentToDisabled: null, error: "The query returned no count." };
    }
    return { ...base, status: "done", ms, roadsIncidentToDisabled: count, error: null };
  } catch (thrown) {
    const ms = performance.now() - started;
    const message = thrown instanceof Error ? thrown.message : "The query failed.";
    return { ...base, status: "error", ms, roadsIncidentToDisabled: null, error: message };
  }
}

/** The query and its parameters on one line each, for the monospace box. */
export function describeCypherCall(state: LiveCypherState): string {
  return `${state.query}\n// $disabled = ${JSON.stringify(state.params["disabled"] ?? [])}`;
}
