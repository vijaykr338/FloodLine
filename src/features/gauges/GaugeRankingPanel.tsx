/**
 * Gauge chokepoint ranking panel (task 10.5; Requirements 9.1, 9.2, 9.5, 10.3, 10.5).
 *
 * Renders every row of `gaugeRankingRows(state)` (all 477 audited gauges) in rank order, which is
 * descending simulated impact. Four compact columns fit the side column without horizontal
 * scrolling:
 * - `#`            rank.
 * - `Gauge`        the gauge `hwm_id`, as the selection button.
 * - `Intersection` the linked intersection id in tabular figures. Long ids show their last digits
 *                  with a leading ellipsis; the full id is the hover title and the button name.
 * - `Impact`       simulated flooded road length (km, or m below 1 km) and the number of severed
 *                  (submerged) road edges within one road hop of the linked intersection.
 * The audited `affected_count` (1 for every gauge) and the linked `hwm_count` are not shown: they
 * do not affect the rank. The rank comes from the impact key in `src/analysis/gaugeRanking.ts`.
 *
 * Rendering choice: all rows are rendered, with no windowing or paging. 477 rows is small, rows
 * are memoized so a selection change re-renders two rows, and the table sits in a scrollable,
 * focusable `.scroll-region` with a sticky header. This keeps every row reachable by keyboard
 * and visible to the e2e test without paging controls. The total is shown as "477 gauges".
 *
 * Keyboard and selection: each row has a button holding its hwm_id, named "Select gauge <id>"
 * (the name never changes; `aria-pressed` carries the selected state and a description gives the
 * rank). Enter and Space activate it and call `onSelectGauge(hwmId)` (the app pans the map to the
 * gauge). ArrowUp/ArrowDown/Home/End move focus between the row buttons; Tab reaches each one in
 * rank order. This is the keyboard equivalent of clicking a gauge marker. The selected row shows a
 * star beside its rank, `aria-pressed="true"` on its button, and a row marker, so selection is never
 * conveyed by color alone. When `selectedHwmId` changes from elsewhere (the
 * map), the table scrolls the selected row into view.
 *
 * Test hooks: `data-testid="gauge-ranking"` on the table region, `gauge-ranking-count`, and
 * `gauge-row-<hwm_id>` on each row.
 *
 * Presentational and reducer-free: pass `gaugeRankingRows(state)`, `isStale(state)`, the selected
 * gauge id, and a callback.
 */
import { memo, useEffect, useMemo, useRef } from "react";
import type { KeyboardEvent } from "react";
import { formatDistance } from "../../analysis/dispatchTelemetry";
import type { GaugeRankingRow } from "../../analysis/gaugeRanking";
import { landmarkLabelOr } from "../../data/ashevilleLandmarks";
import type { HwmId } from "../../data/graphTypes";
import { Panel } from "../../ui/EmergencyLayout";

export interface GaugeRankingPanelProps {
  /** Result of `gaugeRankingRows(state)`. */
  readonly rows: readonly GaugeRankingRow[];
  /** Selected gauge, or null/undefined when none is selected. */
  readonly selectedHwmId?: HwmId | null;
  /** Called with the gauge's hwm_id when its row button is activated. */
  readonly onSelectGauge?: (hwmId: HwmId) => void;
  /** Result of `isStale(state)`: the ranking belongs to an older scenario revision. */
  readonly stale?: boolean;
  readonly id?: string;
}

const COUNT_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
/** Intersection ids up to this many digits are shown whole. */
const FULL_ID_DIGITS = 8;
/** Digits kept from a longer id, after a leading ellipsis. */
const SHORT_ID_DIGITS = 7;

/** Whole id when short; `\u2026` plus the last digits when long. The full id stays available on hover. */
export function formatIntersectionId(id: number): string {
  const text = String(id);
  return text.length <= FULL_ID_DIGITS ? text : `\u2026${text.slice(-SHORT_ID_DIGITS)}`;
}

/** `1.24 km`, `850 m`, or `No impact` for a gauge with no severed edges. */
export function formatGaugeImpact(row: Pick<GaugeRankingRow, "floodedRoadLengthM" | "floodedRoadCount">): {
  readonly length: string;
  readonly edges: string;
  readonly none: boolean;
} {
  if (row.floodedRoadCount === 0) return { length: "No impact", edges: "", none: true };
  const edges = `${COUNT_FORMAT.format(row.floodedRoadCount)} ${row.floodedRoadCount === 1 ? "edge" : "edges"}`;
  return { length: formatDistance(row.floodedRoadLengthM), edges, none: false };
}

interface GaugeRowViewProps {
  readonly row: GaugeRankingRow;
  readonly selected: boolean;
  readonly onSelectGauge: ((hwmId: HwmId) => void) | undefined;
}

