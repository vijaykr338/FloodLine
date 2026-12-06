/**
 * Live announcement regions (Requirement 10.4).
 *
 * Two regions are in the DOM from the first render and stay mounted:
 * - a polite `role="status"` region for scenario, route, and analysis updates;
 * - an assertive `role="alert"` region for critical errors.
 *
 * Props API (stable):
 * - `message`   text to announce; empty string announces nothing.
 * - `id`        announcement counter. Every new value re-announces, even when `message`
 *               is identical to the previous one. The text node lives in a child element
 *               keyed by `id`, so it is replaced in the DOM. No zero-width characters are
 *               added, so `textContent` equals `message`.
 * - `priority`  `"polite"` (default) or `"assertive"`. Selects the region that gets the text;
 *               the other region is emptied.
 * - `visible`   show the announcement on screen instead of only to assistive technology.
 * - `idPrefix`  DOM id prefix. Default `status-region`; regions get `-polite` / `-assertive`.
 *
 * A message already present on first render is rendered one effect later, after the
 * regions exist, so assistive technology announces it instead of treating it as initial content.
 *
 * Wiring: `selectStatusMessage`-style app state (`statusMessage(state)` in src/app/selectors.ts)
 * already yields `{ message, id, priority }`, produced by the pure strings in
 * src/app/announcements.ts. Scenario, endpoint, route, and analysis updates are polite;
 * rejected input, failed analysis, and critical errors are assertive, so they reach the
 * `role="alert"` region. Spread that object straight into this component.
 *
 * Each announced element carries `data-announcement-id` and `data-priority` for tests and
 * diagnostics. Only the polite region sets `aria-relevant="additions text"` so a replaced
 * message is read once, not as a removal followed by an addition.
 *
 * Pure presentational module: no app imports.
 */
import { useEffect, useState } from "react";

export type StatusRegionPriority = "polite" | "assertive";

export interface StatusRegionProps {
  readonly message: string;
  readonly id: number;
  readonly priority?: StatusRegionPriority;
  readonly visible?: boolean;
  readonly idPrefix?: string;
  readonly className?: string;
}

export function StatusRegion({
  message,
  id,
  priority = "polite",
  visible = false,
  idPrefix = "status-region",
  className,
}: StatusRegionProps) {
  // Defer the first message until the regions have been inserted into the DOM.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  const text = mounted ? message : "";
  const base = ["status-region", visible ? "status-region--visible" : "sr-only", className].filter(Boolean).join(" ");
  // Keyed by id and text: a repeated message with a new id, or new text under the same id,
  // replaces the DOM node, which assistive technology treats as a fresh announcement.
  const key = `${id}:${text}`;

  return (
    <div className="status-region-host">
      <div
        id={`${idPrefix}-polite`}
        className={`${base} status-region--polite`}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        aria-relevant="additions text"
      >
        {priority === "polite" && text.length > 0 ? (
          <span key={key} className="status-region__text" data-announcement-id={id} data-priority="polite">
            {text}
          </span>
        ) : null}
      </div>
      <div
        id={`${idPrefix}-assertive`}
        className={`${base} status-region--alert`}
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
      >
        {priority === "assertive" && text.length > 0 ? (
          <span key={key} className="status-region__text" data-announcement-id={id} data-priority="assertive">
            {text}
          </span>
        ) : null}
      </div>
    </div>
  );
}
