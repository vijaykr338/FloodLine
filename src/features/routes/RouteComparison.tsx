/**
 * Route comparison panel: keyboard-accessible origin and destination selectors, baseline and
 * flood-safe route cards, route metrics, frontier risk labels, explicit no-route states, and a
 * link to the isolation diagnosis (Requirements 6.1, 6.2, 6.4, 6.5, 10.3, 10.5).
 *
 * Plain props and callbacks; no reducer coupling. The parent passes selector output:
 * - `routes`        `routesView(state)`.
 * - `diagnosis`     `diagnosisView(state)`, used for the short summary under the cards.
 * - `options`       `buildIntersectionOptions(indexes)` (all audited intersections, ascending
 *                   id). Keep the array identity stable (build it once per graph) so the
 *                   combobox index is not rebuilt on every render. The combobox renders at most
 *                   50 options at a time; every option stays reachable by typing an id or a
 *                   coordinate fragment.
 * - `enabled`       `controlsEnabled(state)`; `disabledReason` is `controlsDisabledReason(state)`.
 * - `onSelectOrigin(id | null)`, `onSelectDestination(id | null)`, optional `onSwap()`.
 * - `onShowDiagnosis()` optional. When omitted, the diagnosis link scrolls to and focuses the
 *   element with id `isolation-diagnosis` (the IsolationDiagnosisPanel root).
 * - `stale`         marks displayed route results as out of date (for example after a failed
 *                   analysis). While a new analysis is pending, `routesView` already withholds
 *                   the previous scenario's routes, and this panel says so with a stale marker.
 * - `analysisError` optional message shown while results are pending after a failed analysis.
 *
 * The selectors are the keyboard equivalent of choosing an origin or destination on the map.
 *
 * Dispatch telemetry (baseline distance, flood-safe distance, detour penalty, estimated drive time)
 * is derived from the audited ROAD lengths. Drive time assumes 40 km/h and is labeled as an estimate.
 */
import type { MouseEvent, ReactElement, ReactNode } from "react";
import {
  EMERGENCY_SPEED_KMH,
  computeDispatchTelemetry,
  driveTimeSeconds,
  formatDetourPenalty,
  formatDistance,
  formatDriveTime,
} from "../../analysis/dispatchTelemetry";
import type { IsolationDiagnosis, NoRouteResult, RouteResult } from "../../analysis/analysisTypes";
import type { DiagnosisView, RouteSlotView, RoutesView } from "../../app/selectors";
import { landmarkLabelOr } from "../../data/ashevilleLandmarks";
import type { IntersectionId } from "../../data/graphTypes";
import type { IntersectionOption } from "../../map/mapSelection";
import { AccessibleSelect } from "../../ui/AccessibleSelect";
import { Panel } from "../../ui/EmergencyLayout";
import { Notice } from "../../ui/Notice";
import { STATUS_META, StatusBadge } from "../../ui/StatusBadge";
import type { StatusKind } from "../../ui/StatusBadge";

/** DOM id of the IsolationDiagnosisPanel root; the diagnosis link targets it. */
export const ISOLATION_DIAGNOSIS_ID = "isolation-diagnosis";

/** Frontier ordinals up to this count are listed inline; longer lists use a disclosure. */
const INLINE_ORDINAL_LIMIT = 12;
/** Distances closer than this (meters) count as equal. */
const DISTANCE_EPSILON_M = 1e-6;
const NUMBER_LOCALE = "en-US";

export interface RouteComparisonProps {
  readonly routes: RoutesView;
  readonly diagnosis?: DiagnosisView | null;
  readonly options: readonly IntersectionOption[];
  readonly enabled: boolean;
  readonly disabledReason?: string | null;
  readonly stale?: boolean;
  readonly analysisError?: string | null;
  readonly onSelectOrigin: (id: IntersectionId | null) => void;
  readonly onSelectDestination: (id: IntersectionId | null) => void;
  readonly onSwap?: () => void;
  readonly onShowDiagnosis?: () => void;
  readonly id?: string;
}

// ---------------------------------------------------------------------------
// Formatting helpers (exported for reuse and tests)
// ---------------------------------------------------------------------------

