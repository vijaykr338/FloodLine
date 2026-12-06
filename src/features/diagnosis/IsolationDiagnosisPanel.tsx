/**
 * Isolation diagnosis panel (task 10.5; Requirements 7.1, 7.2, 7.3, 7.4, 10.5).
 *
 * Renders the `diagnosisView(state)` selector result:
 * - `not-needed`   a flood-safe route exists, or no origin and destination are selected.
 * - `pending`      both endpoints are selected and the current scenario's results are not in yet.
 * - `unavailable`  the flood-safe route is missing but no diagnosis was produced.
 * - `available`    the full diagnosis (below).
 *
 * The available diagnosis shows: the scenario revision it was calculated from; origin and
 * destination reachability (icon plus text); the active component ids and, when they differ, the
 * component boundary; the count of active intersections reachable from the origin; the count of
 * flood-isolated intersections (0 when nothing is flooded); the verified graph component summary
 * (source data, never overwritten by scenario components); and the ordered blocking roads.
 *
 * Blocking roads are identified only by audited identifiers: position, road ordinal, from and to
 * intersection ids, scenario status badge, distance from the origin in meters, and (when the
 * caller supplies `roadLengthM`) road length in meters. The graph has no road names or travel
 * times, so none are shown. Only the first `BLOCKING_ROADS_PAGE` roads render until the user
 * asks for all of them; the total is always shown.
 *
 * Test hooks: the panel section has `id="isolation-diagnosis"` (task 10.4 links to it). Inside:
 * `data-testid` of `diagnosis-status`, `diagnosis-revision`, `diagnosis-origin-reachability`,
 * `diagnosis-destination-reachability`, `diagnosis-reachable-count`, `diagnosis-flooded-isolated`,
 * `diagnosis-verified-components`, `blocking-roads`, and `blocking-road-<ordinal>`.
 *
 * Presentational and reducer-free: pass `diagnosisView(state)` and `isStale(state)`.
 */
import { useState } from "react";
import type { ReactNode } from "react";
import type { BlockingRoad, IsolationDiagnosis } from "../../analysis/analysisTypes";
import type { DiagnosisView } from "../../app/selectors";
import { Panel } from "../../ui/EmergencyLayout";
import { Notice } from "../../ui/Notice";
import { StatusBadge } from "../../ui/StatusBadge";

/** DOM id of the panel. Route cards link to `#isolation-diagnosis`. */
export const ISOLATION_DIAGNOSIS_ID = "isolation-diagnosis";
/** Blocking roads rendered before the user asks for all of them. */
export const BLOCKING_ROADS_PAGE = 100;

export interface IsolationDiagnosisPanelProps {
  /** Result of `diagnosisView(state)`. */
  readonly view: DiagnosisView;
  /** Result of `isStale(state)`, or any other reason to mark the diagnosis out of date. */
  readonly stale?: boolean;
  /** Current scenario revision; a diagnosis from a different revision is marked out of date. */
  readonly currentScenarioRevision?: number | null;
  /** Road length in meters by road ordinal; when omitted the length column is not shown. */
  readonly roadLengthM?: (roadOrdinal: number) => number | null | undefined;
}

const COUNT_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const METERS_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

function formatMeters(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "Not available" : `${METERS_FORMAT.format(value)} m`;
}

function Fact({ label, testId, children }: { readonly label: string; readonly testId?: string; readonly children: ReactNode }) {
  return (
    <div className="diag-fact">
      <dt>{label}</dt>
      <dd {...(testId !== undefined ? { "data-testid": testId } : {})}>{children}</dd>
    </div>
  );
}

function Reachability({ reachable, yes, no }: { readonly reachable: boolean; readonly yes: string; readonly no: string }) {
  return reachable ? (
    <StatusBadge status="dry" label={yes} />
  ) : (
    <StatusBadge status="error" label={no} />
  );
}

function componentText(id: string | null): string {
  return id === null ? "None (flooded or unknown intersection)" : `Component ${id}`;
}

