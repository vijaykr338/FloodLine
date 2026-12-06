/**
 * `Non_Map_Detail_Surface` (design, "Map descriptor, popup, legend, and lifecycle design - popup
 * safety"; Requirements 9.1-9.6, 10.1-10.10, 11.6, 16.1, 16.4-16.5).
 *
 * Shows the same facts as the map popups for the selected gauge, selected chokepoint candidate, and
 * inspected intersection, whether or not the entity has a renderable coordinate. It renders the shared
 * `DetailView` (`src/map/detailSurfaces.ts`), so popup and surface text cannot differ. An entity
 * without a renderable coordinate says `coordinates unavailable` here and stays selectable by list
 * and keyboard; only its map marker is omitted.
 *
 * Every value is a React text node. There is no `dangerouslySetInnerHTML`, interpolated markup, query,
 * or executable content. The region is a native tab stop (`tabIndex=0`) with an accessible name, so a
 * keyboard user reaches it without the map. Selection state is conveyed by words, not color.
 *
 * Presentational and reducer-free: pass `nonMapDetailViews(state, graph, inspectedIntersectionId)`.
 */
import type { DetailView } from "../../map/detailSurfaces";
import { Panel } from "../../ui/EmergencyLayout";

export interface NonMapDetailSurfaceProps {
  readonly views: readonly DetailView[];
  readonly id?: string;
}

const EMPTY_TEXT = "Select an intersection, a flood gauge, or a chokepoint candidate to see its details here.";

function DetailEntry({ view }: { readonly view: DetailView }) {
  const [identifier, ...facts] = view.rows;
  return (
    <article
      className="detail-surface__entry"
      data-testid={`detail-surface-${view.kind}`}
      data-detail-kind={view.kind}
      data-entity-id={view.entityId}
      data-coordinates-available={view.coordinatesAvailable ? "true" : "false"}
      aria-label={view.title}
    >
      <h3 className="detail-surface__title">{identifier === undefined ? view.title : identifier.text}</h3>
      <ul className="detail-surface__facts">
        {facts.map((row) => (
          <li
            key={row.id}
            className={row.tone === "flooded" ? "detail-surface__fact detail-surface__fact--flooded" : "detail-surface__fact"}
            data-row-id={row.id}
          >
            {row.text}
          </li>
        ))}
      </ul>
    </article>
  );
}

export function NonMapDetailSurface({ views, id = "non-map-detail-surface" }: NonMapDetailSurfaceProps) {
  return (
    <Panel title="Selection details" id={id}>
      <div
        className="detail-surface stack"
        role="region"
        aria-label="Details of the selected intersection, flood gauge, and chokepoint candidate"
        tabIndex={0}
        data-testid="non-map-detail-surface"
        data-view-count={views.length}
      >
        {views.length === 0 ? (
          <p className="detail-surface__empty" data-testid="non-map-detail-empty">
            {EMPTY_TEXT}
          </p>
        ) : (
          views.map((view) => <DetailEntry key={view.key} view={view} />)
        )}
      </div>
    </Panel>
  );
}
