/**
 * Responsive page shell for the emergency-operations interface (Requirements 10.1 to 10.3).
 *
 * Props API (stable):
 * - `title`         app title rendered as the page `h1`.
 * - `graphStatus`   header slot: the live graph status pill (engine and audited counts).
 * - `presets`       header slot: one-click scenario preset pills.
 * - `banner`        slot between header and workspace (errors, graph load progress, contract mismatches).
 * - `map`           slot: the map host.
 * - `floodLine`     slot: the FloodLine panel (`.workspace__floodline`, `data-slot="floodLine"`),
 *                   rendered after the map and before the panels. Optional; absent renders nothing.
 * - `controls`      slot: scenario controls.
 * - `routes`        slot: route comparison and endpoint selectors.
 * - `diagnosis`     slot: isolation diagnosis.
 * - `kpis`          slot: live KPIs.
 * - `gauges`        slot: gauge ranking.
 * - `graphDetails`  slot: collapsible audited graph details, last in the side column.
 * - `statusRegion`  slot: pass `<StatusRegion />`. It is rendered on first render, so the
 *                   live regions exist before any announcement.
 * - `mapLabel`      accessible name of the map region (default `"Flood map"`).
 *
 * Source order is header, banner, map, FloodLine, controls, routes, diagnosis, KPIs, gauges, graph details,
 * at every width. Only CSS (`.workspace*` in emergency.css) changes the arrangement, so keyboard
 * order never differs from the reading order: on wide screens the map fills the left side and the
 * panels form a scrolling column on the right, which is the same order. A slot whose value is
 * `null`, `undefined`, or `false` renders nothing. The skip link targets `#main-content`.
 *
 * Also exports `Panel`, a titled `<section>` for feature panels:
 * `{ title, headingLevel?: 2 | 3, actions?, id?, className?, children }`.
 *
 * No fixed widths: every grid child shrinks (`min-width: 0`) and wide content scrolls inside
 * `.scroll-region`, so the page does not scroll horizontally from 320 to 2,560 CSS pixels.
 */
import { useId } from "react";
import type { ReactNode } from "react";

export const MAIN_CONTENT_ID = "main-content";
export const DEFAULT_APP_TITLE = "Asheville Flood Response Router";

export interface EmergencyLayoutProps {
  readonly title?: string;
  readonly graphStatus?: ReactNode;
  readonly presets?: ReactNode;
  readonly banner?: ReactNode;
  readonly statusRegion?: ReactNode;
  readonly map?: ReactNode;
  /** FloodLine panel; rendered after the map and before `.workspace__panels`. */
  readonly floodLine?: ReactNode;
  readonly controls?: ReactNode;
  readonly routes?: ReactNode;
  readonly diagnosis?: ReactNode;
  readonly kpis?: ReactNode;
  readonly gauges?: ReactNode;
  readonly graphDetails?: ReactNode;
  readonly mapLabel?: string;
}

function hasContent(node: ReactNode): boolean {
  return node !== null && node !== undefined && node !== false;
}

interface SlotProps {
  readonly name: string;
  readonly wide?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}

function Slot({ name, wide = false, className, children }: SlotProps) {
  if (!hasContent(children)) return null;
  const classes = ["workspace__slot", wide ? "workspace__slot--wide" : null, className].filter(Boolean).join(" ");
  return (
    <div className={classes} data-slot={name}>
      {children}
    </div>
  );
}

/** Decorative mark: a river wave under a rising waterline. Hidden from assistive technology. */
function BrandMark() {
  return (
    <svg className="app-brand__mark" width="36" height="36" viewBox="0 0 36 36" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="brand-gradient" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#38bdf8" />
          <stop offset="1" stopColor="#818cf8" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="34" height="34" rx="9" fill="url(#brand-gradient)" />
      <path
        d="M6 21c3.2 0 3.2-3 6.4-3S15.6 21 18.8 21s3.2-3 6.4-3 3.2 3 4.8 3"
        fill="none"
        stroke="#0b1118"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <path
        d="M6 27c3.2 0 3.2-3 6.4-3s3.2 3 6.4 3 3.2-3 6.4-3 3.2 3 4.8 3"
        fill="none"
        stroke="#0b1118"
        strokeOpacity="0.55"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <path d="M18 6l5 8h-10z" fill="#0b1118" />
    </svg>
  );
}

export function EmergencyLayout({
  title = DEFAULT_APP_TITLE,
  graphStatus,
  presets,
  banner,
  statusRegion,
  map,
  floodLine,
  controls,
  routes,
  diagnosis,
  kpis,
  gauges,
  graphDetails,
  mapLabel = "Flood map",
}: EmergencyLayoutProps) {
  return (
    <div className="app-shell">
      <a className="skip-link" href={`#${MAIN_CONTENT_ID}`}>
        Skip to main content
      </a>
      <header className="app-header">
        <div className="app-brand">
          <BrandMark />
          <h1 className="app-brand__title">{title}</h1>
        </div>
        {hasContent(graphStatus) ? (
          <div className="app-header__status" data-slot="graphStatus">
            {graphStatus}
          </div>
        ) : null}
        {hasContent(presets) ? (
          <div className="app-header__presets" data-slot="presets">
            {presets}
          </div>
        ) : null}
      </header>
      {hasContent(banner) ? (
        <div className="app-banner stack" data-slot="banner">
          {banner}
        </div>
      ) : null}
      <main className="workspace" id={MAIN_CONTENT_ID} tabIndex={-1}>
        {hasContent(map) ? (
          <section className="workspace__map" aria-label={mapLabel} data-slot="map">
            {map}
          </section>
        ) : null}
        <Slot name="floodLine" className="workspace__floodline">
          {floodLine}
        </Slot>
        <div className="workspace__panels">
          <Slot name="controls">{controls}</Slot>
          <Slot name="routes">{routes}</Slot>
          <Slot name="diagnosis">{diagnosis}</Slot>
          <Slot name="kpis">{kpis}</Slot>
          <Slot name="gauges" wide>
            {gauges}
          </Slot>
          <Slot name="graphDetails" wide>
            {graphDetails}
          </Slot>
        </div>
      </main>
      {statusRegion}
    </div>
  );
}

export interface PanelProps {
  readonly title: ReactNode;
  readonly headingLevel?: 2 | 3;
  /** Controls rendered to the right of the title (wraps on narrow widths). */
  readonly actions?: ReactNode;
  readonly id?: string;
  readonly className?: string;
  readonly children?: ReactNode;
}

/** Titled panel section; the heading names the region for assistive technology. */
export function Panel({ title, headingLevel = 2, actions, id, className, children }: PanelProps) {
  const generatedId = useId();
  const baseId = id ?? `panel-${generatedId}`;
  const titleId = `${baseId}-title`;
  const Heading = headingLevel === 2 ? "h2" : "h3";
  const classes = ["panel", className].filter(Boolean).join(" ");
  return (
    <section className={classes} id={baseId} aria-labelledby={titleId}>
      <div className="panel__header cluster">
        <Heading className="panel__title" id={titleId}>
          {title}
        </Heading>
        {hasContent(actions) ? <div className="panel__actions cluster">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}