function BlockingRoadsTable({
  roads,
  roadLengthM,
}: {
  readonly roads: readonly BlockingRoad[];
  readonly roadLengthM: ((roadOrdinal: number) => number | null | undefined) | undefined;
}) {
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? roads : roads.slice(0, BLOCKING_ROADS_PAGE);
  const hidden = roads.length - visible.length;
  const showLength = roadLengthM !== undefined;
  return (
    <div className="stack">
      <div className="scroll-region" role="region" aria-label="Blocking roads table" tabIndex={0}>
        <table className="diag-table" data-testid="blocking-roads">
          <caption className="sr-only">
            Blocking roads on the origin-side frontier, ordered by distance from origin, road length, then road ordinal.
          </caption>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Road ordinal</th>
              <th scope="col">From intersection</th>
              <th scope="col">To intersection</th>
              <th scope="col">Status</th>
              <th scope="col">Distance from origin</th>
              {showLength ? <th scope="col">Road length</th> : null}
            </tr>
          </thead>
          <tbody>
            {visible.map((road, index) => (
              <tr key={road.roadOrdinal} data-testid={`blocking-road-${road.roadOrdinal}`}>
                <td>{index + 1}</td>
                <td>{road.roadOrdinal}</td>
                <td>{road.fromId}</td>
                <td>{road.toId}</td>
                <td>
                  <StatusBadge status={road.status} />
                </td>
                <td>{formatMeters(road.distanceFromOriginM)}</td>
                {showLength ? <td>{formatMeters(roadLengthM(road.roadOrdinal))}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {hidden > 0 ? (
        <div className="cluster">
          <span>
            Showing {COUNT_FORMAT.format(visible.length)} of {COUNT_FORMAT.format(roads.length)} blocking roads.
          </span>
          <button type="button" onClick={() => setShowAll(true)}>
            Show all {COUNT_FORMAT.format(roads.length)} blocking roads
          </button>
        </div>
      ) : roads.length > BLOCKING_ROADS_PAGE ? (
        <div className="cluster">
          <span>Showing all {COUNT_FORMAT.format(roads.length)} blocking roads.</span>
          <button type="button" onClick={() => setShowAll(false)}>
            Show first {BLOCKING_ROADS_PAGE}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function DiagnosisDetails({
  diagnosis,
  roadLengthM,
}: {
  readonly diagnosis: IsolationDiagnosis;
  readonly roadLengthM: ((roadOrdinal: number) => number | null | undefined) | undefined;
}) {
  const { originActiveComponentId: originComponent, destinationActiveComponentId: destinationComponent } = diagnosis;
  const differentComponents = originComponent !== null && destinationComponent !== null && originComponent !== destinationComponent;
  const sameComponentNoPath =
    originComponent !== null && originComponent === destinationComponent && !diagnosis.destinationReachable;
  return (
    <div className="stack">
      <p className="diag-revision" data-testid="diagnosis-revision">
        Calculated from scenario revision <strong>{diagnosis.scenarioRevision}</strong>.
      </p>
      <dl className="diag-facts">
        <Fact label={`Origin (intersection ${diagnosis.originId})`} testId="diagnosis-origin-reachability">
          <Reachability reachable={diagnosis.originReachable} yes="Reachable" no="Not reachable" />
          {diagnosis.originReachable ? null : <span className="diag-fact__note"> Origin is flooded or not in the network.</span>}
        </Fact>
        <Fact label={`Destination (intersection ${diagnosis.destinationId})`} testId="diagnosis-destination-reachability">
          <Reachability reachable={diagnosis.destinationReachable} yes="Reachable" no="Not reachable" />
        </Fact>
        <Fact label="Origin active component" testId="diagnosis-origin-component">
          {componentText(originComponent)}
        </Fact>
        <Fact label="Destination active component" testId="diagnosis-destination-component">
          {componentText(destinationComponent)}
        </Fact>
        <Fact label="Active intersections reachable from origin" testId="diagnosis-reachable-count">
          {COUNT_FORMAT.format(diagnosis.reachableFromOriginCount)} of {COUNT_FORMAT.format(diagnosis.activeIntersectionCount)}{" "}
          active
        </Fact>
        <Fact label="Flooded and isolated intersections" testId="diagnosis-flooded-isolated">
          {COUNT_FORMAT.format(diagnosis.floodedIsolatedIntersectionCount)}
          {diagnosis.floodedIsolatedIntersectionCount === 0 ? " (no flood-induced isolation)" : ""}
        </Fact>
        <Fact label="Verified graph components (source data)" testId="diagnosis-verified-components">
          {COUNT_FORMAT.format(diagnosis.verifiedComponentCount)} audited components
        </Fact>
      </dl>
      {differentComponents ? (
        <p className="diag-boundary" data-testid="diagnosis-boundary">
          <span aria-hidden="true">{"\u2260"}</span> <strong>Component boundary:</strong> the origin is in component{" "}
          {originComponent} and the destination is in component {destinationComponent}. The roads below are the nearest
          blocking roads on the origin side.
        </p>
      ) : null}
      {sameComponentNoPath ? (
        <p className="diag-boundary" data-testid="diagnosis-boundary">
          <span aria-hidden="true">{"\u2192"}</span> <strong>Same component, no directed path:</strong> both endpoints are in
          component {originComponent}, but no one-way road sequence leads from the origin to the destination.
        </p>
      ) : null}
      <h3 className="diag-subtitle">Blocking roads ({COUNT_FORMAT.format(diagnosis.blockingRoads.length)})</h3>
      {diagnosis.blockingRoads.length === 0 ? (
        <p data-testid="blocking-roads-empty">No blocking roads were found on the origin-side frontier.</p>
      ) : (
        <BlockingRoadsTable roads={diagnosis.blockingRoads} roadLengthM={roadLengthM} />
      )}
      <p className="ops-note">Roads are identified by audited ordinal and intersection ids. The graph has no road names or travel times.</p>
    </div>
  );
}

export function IsolationDiagnosisPanel({ view, stale = false, currentScenarioRevision, roadLengthM }: IsolationDiagnosisPanelProps) {
  const diagnosis = view.diagnosis;
  const revisionMismatch =
    diagnosis !== null &&
    currentScenarioRevision !== undefined &&
    currentScenarioRevision !== null &&
    diagnosis.scenarioRevision !== currentScenarioRevision;
  const isStale = stale || revisionMismatch;

  let body: ReactNode;
  switch (view.status) {
    case "not-needed":
      body = (
        <p data-testid="diagnosis-empty">
          <span aria-hidden="true">{"\u2713"}</span> No diagnosis needed. A flood-safe route exists, or no origin and
          destination are selected yet.
        </p>
      );
      break;
    case "pending":
      body = (
        <p data-testid="diagnosis-pending">
          <span aria-hidden="true">{"\u2026"}</span> Calculating for the current scenario.
        </p>
      );
      break;
    case "unavailable":
      body = (
        <Notice tone="warning" title="Diagnosis unavailable">
          <p data-testid="diagnosis-unavailable">
            No flood-safe route exists, but no diagnosis could be produced for the selected endpoints.
            {view.scenarioRevision !== null ? ` Scenario revision ${view.scenarioRevision}.` : ""}
          </p>
        </Notice>
      );
      break;
    case "available":
      body = diagnosis === null ? null : <DiagnosisDetails diagnosis={diagnosis} roadLengthM={roadLengthM} />;
      break;
  }

  return (
    <Panel title="Isolation diagnosis" id={ISOLATION_DIAGNOSIS_ID}>
      <div className="stack" data-testid="diagnosis-status" data-status={view.status} data-stale={isStale ? "true" : "false"}>
        {isStale ? (
          <p className="ops-stale" data-testid="diagnosis-stale">
            <span aria-hidden="true">{"\u23F1"}</span> <strong>Out of date:</strong> this diagnosis belongs to an earlier
            scenario revision.
          </p>
        ) : null}
        {body}
      </div>
    </Panel>
  );
}
