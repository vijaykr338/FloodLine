/**
 * Command Center overlays on the Leaflet map: animated route flow, the convoy, pulsing endpoint
 * markers, water halos, and the highlights for the latest command (critical junction beacons, the
 * closure hazard with severed roads, the route fit).
 *
 * Animation rules:
 * - Moving dashes are SVG `stroke-dashoffset` keyframes on `path` elements, so the route lines use an
 *   SVG renderer. Canvas paths cannot animate with CSS.
 * - Pulsing and bobbing animate the inner elements of each `L.divIcon`. The outer element keeps
 *   Leaflet's `translate3d` position.
 * - The convoy moves by `setLatLng` on a timer. With `prefers-reduced-motion` it sits at the route
 *   midpoint and nothing moves.
 *
 * Every label is set with `textContent`, never as markup.
 */
import * as L from "leaflet";
import type { CommandHighlight } from "../features/floodline/commandHighlight";
import type { CommandMapModel, LatLng, MapBeacon } from "../features/floodline/commandCenterModel";

const CONVOY_PERIOD_MS = 28_000;
const CONVOY_STEP_MS = 120;

function element(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function divIcon(className: string, build: (root: HTMLElement) => void, size: [number, number]): L.DivIcon {
  const root = document.createElement("div");
  build(root);
  return L.divIcon({ className, html: root, iconSize: size, iconAnchor: [size[0] / 2, size[1] / 2] });
}

function reducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Cumulative lengths along a route, in degrees (planar; fine for a convoy on a screen-scale route). */
function routeProfile(points: readonly LatLng[]): { readonly at: number[]; readonly total: number } {
  const at: number[] = [0];
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1] as LatLng, points[i] as LatLng];
    at.push((at[i - 1] ?? 0) + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  return { at, total: at[at.length - 1] ?? 0 };
}

