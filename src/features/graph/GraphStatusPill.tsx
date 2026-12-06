/**
 * Live graph status pill for the header: `RelateDB WASM • 20,896 Nodes • 46,401 Edges`.
 *
 * The counts come from the loaded and contract-validated graph (`graphStatus(state).counts`), never
 * from constants, so the pill always states what was actually loaded. While the graph loads or
 * after it fails, the pill says so in text. The status dot is decorative; the state is always
 * stated in words (Requirement 10.5).
 *
 * Presentational and reducer-free.
 */
import type { GraphStatusView } from "../../app/selectors";
import { formatCount } from "./GraphStatusPanel";

export interface GraphStatusPillProps {
  /** Result of `graphStatus(state)`. */
  readonly status: GraphStatusView;
}

const ENGINE_LABEL = "RelateDB WASM";

export function GraphStatusPill({ status }: GraphStatusPillProps) {
  const { counts } = status;
  const state = status.failed ? "error" : status.ready && counts !== null ? "ready" : "loading";
  let text: string;
  if (state === "ready" && counts !== null) {
    text = `${ENGINE_LABEL} \u2022 ${formatCount(counts.intersections)} Nodes \u2022 ${formatCount(counts.roads)} Edges`;
  } else if (state === "error") {
    text = `${ENGINE_LABEL} \u2022 Graph failed to load`;
  } else {
    text = `${ENGINE_LABEL} \u2022 Loading graph\u2026`;
  }
  return (
    <p className="status-pill" data-testid="graph-status-pill" data-state={state}>
      <span className="status-pill__dot" aria-hidden="true" />
      <span className="status-pill__text">{text}</span>
    </p>
  );
}