const GaugeRowView = memo(function GaugeRowView({ row, selected, onSelectGauge }: GaugeRowViewProps) {
  const impact = formatGaugeImpact(row);
  return (
    <tr
      className={selected ? "gauge-row gauge-row--selected" : "gauge-row"}
      data-testid={`gauge-row-${row.hwm_id}`}
      data-hwm-id={row.hwm_id}
      data-selected={selected ? "true" : "false"}
    >
      <th scope="row" className="gauge-row__rank">
        {row.rank}
        {selected ? (
          <span className="gauge-row__selected-mark" aria-hidden="true" title="Selected">
            {"\u2605"}
          </span>
        ) : null}
      </th>
      <td>
        <button
          type="button"
          className="gauge-row__select"
          aria-pressed={selected}
          // The name stays the same whether or not the gauge is selected; aria-pressed carries the state.
          aria-label={`Select gauge ${row.hwm_id}`}
          aria-describedby={`gauge-row-${row.hwm_id}-hint`}
          onClick={() => onSelectGauge?.(row.hwm_id)}
        >
          {row.hwm_id}
        </button>
        <span className="sr-only" id={`gauge-row-${row.hwm_id}-hint`}>
          Rank {row.rank}. Selects this gauge and pans the map to it.
          {selected ? " Selected." : ""}
        </span>
      </td>
      <td className="gauge-row__intersection" title={landmarkLabelOr(row.intersectionId, `Intersection ${row.intersectionId}`)}>
        <span className="sr-only">{landmarkLabelOr(row.intersectionId, `Intersection ${row.intersectionId}`)}</span>
        <span aria-hidden="true">{landmarkLabelOr(row.intersectionId, formatIntersectionId(row.intersectionId))}</span>
      </td>
      <td className={impact.none ? "gauge-row__impact gauge-row__impact--none" : "gauge-row__impact"}>
        <span className="gauge-row__impact-length">{impact.length}</span>
        {impact.none ? null : <span className="gauge-row__impact-edges">{impact.edges}</span>}
      </td>
    </tr>
  );
});

export function GaugeRankingPanel({ rows, selectedHwmId = null, onSelectGauge, stale = false, id = "gauge-ranking-panel" }: GaugeRankingPanelProps) {
  const regionRef = useRef<HTMLDivElement | null>(null);

  // The ranking is already in rank order. Sorting by rank again is cheap and makes the
  // rendered order independent of how the caller built the array.
  const ordered = useMemo(
    () => (rows.every((row, index) => index === 0 || (rows[index - 1] as GaugeRankingRow).rank <= row.rank) ? rows : [...rows].sort((a, b) => a.rank - b.rank)),
    [rows],
  );

  const impacted = useMemo(() => ordered.reduce((total, row) => total + (row.floodedRoadCount > 0 ? 1 : 0), 0), [ordered]);

  // Arrow keys, Home, and End move focus between gauge buttons so a keyboard user does not have to
  // press Tab 477 times. Tab still reaches every button in order.
  const onRegionKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || !target.classList.contains("gauge-row__select")) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button.gauge-row__select"));
    const current = buttons.indexOf(target);
    if (current < 0) return;
    let next = current;
    switch (event.key) {
      case "ArrowDown":
        next = Math.min(buttons.length - 1, current + 1);
        break;
      case "ArrowUp":
        next = Math.max(0, current - 1);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = buttons.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    buttons[next]?.focus();
  };

  // Bring a gauge selected elsewhere (the map) into view inside the scroll region only.
  useEffect(() => {
    const region = regionRef.current;
    if (region === null || selectedHwmId === null) return;
    const row = region.querySelector<HTMLElement>(`[data-hwm-id="${selectedHwmId}"]`);
    if (row === null) return;
    const header = region.querySelector<HTMLElement>("thead");
    const headerHeight = header === null ? 0 : header.getBoundingClientRect().height;
    const regionBox = region.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    if (rowBox.top < regionBox.top + headerHeight) {
      region.scrollTop -= regionBox.top + headerHeight - rowBox.top;
    } else if (rowBox.bottom > regionBox.bottom) {
      region.scrollTop += rowBox.bottom - regionBox.bottom;
    }
  }, [selectedHwmId]);

  return (
    <Panel title="Flood gauge chokepoints" id={id}>
      <div className="stack" data-stale={stale ? "true" : "false"}>
        <p className="gauge-summary" data-testid="gauge-ranking-count">
          <strong>{COUNT_FORMAT.format(ordered.length)} gauges</strong>
          {impacted > 0
            ? `, ${COUNT_FORMAT.format(impacted)} with severed roads. Highest disruption first.`
            : ", ranked by flooded road length. Choose a flood scenario to rank by impact."}
        </p>
        {stale ? (
          <p className="ops-stale" data-testid="gauge-ranking-stale">
            <span aria-hidden="true">{"\u23F1"}</span> <strong>Out of date:</strong> recalculating for the current scenario.
          </p>
        ) : null}
        {ordered.length === 0 ? (
          <p data-testid="gauge-ranking-empty">No gauge ranking is available yet.</p>
        ) : (
          <div
            ref={regionRef}
            className="scroll-region gauge-region"
            role="region"
            aria-label="Gauge ranking table, scrollable"
            tabIndex={0}
            data-testid="gauge-ranking"
            onKeyDown={onRegionKeyDown}
          >
            <table className="gauge-table">
              <caption className="sr-only">
                Flood gauges ranked by simulated impact: flooded road length and severed road edges within one road hop of the
                linked intersection. Activate a gauge id to select it and pan the map.
              </caption>
              <thead>
                <tr>
                  <th scope="col" className="gauge-col-rank">
                    <abbr title="Rank">#</abbr>
                  </th>
                  <th scope="col">Gauge</th>
                  <th scope="col">Intersection</th>
                  <th scope="col">Impact</th>
                </tr>
              </thead>
              <tbody>
                {ordered.map((row) => (
                  <GaugeRowView key={row.hwm_id} row={row} selected={row.hwm_id === selectedHwmId} onSelectGauge={onSelectGauge} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Panel>
  );
}
