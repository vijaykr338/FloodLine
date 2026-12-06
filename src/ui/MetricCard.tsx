/**
 * KPI / metric card (Requirements 8.4, 8.5, 10.2, 10.5).
 *
 * Props API (stable):
 * - `label`              visible metric name; also the group's accessible name.
 * - `value`              current value: a finite number, a preformatted string, or `null`.
 * - `unit`               optional unit text shown after the value (for example `"m"`).
 * - `previousValue`      optional prior value, shown as `Prior: ...`.
 * - `direction`          optional explicit `"up" | "down" | "unchanged"`; derived from
 *                        `value` and `previousValue` when both are numbers.
 * - `assessment`         `"worse" | "better" | "neutral" | "none"` (default `"neutral"`).
 *                        `worse`/`better` add a labeled badge. `neutral` shows direction
 *                        without a judgment. `none` means the metric has no meaningful
 *                        direction, so the direction indicator is omitted.
 * - `unavailableReason`  when set (or when `value` is `null`), renders an explicit
 *                        unavailable state with the reason. A number is never fabricated.
 * - `stale`              marks the value as out of date.
 * - `formatValue`        number formatter (default `en-US`, up to 2 fraction digits).
 * - `description`        optional extra explanatory line.
 * - `id`, `className`.
 *
 * Direction and assessment are shown as a glyph plus text, never by color alone.
 *
 * Pure presentational module: no app, map, or graph imports.
 */
import { useId } from "react";
import type { ReactNode } from "react";

export type MetricDirection = "up" | "down" | "unchanged";
export type MetricAssessment = "worse" | "better" | "neutral" | "none";
export type MetricValue = number | string | null;

export interface MetricCardProps {
  readonly label: ReactNode;
  readonly value: MetricValue;
  readonly unit?: string;
  readonly previousValue?: MetricValue;
  readonly direction?: MetricDirection;
  readonly assessment?: MetricAssessment;
  readonly unavailableReason?: string | null;
  readonly stale?: boolean;
  readonly formatValue?: (value: number) => string;
  readonly description?: ReactNode;
  readonly id?: string;
  readonly className?: string;
}

const NUMBER_LOCALE = "en-US";
const UNCHANGED_EPSILON = 1e-9;

export function defaultFormatMetricNumber(value: number): string {
  return value.toLocaleString(NUMBER_LOCALE, { maximumFractionDigits: 2 });
}

/** Direction from `previous` to `current`, or `null` when either is not a finite number. */
export function deriveDirection(current: MetricValue, previous: MetricValue | undefined): MetricDirection | null {
  if (typeof current !== "number" || typeof previous !== "number") return null;
  if (!Number.isFinite(current) || !Number.isFinite(previous)) return null;
  const delta = current - previous;
  if (Math.abs(delta) < UNCHANGED_EPSILON) return "unchanged";
  return delta > 0 ? "up" : "down";
}

const DIRECTION_META: Readonly<Record<MetricDirection, { readonly glyph: string; readonly text: string }>> = {
  up: { glyph: "\u25B2", text: "Increased" },
  down: { glyph: "\u25BC", text: "Decreased" },
  unchanged: { glyph: "\u25AC", text: "Unchanged" },
};

const ASSESSMENT_META: Readonly<Record<"worse" | "better", { readonly glyph: string; readonly text: string }>> = {
  worse: { glyph: "\u26A0", text: "Worse" },
  better: { glyph: "\u2713", text: "Better" },
};

function isDisplayable(value: MetricValue | undefined): value is number | string {
  if (value === null || value === undefined) return false;
  if (typeof value === "number") return Number.isFinite(value);
  return value.length > 0;
}

export function MetricCard({
  label,
  value,
  unit,
  previousValue,
  direction,
  assessment = "neutral",
  unavailableReason,
  stale = false,
  formatValue = defaultFormatMetricNumber,
  description,
  id,
  className,
}: MetricCardProps) {
  const generatedId = useId();
  const baseId = id ?? `metric-${generatedId}`;
  const labelId = `${baseId}-label`;

  const hasReason = unavailableReason !== undefined && unavailableReason !== null && unavailableReason.length > 0;
  const unavailable = hasReason || !isDisplayable(value);
  const classes = [
    "metric-card",
    unavailable ? "metric-card--unavailable" : null,
    stale ? "metric-card--stale" : null,
    className,
  ]
    .filter(Boolean)
    .join(" ");

  const format = (v: MetricValue | undefined): string => (typeof v === "number" ? formatValue(v) : String(v));

  if (unavailable) {
    return (
      <div className={classes} id={baseId} role="group" aria-labelledby={labelId} data-unavailable="true">
        <div className="metric-card__label" id={labelId}>
          {label}
        </div>
        <div className="metric-card__value metric-card__value--unavailable">
          <span aria-hidden="true">{"\u2205"} </span>
          <span>Unavailable</span>
        </div>
        <p className="metric-card__reason">{hasReason ? unavailableReason : "No value could be calculated."}</p>
      </div>
    );
  }

  const resolvedDirection = assessment === "none" ? null : (direction ?? deriveDirection(value, previousValue));
  const showPrior = isDisplayable(previousValue);
  const showAssessment = assessment === "worse" || assessment === "better";
  const unitSuffix = unit !== undefined && unit.length > 0 ? ` ${unit}` : "";

  return (
    <div className={classes} id={baseId} role="group" aria-labelledby={labelId} data-assessment={assessment}>
      <div className="metric-card__label" id={labelId}>
        {label}
      </div>
      <div className="metric-card__value">
        <span className="metric-card__number">{format(value)}</span>
        {unitSuffix.length > 0 ? <span className="metric-card__unit">{unitSuffix}</span> : null}
      </div>
      {showPrior || resolvedDirection !== null || showAssessment || stale ? (
        <div className="metric-card__change cluster">
          {showPrior ? (
            <span className="metric-card__prior">
              Prior: {format(previousValue)}
              {unitSuffix}
            </span>
          ) : null}
          {resolvedDirection !== null ? (
            <span className="metric-card__direction" data-direction={resolvedDirection}>
              <span aria-hidden="true">{DIRECTION_META[resolvedDirection].glyph}</span>{" "}
              <span>{DIRECTION_META[resolvedDirection].text}</span>
            </span>
          ) : null}
          {showAssessment ? (
            <span className={`metric-card__assessment metric-card__assessment--${assessment}`}>
              <span aria-hidden="true">{ASSESSMENT_META[assessment].glyph}</span>{" "}
              <span>{ASSESSMENT_META[assessment].text}</span>
            </span>
          ) : null}
          {stale ? (
            <span className="metric-card__assessment metric-card__assessment--stale">
              <span aria-hidden="true">{"\u23F1"}</span> <span>Out of date</span>
            </span>
          ) : null}
        </div>
      ) : null}
      {description !== undefined && description !== null ? <p className="metric-card__description">{description}</p> : null}
    </div>
  );
}