function count(value: number): string {
  return value.toLocaleString(NUMBER_LOCALE);
}

function plural(value: number, one: string, many: string): string {
  return `${count(value)} ${value === 1 ? one : many}`;
}

/** `null` for an empty or non-integer value so a bad option value never selects an id. */
export function parseIntersectionId(value: string | null): IntersectionId | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Comparison text for two found routes. The flood-safe route excludes roads the baseline may
 * use, so it is never shorter; a shorter result is still reported rather than hidden.
 */
export function describeRouteComparison(baseline: RouteResult, floodSafe: RouteResult): string {
  const delta = floodSafe.totalDistanceM - baseline.totalDistanceM;
  const sameRoads =
    baseline.roadOrdinals.length === floodSafe.roadOrdinals.length &&
    baseline.roadOrdinals.every((ordinal, index) => ordinal === floodSafe.roadOrdinals[index]);
  if (Math.abs(delta) < DISTANCE_EPSILON_M) {
    return sameRoads
      ? "The flood-safe route follows the same roads as the baseline route. Extra distance: 0 m."
      : "The flood-safe route has the same distance as the baseline route. Extra distance: 0 m.";
  }
  if (delta > 0) {
    return `The flood-safe route adds ${formatDistance(delta)} over the baseline route (${formatDistance(baseline.totalDistanceM)} baseline, ${formatDistance(floodSafe.totalDistanceM)} flood-safe).`;
  }
  return `The flood-safe route is ${formatDistance(-delta)} shorter than the baseline route (${formatDistance(baseline.totalDistanceM)} baseline, ${formatDistance(floodSafe.totalDistanceM)} flood-safe).`;
}

function endpointLabel(id: IntersectionId | null): string {
  return id === null ? "unknown intersection" : landmarkLabelOr(id, `Intersection ${id}`);
}

/** Explicit, text-only description of a no-route outcome. Never describes a partial path. */
export function describeNoRoute(noRoute: NoRouteResult): string {
  switch (noRoute.reason) {
    case "missing-origin":
      return "Select an origin intersection to calculate this route.";
    case "missing-destination":
      return "Select a destination intersection to calculate this route.";
    case "unknown-origin":
      return `${endpointLabel(noRoute.originId)} is not an audited intersection, so the origin is invalid.`;
    case "unknown-destination":
      return `${endpointLabel(noRoute.destinationId)} is not an audited intersection, so the destination is invalid.`;
    case "no-route":
      return noRoute.kind === "flood-safe"
        ? `No route from ${endpointLabel(noRoute.originId)} to ${endpointLabel(noRoute.destinationId)} avoids the submerged roads in this scenario. No partial path is shown.`
        : `No road path connects ${endpointLabel(noRoute.originId)} to ${endpointLabel(noRoute.destinationId)}. No partial path is shown.`;
  }
}

// ---------------------------------------------------------------------------
// Route card parts
// ---------------------------------------------------------------------------

type CardKind = "baseline" | "flood-safe";

const CARD_TITLES: Readonly<Record<CardKind, string>> = {
  baseline: "Baseline route",
  "flood-safe": "Flood-safe route",
};

const CARD_DESCRIPTIONS: Readonly<Record<CardKind, string>> = {
  baseline: "Shortest path. Ignores flooding.",
  "flood-safe": "Shortest path that avoids every submerged road.",
};

const STATUS_ORDER: readonly Extract<StatusKind, "dry" | "frontier" | "submerged">[] = ["dry", "frontier", "submerged"];

function StatusCounts({ route }: { readonly route: RouteResult }): ReactElement {
  return (
    <ul className="route-status-list" data-testid={`route-status-counts-${route.kind}`} aria-label="Roads by status">
      {STATUS_ORDER.map((status) => {
        const value = route.statusCounts[status];
        return (
          <li key={status} data-status={status}>
            <StatusBadge status={status} label={`${STATUS_META[status].label}: ${plural(value, "road", "roads")}`} />
          </li>
        );
      })}
    </ul>
  );
}

