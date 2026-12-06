/**
 * Live KPI panel (task 10.5; Requirements 8.1, 8.3, 8.4, 8.5, 10.5).
 *
 * Renders one `MetricCard` per row of the `kpiViewModel(state)` selector result, in the
 * Requirement 8.1 order: total intersections, flooded intersections, active intersections,
 * active component count, largest active component size, Fragmentation_Index, flooded ROAD
 * count, and flooded ROAD length in meters.
 *
 * - A row with a current value shows the value, the prior value (`Prior: ...`), and a
 *   direction indicator (glyph plus text) when the metric has a meaningful direction.
 * - A row without a current value shows the explicit unavailable state with the row's reason.
 *   No number is substituted (Requirement 8.5).
 * - Fragmentation_Index is formatted with 4 decimals. Road length is formatted in meters with
 *   up to 1 decimal. Counts use thousands separators.
 * - `stale` marks every value as belonging to an older scenario revision.
 *
 * Test hooks: the panel root is `data-testid="kpi-panel"`. Each card is wrapped in
 * `data-testid="kpi-<key>"` (for example `kpi-fragmentationIndex`), carrying
 * `data-value` (the raw current number, or `unavailable`).
 *
 * Presentational and reducer-free: pass `kpiViewModel(state)` and `isStale(state)`.
 */
import { Panel } from "../../ui/EmergencyLayout";
import { MetricCard } from "../../ui/MetricCard";
import type { MetricAssessment, MetricDirection } from "../../ui/MetricCard";
import type { KpiRow, KpiUnit, KpiViewModel } from "../../analysis/fragmentationKpis";

export interface KpiPanelProps {
  /** Result of `kpiViewModel(state)`. */
  readonly view: KpiViewModel;
  /** Result of `isStale(state)`: values belong to an older scenario revision. */
  readonly stale?: boolean;
  readonly id?: string;
}

const COUNT_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const METERS_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

/** Formatter for a KPI unit: whole counts, ratio with 4 decimals, meters with up to 1 decimal. */
export function kpiFormatter(unit: KpiUnit): (value: number) => string {
  switch (unit) {
    case "ratio":
      return (value) => value.toFixed(4);
    case "meters":
      return (value) => METERS_FORMAT.format(value);
    case "count":
      return (value) => COUNT_FORMAT.format(value);
  }
}

/** The unit is rendered by the card, so a trailing "(m)" in the row label would repeat it. */
function displayLabel(row: KpiRow): string {
  return row.unit === "meters" ? row.label.replace(/\s*\(m\)\s*$/, "") : row.label;
}

function KpiItem({ row, stale }: { readonly row: KpiRow; readonly stale: boolean }) {
  const assessment: MetricAssessment = row.hasMeaningfulDirection ? row.assessment : "none";
  const direction: MetricDirection | undefined = row.direction === "none" ? undefined : row.direction;
  const unavailable = row.current === null;
  return (
    <div className="kpi-item" data-testid={`kpi-${row.key}`} data-value={unavailable ? "unavailable" : String(row.current)}>
      <MetricCard
        id={`kpi-card-${row.key}`}
        label={displayLabel(row)}
        value={row.current}
        previousValue={row.previous}
        assessment={assessment}
        stale={stale && !unavailable}
        formatValue={kpiFormatter(row.unit)}
        {...(row.unit === "meters" ? { unit: "m" } : {})}
        {...(direction !== undefined ? { direction } : {})}
        {...(row.unavailableReason !== undefined ? { unavailableReason: row.unavailableReason } : {})}
        {...(row.key === "fragmentationIndex"
          ? { description: "1 \u2212 largest active component \u00F7 active intersections (0 when none are active)." }
          : {})}
      />
    </div>
  );
}

export function KpiPanel({ view, stale = false, id = "kpi-panel" }: KpiPanelProps) {
  return (
    <Panel title="Live network KPIs" id={id}>
      <div className="stack" data-testid="kpi-panel" data-stale={stale ? "true" : "false"}>
        {stale ? (
          <p className="ops-stale" data-testid="kpi-stale">
            <span aria-hidden="true">{"\u23F1"}</span> <strong>Out of date:</strong> these values belong to an earlier
            scenario and are being recalculated.
          </p>
        ) : null}
        {!view.allAvailable ? (
          <p className="ops-note" data-testid="kpi-unavailable-note">
            <span aria-hidden="true">{"\u26A0"}</span> Some KPIs are unavailable. Each unavailable KPI states its reason
            instead of a number.
          </p>
        ) : null}
        <div className="auto-grid kpi-grid">
          {view.rows.map((row) => (
            <KpiItem key={row.key} row={row} stale={stale} />
          ))}
        </div>
      </div>
    </Panel>
  );
}
