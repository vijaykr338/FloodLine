/**
 * Small control for choosing which endpoint the next map click assigns
 * (task 10.6; Requirements 3.4, 10.3).
 *
 * The comboboxes in `RouteComparison` are the keyboard equivalent of picking on
 * the map; this control only switches the map between "no pick", "pick origin",
 * and "pick destination". Each button is a toggle (`aria-pressed`), so the
 * active mode is stated in text and not by color alone.
 *
 * Presentational: no reducer, map, or graph imports.
 */
import type { PickMode } from "../map/MapView";
import { Panel } from "../ui/EmergencyLayout";

export interface MapPickControlsProps {
  readonly pickMode: PickMode;
  readonly enabled: boolean;
  readonly onChange: (mode: PickMode) => void;
}

const MODE_TEXT: Readonly<Record<Exclude<PickMode, null>, string>> = {
  origin: "Click an intersection on the map to set the origin.",
  destination: "Click an intersection on the map to set the destination.",
};

export function MapPickControls({ pickMode, enabled, onChange }: MapPickControlsProps) {
  const toggle = (mode: Exclude<PickMode, null>): void => onChange(pickMode === mode ? null : mode);
  return (
    <Panel title="Pick on map" headingLevel={3} id="map-pick-controls">
      <div className="stack" data-testid="map-pick-controls" data-pick-mode={pickMode ?? "none"}>
        <div className="cluster">
          <button
            type="button"
            aria-pressed={pickMode === "origin"}
            disabled={!enabled}
            data-testid="pick-origin"
            onClick={() => toggle("origin")}
          >
            {pickMode === "origin" ? "Picking origin (press to stop)" : "Pick origin on map"}
          </button>
          <button
            type="button"
            aria-pressed={pickMode === "destination"}
            disabled={!enabled}
            data-testid="pick-destination"
            onClick={() => toggle("destination")}
          >
            {pickMode === "destination" ? "Picking destination (press to stop)" : "Pick destination on map"}
          </button>
        </div>
        <p className="route-note" data-testid="pick-mode-status">
          {pickMode === null
            ? "Map picking is off. Use the origin and destination fields for keyboard selection."
            : MODE_TEXT[pickMode]}
        </p>
      </div>
    </Panel>
  );
}