function FrontierRisk({ route }: { readonly route: RouteResult }): ReactElement {
  const ordinals = route.frontierRoadOrdinals;
  const testId = `route-frontier-risk-${route.kind}`;
  if (ordinals.length === 0) {
    return (
      <p className="route-frontier" data-testid={testId} data-risk="none">
        <strong>Frontier risk: none.</strong> No frontier roads on this route.
      </p>
    );
  }
  const list = ordinals.join(", ");
  return (
    <div className="route-frontier route-frontier--exposed" data-testid={testId} data-risk="exposed">
      <p>
        <StatusBadge status="frontier" label={`Frontier risk: ${plural(ordinals.length, "frontier road", "frontier roads")}`} />{" "}
        This route is exposed at the flood edge.
        {ordinals.length <= INLINE_ORDINAL_LIMIT ? (
          <>
            {" "}
            Included ROAD ordinals: <span className="route-frontier__ordinals">{list}</span>
          </>
        ) : null}
      </p>
      {ordinals.length > INLINE_ORDINAL_LIMIT ? (
        <details className="route-frontier__details">
          <summary>Show all {count(ordinals.length)} frontier ROAD ordinals</summary>
          <p className="route-frontier__ordinals">{list}</p>
        </details>
      ) : null}
    </div>
  );
}

function SubmergedWarning({ route }: { readonly route: RouteResult }): ReactElement | null {
  const submerged = route.statusCounts.submerged;
  if (submerged === 0) return null;
  return (
    <p className="route-submerged-warning" data-testid={`route-submerged-warning-${route.kind}`}>
      <StatusBadge status="submerged" label={`${plural(submerged, "submerged road", "submerged roads")} on this route`} />{" "}
      This route is not passable in the current scenario.
    </p>
  );
}

interface CardShellProps {
  readonly kind: CardKind;
  readonly state: "found" | "no-route" | "pending";
  readonly stale: boolean;
  readonly children: ReactNode;
}

function CardShell({ kind, state, stale, children }: CardShellProps): ReactElement {
  const headingId = `route-card-${kind}-title`;
  return (
    <article
      className={`route-card route-card--${kind}${state === "no-route" ? " route-card--no-route" : ""}`}
      aria-labelledby={headingId}
      data-testid={`route-card-${kind}`}
      data-state={state}
      data-stale={stale ? "true" : undefined}
    >
      <h3 className="route-card__title" id={headingId}>
        {CARD_TITLES[kind]}
      </h3>
      <p className="route-card__description">{CARD_DESCRIPTIONS[kind]}</p>
      {stale ? (
        <p className="route-card__stale" data-testid={`route-stale-${kind}`}>
          <StatusBadge status="warning" label="Out of date" /> These results may not match the current scenario.
        </p>
      ) : null}
      {children}
    </article>
  );
}

function FoundCard({ route, stale }: { readonly route: RouteResult; readonly stale: boolean }): ReactElement {
  return (
    <CardShell kind={route.kind} state="found" stale={stale}>
      <p
        className="route-card__metrics"
        data-testid={`route-metrics-${route.kind}`}
        data-scenario-revision={route.scenarioRevision}
        data-origin-id={route.originId}
        data-destination-id={route.destinationId}
      >
        <strong className="route-card__distance">{formatDistance(route.totalDistanceM)}</strong>
        <span className="route-card__roads">{plural(route.roadCount, "road segment", "road segments")}</span>
      </p>
      <StatusCounts route={route} />
      <SubmergedWarning route={route} />
      <FrontierRisk route={route} />
    </CardShell>
  );
}

function NoRouteCard({ noRoute, stale }: { readonly noRoute: NoRouteResult; readonly stale: boolean }): ReactElement {
  const invalid = noRoute.code === "INVALID_ENDPOINT";
  return (
    <CardShell kind={noRoute.kind} state="no-route" stale={stale}>
      <div className="route-no-route" data-testid={`route-no-route-${noRoute.kind}`} data-code={noRoute.code}>
        <p>
          <StatusBadge status={invalid ? "error" : "warning"} label={invalid ? "Invalid endpoint" : "No route"} />
        </p>
        <p className="route-no-route__text">{describeNoRoute(noRoute)}</p>
      </div>
    </CardShell>
  );
}

