/**
 * Graph status panel (task 10.2; Requirements 1.3, 2.2, 2.3, 3.5, 11.4, 11.6).
 *
 * Shows, from the `graphStatus` selector result only:
 * - boot progress while booting, hydrating, and validating;
 * - the audited counts (20,896 / 477 / 46,401 / 477) once the graph is ready;
 * - on failure: the user-readable recovery message, the preserved diagnostic
 *   output (collapsible), every contract mismatch, and recovery actions;
 * - map coordinate omission warnings (Requirement 3.5);
 * - a statement that routing, scenario, and selection controls are unavailable
 *   in every non-ready phase, with the reason.
 *
 * Presentational and reducer-free: callers pass `graphStatus(state)` plus the
 * `onReload` / `onRetry` callbacks. Status is always conveyed with text, never
 * by color alone (Requirement 10.5).
 *
 * Seam for the shared UI kit (task 10.1): `Notice` and `StatusBadge` below are
 * the only presentational wrappers; swap their bodies for `src/ui` components
 * without touching the rest of the panel.
 */
import type { ReactNode } from "react";
import type { AppPhase } from "../../app/appState";
import type { GraphStatusView } from "../../app/selectors";

export interface GraphStatusPanelProps {
  /** Result of `graphStatus(state)`. */
  readonly status: GraphStatusView;
  /**
   * Result of `controlsDisabledReason(state)`: null when controls are enabled.
   * When omitted, the reason is derived from `status`.
   */
  readonly controlsDisabledReason?: string | null;
  /** Reload the page (recovery for every failed load). */
  readonly onReload?: () => void;
  /** Start another load attempt (offered for `retry` and `fresh-instance` recovery). */
  readonly onRetry?: () => void;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const NUMBER_FORMAT = new Intl.NumberFormat("en-US");

/** Whole numbers with thousands separators, e.g. `20,896`. Plain text for test hooks. */
export function formatCount(value: number): string {
  return NUMBER_FORMAT.format(value);
}

const PHASE_LABELS: Readonly<Record<AppPhase, string>> = {
  booting: "Starting the graph engine",
  hydrating: "Loading graph data",
  validating: "Validating the graph contract",
  ready: "Graph ready",
  analysis: "Graph ready (analysis running)",
  error: "Graph failed to load",
};

const STEP_LABELS: Readonly<Record<string, string>> = {
  asset: "Graph asset",
  intersections: "Intersections",
  gauges: "Flood gauges",
  roads: "Roads",
  floods: "Flood links",
};

function stepLabel(step: string): string {
  return STEP_LABELS[step] ?? step;
}

function plural(count: number, singular: string, pluralForm: string): string {
  return `${formatCount(count)} ${count === 1 ? singular : pluralForm}`;
}

function fallbackDisabledReason(status: GraphStatusView): string | null {
  if (status.ready) return null;
  return status.failed
    ? "Controls are disabled because the graph failed to load or validate."
    : "Controls are disabled until the graph has loaded and been validated.";
}

// ---------------------------------------------------------------------------
// Seam components
// ---------------------------------------------------------------------------

type NoticeTone = "info" | "warning" | "error";

const TONE_PREFIX: Readonly<Record<NoticeTone, string>> = {
  info: "Note",
  warning: "Warning",
  error: "Error",
};

/** A bordered notice whose tone is also stated in text. */
function Notice(props: {
  readonly tone: NoticeTone;
  readonly testId?: string;
  readonly children: ReactNode;
}) {
  const { tone, testId, children } = props;
  const className = tone === "info" ? "banner" : `banner banner--${tone}`;
  return (
    <div className={className} data-testid={testId}>
      <strong className="graph-status__notice-label">{TONE_PREFIX[tone]}:</strong> {children}
    </div>
  );
}

/** Status label with a text marker that does not rely on color. */
function StatusBadge(props: { readonly kind: "ready" | "error" | "pending"; readonly children: ReactNode }) {
  const { kind, children } = props;
  const chip = kind === "ready" ? "dry" : kind === "error" ? "error" : "frontier";
  const mark = kind === "ready" ? "\u2713" : kind === "error" ? "\u2717" : "\u2026";
  return (
    <span className={`status-chip status-chip--${chip}`} data-testid="graph-status-badge">
      <span aria-hidden="true">{mark}</span>
      <span>{children}</span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function BootProgress({ status }: { readonly status: GraphStatusView }) {
  const progress = status.progress;
  const percent = progress === null ? null : Math.round(progress.fraction * 100);
  return (
    <div className="stack" data-testid="graph-boot-progress">
      {progress === null || percent === null ? (
        <p data-testid="graph-boot-progress-text">Waiting for the first progress report&hellip;</p>
      ) : (
        <>
          <label className="graph-status__progress-label" htmlFor="graph-boot-progress-bar">
            <span data-testid="graph-boot-progress-text">
              {stepLabel(progress.step)}: {formatCount(progress.processed)} of {formatCount(progress.total)} (
              {percent}%)
            </span>
          </label>
          <progress
            id="graph-boot-progress-bar"
            className="graph-status__progress"
            max={Math.max(progress.total, 1)}
            value={Math.min(progress.processed, Math.max(progress.total, 1))}
            data-testid="graph-boot-progress-bar"
          >
            {percent}%
          </progress>
        </>
      )}
    </div>
  );
}

const COUNT_ROWS = [
  { key: "intersections", label: "Intersections" },
  { key: "gauges", label: "Flood gauges" },
  { key: "roads", label: "ROAD relationships" },
  { key: "floods", label: "FLOODS relationships" },
] as const;

function AuditedCounts({ status }: { readonly status: GraphStatusView }) {
  const counts = status.counts;
  if (counts === null) return null;
  return (
    <div className="stack">
      <p data-testid="graph-validation-status">
        Validated: loaded counts match the audited graph contract.
      </p>
      <dl className="graph-status__counts" data-testid="graph-counts">
        {COUNT_ROWS.map(({ key, label }) => (
          <div className="graph-status__count" key={key}>
            <dt>{label}</dt>
            <dd data-testid={`graph-count-${key}`}>{formatCount(counts[key])}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function MapWarnings({ status }: { readonly status: GraphStatusView }) {
  const warnings = status.mapWarnings;
  if (warnings === null) return null;
  if (warnings.totalOmitted === 0) {
    return <p data-testid="graph-map-warnings-none">Map: no entities were omitted for missing coordinates.</p>;
  }
  return (
    <Notice tone="warning" testId="graph-map-warnings">
      <span data-testid="graph-map-warnings-total">
        {plural(warnings.totalOmitted, "map entity was", "map entities were")} omitted
      </span>{" "}
      because required coordinates are missing. Valid entities are still shown.
      <ul className="graph-status__list">
        <li data-testid="graph-map-omitted-intersections">
          {plural(warnings.omittedIntersections, "intersection", "intersections")} omitted
        </li>
        <li data-testid="graph-map-omitted-roads">
          {plural(warnings.omittedRoads, "road", "roads")} omitted
        </li>
        <li data-testid="graph-map-omitted-gauges">
          {plural(warnings.omittedGauges, "flood gauge", "flood gauges")} omitted
        </li>
      </ul>
    </Notice>
  );
}

function MismatchTable({ status }: { readonly status: GraphStatusView }) {
  const { mismatches } = status;
  if (mismatches.length === 0) return null;
  return (
    <section className="stack" aria-labelledby="graph-mismatch-heading" data-testid="graph-mismatches">
      <h3 id="graph-mismatch-heading">
        Contract mismatches ({formatCount(mismatches.length)})
      </h3>
      <div className="scroll-region" tabIndex={0} role="region" aria-labelledby="graph-mismatch-heading">
        <table className="graph-status__table">
          <thead>
            <tr>
              <th scope="col">Path</th>
              <th scope="col">Expected</th>
              <th scope="col">Actual</th>
              <th scope="col">Message</th>
            </tr>
          </thead>
          <tbody>
            {mismatches.map((mismatch, index) => (
              <tr key={`${mismatch.path}:${index}`} data-testid="graph-mismatch-row">
                <td>
                  <code>{mismatch.path}</code>
                </td>
                <td>{String(mismatch.expected)}</td>
                <td>{mismatch.actual === null ? "missing" : String(mismatch.actual)}</td>
                <td>{mismatch.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function FailureDetails(props: {
  readonly status: GraphStatusView;
  readonly onReload: (() => void) | undefined;
  readonly onRetry: (() => void) | undefined;
}) {
  const { status, onReload, onRetry } = props;
  const error = status.error;
  const action = status.recoveryAction;
  const showRetry = onRetry !== undefined && (action === "retry" || action === "fresh-instance");
  const retryLabel = action === "fresh-instance" ? "Start fresh session" : "Try again";
  return (
    <div className="stack" data-testid="graph-error">
      <Notice tone="error">
        <strong data-testid="graph-error-title">{error === null ? "Graph failed to load" : error.title}</strong>
        <span className="graph-status__block" data-testid="graph-error-message">
          {error === null
            ? "The graph could not be loaded. Reload the page to try again."
            : error.message}
        </span>
        {status.recoveryMessage !== null && (
          <span className="graph-status__block" data-testid="graph-recovery-message">
            {status.recoveryMessage}
          </span>
        )}
      </Notice>

      <MismatchTable status={status} />

      {(error !== null || status.diagnostics.length > 0) && (
        <details className="graph-status__details" data-testid="graph-diagnostics">
          <summary>Technical diagnostics</summary>
          {error !== null && (
            <p>
              <span>Code: </span>
              <code data-testid="graph-error-code">{error.code}</code>
              {error.loaderPhase !== null && (
                <>
                  <span>; failed during: </span>
                  <code>{error.loaderPhase}</code>
                </>
              )}
            </p>
          )}
          {error !== null && (
            <p>
              <span>Reason: </span>
              <span data-testid="graph-error-technical">{error.technicalMessage}</span>
            </p>
          )}
          {status.diagnostics.length > 0 && (
            <pre className="graph-status__pre" tabIndex={0} data-testid="graph-diagnostic-lines">
              {status.diagnostics.join("\n")}
            </pre>
          )}
        </details>
      )}

      <div className="cluster" data-testid="graph-recovery-actions">
        {onReload !== undefined && (
          <button type="button" onClick={onReload} data-testid="graph-reload">
            Reload page
          </button>
        )}
        {showRetry && (
          <button type="button" onClick={onRetry} data-testid="graph-retry">
            {retryLabel}
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

export function GraphStatusPanel(props: GraphStatusPanelProps) {
  const { status, onReload, onRetry } = props;
  const disabledReason =
    props.controlsDisabledReason === undefined ? fallbackDisabledReason(status) : props.controlsDisabledReason;
  const booting = !status.ready && !status.failed;
  const badgeKind = status.ready ? "ready" : status.failed ? "error" : "pending";

  return (
    <section className="panel graph-status" aria-labelledby="graph-status-heading" data-testid="graph-status-panel" data-phase={status.phase}>
      <h2 id="graph-status-heading" className="panel__title">
        Graph status
      </h2>
      <div className="stack">
        <p className="cluster">
          <StatusBadge kind={badgeKind}>
            <span data-testid="graph-phase-label">{PHASE_LABELS[status.phase]}</span>
          </StatusBadge>
        </p>

        {booting && <BootProgress status={status} />}
        {status.ready && <AuditedCounts status={status} />}
        {status.failed && <FailureDetails status={status} onReload={onReload} onRetry={onRetry} />}

        <MapWarnings status={status} />

        {disabledReason !== null && (
          <p data-testid="graph-controls-unavailable">
            <strong>Routing, scenario, and selection controls are unavailable.</strong> {disabledReason}
          </p>
        )}
      </div>
    </section>
  );
}
