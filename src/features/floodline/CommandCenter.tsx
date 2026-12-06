/**
 * Three-pane Command Center: essentials on the left (280px), the dark map in the center (flexible),
 * and the AI command and triage chat on the right (340px).
 *
 * The center pane floats its controls over the map: scenario pills along the top, a collapsible
 * legend pill at the bottom left, and map callouts for the latest command's result. The callouts
 * read the same model as the map layer, so the numbers they show match what is drawn.
 */
import { useState, type ReactNode } from "react";
import type { CommandMapModel } from "./commandCenterModel";
import type { CommandHighlight } from "./commandHighlight";
import type { EssentialsView } from "./commandCenterModel";
import "../../styles/commandCenter.css";

export interface ScenarioPill {
  readonly id: string;
  readonly label: string;
  readonly active: boolean;
  readonly enabled: boolean;
  readonly onSelect: () => void;
}

export interface CommandCenterProps {
  readonly title: string;
  readonly subtitle: string;
  readonly headerActions: ReactNode;
  readonly statusRegion: ReactNode;
  readonly banner?: ReactNode;
  readonly left: ReactNode;
  readonly right: ReactNode;
  readonly map: ReactNode;
  readonly pills: readonly ScenarioPill[];
  readonly highlight: CommandHighlight;
  readonly model: CommandMapModel | null;
  readonly essentials: EssentialsView | null;
  readonly hazardName: string | null;
}

const LEGEND: readonly { readonly swatch: string; readonly label: string }[] = [
  { swatch: "cc-sw cc-sw--safe", label: "Flood-safe route (emerald, animated)" },
  { swatch: "cc-sw cc-sw--unsafe", label: "Baseline route through flood (crimson)" },
  { swatch: "cc-sw cc-sw--severed", label: "Severed from origin by a closure (violet)" },
  { swatch: "cc-sw cc-sw--hazard", label: "Closed intersection (\u2715)" },
  { swatch: "cc-sw cc-sw--beacon", label: "Critical junction beacon (#1 to #3)" },
  { swatch: "cc-sw cc-sw--halo", label: "Flooded intersection (water pulse)" },
  { swatch: "cc-sw cc-sw--convoy", label: "Emergency convoy on the safe route (\u{1F691})" },
];

function kmText(meters: number | null): string {
  return meters === null ? "" : `${(meters / 1000).toFixed(2)} km`;
}

/** Floating callouts for the latest command result, positioned over the map. */
export function MapCallouts({
  highlight,
  model,
  essentials,
  hazardName,
}: {
  readonly highlight: CommandHighlight;
  readonly model: CommandMapModel | null;
  readonly essentials: EssentialsView | null;
  readonly hazardName: string | null;
}) {
  if (model === null) return null;
  if (highlight.kind === "hazard") {
    const none = model.severedNodeTotal === 0;
    return (
      <div className="cc-callout cc-callout--hazard" role="status" data-testid="map-callout-hazard">
        <strong className="cc-callout__title">{`\u2715 Closed: ${hazardName ?? "intersection"}`}</strong>
        <span className="cc-callout__body">
          {none
            ? "No intersection lost its route to the origin."
            : `${model.severedNodeTotal.toLocaleString("en-US")} intersections and ${model.severedRoadTotal.toLocaleString("en-US")} road segments severed from the origin`}
        </span>
      </div>
    );
  }
  if (highlight.kind === "route") {
    if (model.isolated) {
      return (
        <div className="cc-callout cc-callout--isolated" role="alert" data-testid="map-callout-isolated">
          <strong className="cc-callout__title">ISOLATED &mdash; AIRLIFT REQUIRED</strong>
          <span className="cc-callout__body">No flood-safe road connects the origin and destination.</span>
        </div>
      );
    }
    const delta = model.detourDeltaM;
    const deltaText = delta === null ? "" : ` (${delta >= 0 ? "+" : ""}${(delta / 1000).toFixed(2)} km)`;
    return (
      <div className="cc-callout cc-callout--route" role="status" data-testid="map-callout-route">
        <strong className="cc-callout__title">{`${kmText(model.safeRouteDistanceM) || "Safe route"}${deltaText}`}</strong>
        <span className="cc-callout__body">Flood-safe route, change from closures in brackets</span>
      </div>
    );
  }
  if (highlight.kind === "critical" && essentials !== null && essentials.junctions.length > 0) {
    return (
      <div className="cc-callout cc-callout--critical" role="status" data-testid="map-callout-critical">
        <strong className="cc-callout__title">Top critical junctions flagged</strong>
        <span className="cc-callout__body">{essentials.junctions.map((junction) => `#${junction.rank} ${junction.name}`).join(" \u00B7 ")}</span>
      </div>
    );
  }
  return null;
}

export function CommandCenter({
  title,
  subtitle,
  headerActions,
  statusRegion,
  banner,
  left,
  right,
  map,
  pills,
  highlight,
  model,
  essentials,
  hazardName,
}: CommandCenterProps) {
  const [legendOpen, setLegendOpen] = useState(false);
  return (
    <div className="cc-root" data-testid="command-center">
      {statusRegion}
      <header className="cc-header">
        <div className="cc-brand">
          <span className="cc-brand__mark" aria-hidden="true">{"\u25C9"}</span>
          <div>
            <h1 className="cc-brand__title">{title}</h1>
            <p className="cc-brand__subtitle">{subtitle}</p>
          </div>
        </div>
        <div className="cc-header__actions">{headerActions}</div>
      </header>
      {banner !== undefined && banner !== null ? <div className="cc-banner">{banner}</div> : null}
      <div className="cc-grid">
        <aside className="cc-pane cc-pane--left" aria-label="Essentials">
          {left}
        </aside>
        <section className="cc-center" aria-label="Flood map">
          {map}
          <div className="cc-pills" role="group" aria-label="Scenario">
            {pills.map((pill) => (
              <button
                key={pill.id}
                type="button"
                className={`cc-pill${pill.active ? " cc-pill--active" : ""}`}
                aria-pressed={pill.active}
                disabled={!pill.enabled}
                onClick={pill.onSelect}
              >
                {pill.label}
              </button>
            ))}
          </div>
          <div className="cc-callouts">
            <MapCallouts highlight={highlight} model={model} essentials={essentials} hazardName={hazardName} />
          </div>
          <div className="cc-legend">
            <button type="button" className="cc-legend__toggle" aria-expanded={legendOpen} onClick={() => setLegendOpen((open) => !open)}>
              Legend
            </button>
            {legendOpen ? (
              <ul className="cc-legend__list" data-testid="map-legend">
                {LEGEND.map((item) => (
                  <li key={item.label}>
                    <span className={item.swatch} aria-hidden="true" />
                    <span>{item.label}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </section>
        <aside className="cc-pane cc-pane--right" aria-label="AI command and triage">
          {right}
        </aside>
      </div>
    </div>
  );
}