function PendingCard({ kind }: { readonly kind: CardKind }): ReactElement {
  return (
    <CardShell kind={kind} state="pending" stale={false}>
      <p className="route-pending" data-testid={`route-pending-${kind}`}>
        Waiting for results for the current scenario. No route metrics are shown until they arrive.
      </p>
    </CardShell>
  );
}

function SlotCard({ slot, stale }: { readonly slot: RouteSlotView; readonly stale: boolean }): ReactElement {
  return slot.status === "found" ? (
    <FoundCard route={slot.route} stale={stale} />
  ) : (
    <NoRouteCard noRoute={slot.noRoute} stale={stale} />
  );
}

// ---------------------------------------------------------------------------
// Dispatch telemetry
// ---------------------------------------------------------------------------

interface TelemetryTileProps {
  readonly testId: string;
  readonly label: string;
  readonly value: string;
  readonly note?: string;
  readonly tone?: "neutral" | "warning" | "ok" | "muted";
}

function TelemetryTile({ testId, label, value, note, tone = "neutral" }: TelemetryTileProps): ReactElement {
  return (
    <div className={`telemetry-tile telemetry-tile--${tone}`} data-testid={testId}>
      <dt className="telemetry-tile__label">{label}</dt>
      <dd className="telemetry-tile__value">{value}</dd>
      {note !== undefined ? <dd className="telemetry-tile__note">{note}</dd> : null}
    </div>
  );
}

interface DispatchTelemetryProps {
  readonly baseline: RouteSlotView;
  readonly floodSafe: RouteSlotView;
}

