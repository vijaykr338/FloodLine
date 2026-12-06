/**
 * Status badges and swatches for dry / frontier / submerged / selected /
 * warning / error states (Requirements 10.2 and 10.5).
 *
 * Color is never the only cue. Every badge renders a text label, a distinct
 * icon glyph, and (through `.status-chip::before` in emergency.css) a pattern
 * swatch: none for dry, diagonal stripes for frontier, vertical stripes for
 * submerged.
 *
 * Props API (stable):
 * - `StatusBadge`  `{ status, label?, showIcon?, className?, children? }`
 * - `StatusSwatch` `{ status, className? }` decorative pattern square for legends
 * - `STATUS_META`  label, icon glyph and description for each `StatusKind`
 *
 * Pure presentational module: no app, map, or graph imports.
 */
import type { ReactNode } from "react";

export type StatusKind = "dry" | "frontier" | "submerged" | "selected" | "warning" | "error";

export interface StatusMeta {
  /** Default visible text label. */
  readonly label: string;
  /** Icon glyph; unique per status so shape differs without color. */
  readonly icon: string;
  /** Plain-language meaning, suitable for legends and tooltips. */
  readonly description: string;
}

export const STATUS_META: Readonly<Record<StatusKind, StatusMeta>> = {
  dry: { label: "Dry", icon: "\u2713", description: "Road is passable in the current scenario." },
  frontier: {
    label: "Frontier",
    icon: "\u25D0",
    description: "Road is at the flood edge. Usable but exposed to risk.",
  },
  submerged: { label: "Submerged", icon: "\u2248", description: "Road is under water and excluded from flood-safe routes." },
  selected: { label: "Selected", icon: "\u2605", description: "Currently selected item." },
  warning: { label: "Warning", icon: "\u26A0", description: "Needs attention." },
  error: { label: "Error", icon: "\u2715", description: "Something failed." },
};

export const STATUS_KINDS: readonly StatusKind[] = ["dry", "frontier", "submerged", "selected", "warning", "error"];

export interface StatusBadgeProps {
  readonly status: StatusKind;
  /** Overrides the default text label (for example `"3 frontier roads"`). */
  readonly label?: string;
  /** Show the icon glyph before the label. Default `true`. */
  readonly showIcon?: boolean;
  readonly className?: string;
  /** Extra content rendered after the label. */
  readonly children?: ReactNode;
}

/** Inline badge: pattern swatch (CSS), icon glyph, and text label. */
export function StatusBadge({ status, label, showIcon = true, className, children }: StatusBadgeProps) {
  const meta = STATUS_META[status];
  const classes = ["status-chip", `status-chip--${status}`, className].filter(Boolean).join(" ");
  return (
    <span className={classes} data-status={status}>
      {showIcon ? (
        <span className="status-chip__icon" aria-hidden="true">
          {meta.icon}
        </span>
      ) : null}
      <span className="status-chip__label">{label ?? meta.label}</span>
      {children}
    </span>
  );
}

export interface StatusSwatchProps {
  readonly status: StatusKind;
  readonly className?: string;
}

/** Decorative swatch for legends. Always pair it with a text label. */
export function StatusSwatch({ status, className }: StatusSwatchProps) {
  const classes = ["status-swatch", `status-swatch--${status}`, className].filter(Boolean).join(" ");
  return <span className={classes} aria-hidden="true" data-status={status} />;
}
