import { describe, expect, it } from "vitest";
import { INCIDENT_ROADS_QUERY } from "../../src/data/readOnlyQueries";
import {
  MAX_DISPLAYED_ROWS,
  beginIncidentRoadsRun,
  formatCypherParams,
  formatCypherRows,
  runIncidentRoadsQuery,
} from "../../src/features/floodline/liveCypher";

const REQUEST = { id: 4, trigger: "command: close Haw Creek" };

describe("live Cypher state", () => {
  it("shows the new run's parameters and no stale result while running", () => {
    const state = beginIncidentRoadsRun([9, 3], REQUEST);
    expect(state).toMatchObject({ status: "running", runs: 4, trigger: REQUEST.trigger, ms: null, rows: null });
    expect(state.params).toEqual({ disabled: [3, 9] });
    expect(state.query).toBe(INCIDENT_ROADS_QUERY);
  });

  it("keeps the rows the database returned, the parameters sent, and a measured time", async () => {
    const seen: { query: string; params: unknown }[] = [];
    const state = await runIncidentRoadsQuery(
      async (query, params) => {
        seen.push({ query, params });
        return [{ roadsIncidentToDisabled: 7 }];
      },
      [5, 1],
      REQUEST,
    );
    expect(seen).toEqual([{ query: INCIDENT_ROADS_QUERY, params: { disabled: [1, 5] } }]);
    expect(state.status).toBe("done");
    expect(state.rows).toEqual([{ roadsIncidentToDisabled: 7 }]);
    expect(state.roadsIncidentToDisabled).toBe(7);
    expect(state.params).toEqual({ disabled: [1, 5] });
    expect(state.ms).not.toBeNull();
  });

  it("reports a thrown query as an error with its message and no rows", async () => {
    const state = await runIncidentRoadsQuery(async () => {
      throw new Error("engine said no");
    }, [], REQUEST);
    expect(state).toMatchObject({ status: "error", error: "engine said no", rows: null, roadsIncidentToDisabled: null });
  });

  it("reports a result without a count as an error but still shows what came back", async () => {
    const state = await runIncidentRoadsQuery(async () => [], [], REQUEST);
    expect(state).toMatchObject({ status: "error", rows: [] });
  });
});

describe("live Cypher formatting", () => {
  it("prints one line per parameter, and a note when there are none", () => {
    expect(formatCypherParams({ disabled: [1, 2], mode: "x" })).toBe('$disabled = [1,2]\n$mode = "x"');
    expect(formatCypherParams({})).toBe("(no parameters)");
  });

  it("prints bigint values without throwing", () => {
    expect(formatCypherRows([{ n: 12n }])).toContain('"n": 12');
  });

  it("bounds the printed rows and says how many were left out", () => {
    const rows = Array.from({ length: MAX_DISPLAYED_ROWS + 3 }, (_, index) => ({ index }));
    expect(formatCypherRows(rows)).toContain("// 3 more rows not shown");
    expect(formatCypherRows([])).toBe("(0 rows)");
  });
});