/** Baseline and flood-safe distance, detour penalty, and estimated drive time for the route pair. */
function DispatchTelemetry({ baseline, floodSafe }: DispatchTelemetryProps): ReactElement | null {
  const base = baseline.status === "found" ? baseline.route : null;
  const safe = floodSafe.status === "found" ? floodSafe.route : null;
  if (base === null && safe === null) return null;
  const telemetry = base !== null && safe !== null ? computeDispatchTelemetry(base, safe) : null;
  const driveTarget = safe ?? base;
  const driveNote =
    telemetry !== null
      ? `Baseline ${formatDriveTime(telemetry.baselineDriveTimeS)} \u2022 at ${EMERGENCY_SPEED_KMH} km/h`
      : `At ${EMERGENCY_SPEED_KMH} km/h`;
  const penaltyTone = telemetry === null ? "muted" : telemetry.detourPenaltyM > DISTANCE_EPSILON_M ? "warning" : "ok";
  return (
    <section className="route-telemetry" aria-label="Dispatch telemetry" data-testid="route-telemetry">
      <dl className="telemetry-grid">
        <TelemetryTile
          testId="telemetry-baseline"
          label="Baseline distance"
          value={base === null ? "No route" : formatDistance(base.totalDistanceM)}
          note={base !== null && base.statusCounts.submerged > 0 ? `Crosses ${plural(base.statusCounts.submerged, "submerged road", "submerged roads")}` : undefined}
          tone={base !== null && base.statusCounts.submerged > 0 ? "warning" : "neutral"}
        />
        <TelemetryTile
          testId="telemetry-flood-safe"
          label="Flood-safe distance"
          value={safe === null ? "No route" : formatDistance(safe.totalDistanceM)}
          {...(safe !== null ? { note: "Avoids submerged roads" } : {})}
          tone={safe === null ? "warning" : "ok"}
        />
        <TelemetryTile
          testId="telemetry-detour"
          label="Detour penalty"
          value={telemetry === null ? "n/a" : formatDetourPenalty(telemetry)}
          tone={penaltyTone}
        />
        <TelemetryTile
          testId="telemetry-drive-time"
          label="Estimated drive time"
          value={driveTarget === null ? "n/a" : formatDriveTime(driveTimeSeconds(driveTarget.totalDistanceM))}
          note={driveNote}
        />
      </dl>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Diagnosis summary and link
// ---------------------------------------------------------------------------

function diagnosisSentences(diagnosis: IsolationDiagnosis): string[] {
  const originComponent = diagnosis.originActiveComponentId ?? "none";
  const destinationComponent = diagnosis.destinationActiveComponentId ?? "none";
  return [
    diagnosis.originReachable ? "The origin is an active intersection." : "The origin is flooded or not in the graph.",
    diagnosis.destinationReachable
      ? "The destination is reachable from the origin."
      : "The destination is not reachable from the origin.",
    `Active component of origin: ${originComponent}. Active component of destination: ${destinationComponent}.`,
    `${plural(diagnosis.reachableFromOriginCount, "active intersection is", "active intersections are")} reachable from the origin.`,
    `${plural(diagnosis.blockingRoads.length, "blocking road", "blocking roads")} listed.`,
  ];
}

/** Moves focus to the diagnosis panel root, the default for the diagnosis link. */
export function focusIsolationDiagnosis(): void {
  const target = document.getElementById(ISOLATION_DIAGNOSIS_ID);
  if (target === null) return;
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  if (typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "start" });
  target.focus({ preventScroll: true });
}

interface DiagnosisLinkProps {
  readonly view: DiagnosisView | null;
  readonly onShowDiagnosis: (() => void) | undefined;
}

function DiagnosisSummary({ view, onShowDiagnosis }: DiagnosisLinkProps): ReactElement {
  const onClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    if (onShowDiagnosis !== undefined) onShowDiagnosis();
    else focusIsolationDiagnosis();
  };
  let body: ReactNode;
  if (view === null || view.status === "pending") {
    body = <p data-testid="route-diagnosis-status">The isolation diagnosis is being calculated.</p>;
  } else if (view.status === "available" && view.diagnosis !== null) {
    body = (
      <ul className="route-diagnosis__list" data-testid="route-diagnosis-status">
        {diagnosisSentences(view.diagnosis).map((sentence) => (
          <li key={sentence}>{sentence}</li>
        ))}
      </ul>
    );
  } else {
    body = (
      <p data-testid="route-diagnosis-status">
        No isolation diagnosis is available for these endpoints. Check the endpoints and the scenario.
      </p>
    );
  }
  return (
    <section className="route-diagnosis" aria-label="Isolation diagnosis summary" data-testid="route-diagnosis-summary">
      <p className="route-diagnosis__title">
        <strong>No flood-safe route.</strong> The isolation diagnosis explains why.
      </p>
      {body}
      <p>
        <a href={`#${ISOLATION_DIAGNOSIS_ID}`} data-testid="route-show-diagnosis" onClick={onClick}>
          Show full isolation diagnosis
        </a>
      </p>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

function needsEndpointText(routes: RoutesView): string {
  if (routes.originId === null && routes.destinationId === null) {
    return "Select an origin and a destination intersection to compare routes.";
  }
  return routes.originId === null
    ? "Select an origin intersection to compare routes."
    : "Select a destination intersection to compare routes.";
}

export function RouteComparison({
  routes,
  diagnosis = null,
  options,
  enabled,
  disabledReason = null,
  stale = false,
  analysisError = null,
  onSelectOrigin,
  onSelectDestination,
  onSwap,
  onShowDiagnosis,
  id = "route-comparison",
}: RouteComparisonProps): ReactElement {
  const reason = enabled ? null : (disabledReason ?? "Route controls are unavailable until the graph is ready.");
  const hint = reason ?? "Type an intersection id or coordinates, then press Enter. This is the keyboard equivalent of picking on the map.";
  const swapDisabled = !enabled || (routes.originId === null && routes.destinationId === null);

  let comparisonLine: string | null = null;
  if (enabled && routes.status === "ready" && routes.baseline !== null && routes.floodSafe !== null) {
    if (routes.baseline.status === "found" && routes.floodSafe.status === "found") {
      // The detour tile carries the usual case; the sentence is kept for a same-length or shorter result.
      const delta = routes.floodSafe.route.totalDistanceM - routes.baseline.route.totalDistanceM;
      comparisonLine = delta > DISTANCE_EPSILON_M ? null : describeRouteComparison(routes.baseline.route, routes.floodSafe.route);
    } else if (routes.baseline.status === "found" && routes.floodSafe.status === "no-route") {
      comparisonLine = "Comparison unavailable: a baseline route exists but no flood-safe route exists.";
    } else {
      comparisonLine = "Comparison unavailable: both routes are needed to compare distance.";
    }
  }

  let cards: ReactNode = null;
  if (enabled && routes.status === "pending") {
    cards = (
      <>
        <PendingCard kind="baseline" />
        <PendingCard kind="flood-safe" />
      </>
    );
  } else if (enabled && routes.status === "ready" && routes.baseline !== null && routes.floodSafe !== null) {
    cards = (
      <>
        <SlotCard slot={routes.baseline} stale={stale} />
        <SlotCard slot={routes.floodSafe} stale={stale} />
      </>
    );
  }

  return (
    <Panel title="Route comparison" id={id}>
      <div className="route-comparison stack" data-testid="route-comparison" data-status={enabled ? routes.status : "disabled"}>
        <div className="route-selectors">
          <div data-testid="origin-select">
            <AccessibleSelect
              label="Origin intersection"
              options={options}
              value={routes.originId === null ? null : String(routes.originId)}
              onChange={(value) => onSelectOrigin(parseIntersectionId(value))}
              disabled={!enabled}
              hint={hint}
              placeholder="Type an intersection id"
              emptyText="No matching intersections"
              clearLabel="Clear selection for origin"
            />
          </div>
          {onSwap !== undefined ? (
            <button
              type="button"
              className="route-selectors__swap"
              data-testid="route-swap"
              disabled={swapDisabled}
              onClick={onSwap}
            >
              <span aria-hidden="true">{"\u21C5"} </span>
              Swap origin and destination
            </button>
          ) : null}
          <div data-testid="destination-select">
            <AccessibleSelect
              label="Destination intersection"
              options={options}
              value={routes.destinationId === null ? null : String(routes.destinationId)}
              onChange={(value) => onSelectDestination(parseIntersectionId(value))}
              disabled={!enabled}
              hint={reason ?? undefined}
              placeholder="Type an intersection id"
              emptyText="No matching intersections"
              clearLabel="Clear selection for destination"
            />
          </div>
        </div>

        {reason !== null ? (
          <p className="banner banner--warning" data-testid="route-disabled-reason">
            {reason}
          </p>
        ) : null}

        {enabled && routes.endpointError !== null ? (
          <Notice tone="error" title="Endpoint not accepted" className="route-endpoint-error">
            <p data-testid="route-endpoint-error">{routes.endpointError}</p>
          </Notice>
        ) : null}

        {enabled && routes.status === "needs-endpoints" ? (
          <p className="route-needs-endpoints" data-testid="route-needs-endpoints">
            {needsEndpointText(routes)}
          </p>
        ) : null}

        {enabled && routes.status === "pending" ? (
          <div className="route-stale-marker" data-testid="route-stale">
            <p>
              <StatusBadge status="warning" label="Out of date" /> Routes are being recalculated for the current scenario. Results
              from an earlier scenario are hidden.
            </p>
            {analysisError !== null ? (
              <Notice tone="error" title="Route analysis failed">
                <p>{analysisError}</p>
              </Notice>
            ) : null}
          </div>
        ) : null}

        {enabled && routes.status === "ready" && routes.baseline !== null && routes.floodSafe !== null ? (
          <DispatchTelemetry baseline={routes.baseline} floodSafe={routes.floodSafe} />
        ) : null}

        {cards !== null ? <div className="route-cards">{cards}</div> : null}

        {comparisonLine !== null ? (
          <p className="route-comparison__line" data-testid="route-comparison-line">
            {comparisonLine}
          </p>
        ) : null}

        {enabled && routes.status === "ready" && routes.showDiagnosis ? (
          <DiagnosisSummary view={diagnosis} onShowDiagnosis={onShowDiagnosis} />
        ) : null}

      </div>
    </Panel>
  );
}