function pointAt(points: readonly LatLng[], profile: { at: number[]; total: number }, fraction: number): L.LatLngExpression {
  const target = fraction * profile.total;
  for (let i = 1; i < points.length; i += 1) {
    const end = profile.at[i] ?? 0;
    if (end < target) continue;
    const start = profile.at[i - 1] ?? 0;
    const span = end - start || 1;
    const t = (target - start) / span;
    const [a, b] = [points[i - 1] as LatLng, points[i] as LatLng];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  return points[points.length - 1] as LatLng;
}

function beaconImpact(beacon: MapBeacon): string {
  if (beacon.label === "detour") {
    const km = beacon.detourDeltaM === null ? "unknown" : `+${(beacon.detourDeltaM / 1000).toFixed(2)} km`;
    return `Detour ${km}`;
  }
  if (beacon.label === "hard_cut") return `Cuts the corridor: ${beacon.severedNodes} intersections severed`;
  return `Severs ${beacon.severedNodes} intersections`;
}

export class CommandMapLayer {
  private readonly map: L.Map;
  private readonly group: L.LayerGroup;
  private readonly flow: L.Renderer;
  private convoyTimer: ReturnType<typeof setInterval> | null = null;
  private lastFlyToken = -1;
  private disposed = false;

  constructor(map: L.Map) {
    this.map = map;
    this.group = L.layerGroup().addTo(map);
    this.flow = L.svg({ padding: 0.5 });
  }

  /** Redraws every overlay for the current model and highlight. A `null` model clears the layer. */
  render(model: CommandMapModel | null, highlight: CommandHighlight): void {
    if (this.disposed) return;
    this.stopConvoy();
    this.group.clearLayers();
    if (model === null) return;

    if (model.unsafeRoute !== null) {
      const active = highlight.kind === "route";
      L.polyline([...model.unsafeRoute] as L.LatLngExpression[], {
        renderer: this.flow,
        className: `cc-flow cc-flow--unsafe${active ? " cc-flow--active" : ""}`,
        weight: active ? 6 : 4,
        interactive: false,
      }).addTo(this.group);
    }
    if (model.safeRoute !== null) {
      const active = highlight.kind === "route";
      L.polyline([...model.safeRoute] as L.LatLngExpression[], {
        renderer: this.flow,
        className: `cc-flow cc-flow--safe${active ? " cc-flow--active" : ""}`,
        weight: active ? 7 : 5,
        interactive: false,
      }).addTo(this.group);
    }

    for (const halo of model.floodHalos) {
      L.marker(halo.at as L.LatLngExpression, {
        icon: divIcon("cc-halo-marker", (root) => root.appendChild(element("span", "cc-halo")), [22, 22]),
        interactive: false,
        keyboard: false,
      }).addTo(this.group);
    }

    if (model.origin !== null) {
      L.marker(model.origin.at as L.LatLngExpression, {
        icon: divIcon(
          "cc-endpoint-marker",
          (root) => {
            root.appendChild(element("span", "cc-endpoint__pulse cc-endpoint__pulse--origin"));
            root.appendChild(element("span", "cc-endpoint__pin", "\u{1F3E5}"));
            root.appendChild(element("span", "cc-endpoint__label", "Staging Hub"));
          },
          [96, 40],
        ),
        interactive: false,
        keyboard: false,
        zIndexOffset: 400,
      }).addTo(this.group);
    }
    if (model.destination !== null) {
      L.marker(model.destination.at as L.LatLngExpression, {
        icon: divIcon(
          "cc-endpoint-marker",
          (root) => {
            root.appendChild(element("span", "cc-endpoint__pulse cc-endpoint__pulse--destination"));
            root.appendChild(element("span", "cc-endpoint__pin", "\u26FA"));
            root.appendChild(element("span", "cc-endpoint__label", "West Shelter"));
          },
          [96, 40],
        ),
        interactive: false,
        keyboard: false,
        zIndexOffset: 400,
      }).addTo(this.group);
    }

    if (highlight.kind === "hazard") {
      if (model.severedRoads.length > 0) {
        L.polyline(model.severedRoads.map((segment) => [segment[0], segment[1]]) as L.LatLngExpression[][], {
          renderer: this.flow,
          className: "cc-severed",
          weight: 4,
          interactive: false,
        }).addTo(this.group);
      }
      for (const hazard of model.hazards) {
        L.marker(hazard.at as L.LatLngExpression, {
          icon: divIcon("cc-hazard-marker", (root) => root.appendChild(element("span", "cc-hazard", "\u2715")), [30, 30]),
          interactive: false,
          keyboard: false,
          zIndexOffset: 700,
        }).addTo(this.group);
      }
    }

    if (highlight.kind === "critical") {
      for (const beacon of model.beacons) {
        const marker = L.marker(beacon.at as L.LatLngExpression, {
          icon: divIcon(
            "cc-beacon-marker",
            (root) => {
              root.appendChild(element("span", "cc-beacon__pulse"));
              root.appendChild(element("span", "cc-beacon", `#${beacon.rank}`));
            },
            [40, 40],
          ),
          keyboard: false,
          zIndexOffset: 600,
        }).addTo(this.group);
        const tip = document.createElement("div");
        tip.className = "cc-tip";
        tip.appendChild(element("strong", "cc-tip__name", beacon.name));
        tip.appendChild(element("span", "cc-tip__impact", beaconImpact(beacon)));
        marker.bindTooltip(tip, { permanent: true, direction: "top", offset: [0, -22], className: "cc-tip-wrap", interactive: false });
      }
    }

    if (model.safeRoute !== null && !model.isolated) this.startConvoy(model.safeRoute);
    this.moveCamera(model, highlight);
  }

  private startConvoy(route: readonly LatLng[]): void {
    const profile = routeProfile(route);
    if (profile.total === 0) return;
    const convoy = L.marker(route[0] as L.LatLngExpression, {
      icon: divIcon("cc-convoy-marker", (root) => root.appendChild(element("span", "cc-convoy", "\u{1F691}")), [34, 34]),
      interactive: false,
      keyboard: false,
      zIndexOffset: 800,
    }).addTo(this.group);
    if (reducedMotion()) {
      convoy.setLatLng(pointAt(route, profile, 0.5));
      return;
    }
    const started = performance.now();
    this.convoyTimer = setInterval(() => {
      if (this.disposed) return;
      const fraction = ((performance.now() - started) % CONVOY_PERIOD_MS) / CONVOY_PERIOD_MS;
      convoy.setLatLng(pointAt(route, profile, fraction));
    }, CONVOY_STEP_MS);
  }

  private stopConvoy(): void {
    if (this.convoyTimer !== null) clearInterval(this.convoyTimer);
    this.convoyTimer = null;
  }

  private moveCamera(model: CommandMapModel, highlight: CommandHighlight): void {
    if (highlight.kind === "critical" && highlight.token !== this.lastFlyToken && model.beacons.length > 0) {
      this.lastFlyToken = highlight.token;
      const bounds = L.latLngBounds(model.beacons.map((beacon) => beacon.at as L.LatLngExpression));
      this.map.flyToBounds(bounds, { padding: [110, 110], maxZoom: 13, duration: 1.2 });
    } else if (highlight.kind === "hazard" && highlight.token !== this.lastFlyToken && model.hazards.length > 0) {
      this.lastFlyToken = highlight.token;
      const hazard = model.hazards[model.hazards.length - 1];
      if (hazard !== undefined) this.map.flyTo(hazard.at as L.LatLngExpression, Math.max(this.map.getZoom(), 12), { duration: 1.0 });
    } else if (highlight.kind === "route" && highlight.token !== this.lastFlyToken && model.safeRoute !== null) {
      this.lastFlyToken = highlight.token;
      this.map.flyToBounds(L.latLngBounds([...model.safeRoute] as L.LatLngExpression[]), { padding: [90, 90], duration: 1.0 });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopConvoy();
    this.group.clearLayers();
    this.group.remove();
  }
}
