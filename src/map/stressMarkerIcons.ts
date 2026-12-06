/**
 * DOM icons for FloodLine map markers (design.md, "Map descriptor, popup, legend, and lifecycle
 * design"; Requirements 11.1, 11.2, 10.5).
 *
 * - Disabled intersection: a square with a cross.
 * - Discovered chokepoint candidate: a diamond with the rank inside. The ring dash pattern encodes
 *   the route-aware label and the selected candidate is drawn filled and larger, so neither label nor
 *   selection depends on color alone.
 *
 * Icons are built with DOM calls and `textContent`, never HTML strings, so no graph-derived value
 * can inject markup. Browser only (needs `document`).
 */
import * as L from "leaflet";

import type { ChokepointDescriptor, DisabledIntersectionDescriptor } from "./mapLayers";

const SVG_NS = "http://www.w3.org/2000/svg";

function svgElement<K extends keyof SVGElementTagNameMap>(name: K, attributes: Readonly<Record<string, string>>): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  return element;
}

/** Square outline with a cross; `descriptor.label` is its accessible name. */
export function createDisabledIntersectionIcon(descriptor: DisabledIntersectionDescriptor): L.DivIcon {
  const size = descriptor.sizePx;
  const pad = 2;
  const svg = svgElement("svg", {
    width: String(size),
    height: String(size),
    viewBox: `0 0 ${size} ${size}`,
    role: "img",
    "aria-label": descriptor.label,
    focusable: "false",
  });
  svg.appendChild(
    svgElement("rect", {
      x: String(pad / 2),
      y: String(pad / 2),
      width: String(size - pad),
      height: String(size - pad),
      fill: "#ffffff",
      stroke: descriptor.color,
      "stroke-width": String(pad),
    }),
  );
  const near = pad + 2;
  const far = size - pad - 2;
  for (const [x1, y1, x2, y2] of [
    [near, near, far, far],
    [near, far, far, near],
  ] as const) {
    svg.appendChild(
      svgElement("line", {
        x1: String(x1),
        y1: String(y1),
        x2: String(x2),
        y2: String(y2),
        stroke: descriptor.color,
        "stroke-width": "2",
        "stroke-linecap": "round",
      }),
    );
  }
  return L.divIcon({
    className: "flood-map-disabled-icon",
    html: svg as unknown as HTMLElement,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

/** Diamond with the rank inside; dashed ring per route-aware label; filled when selected. */
export function createChokepointIcon(descriptor: ChokepointDescriptor): L.DivIcon {
  const size = descriptor.sizePx;
  const half = size / 2;
  const pad = 2;
  const svg = svgElement("svg", {
    width: String(size),
    height: String(size),
    viewBox: `0 0 ${size} ${size}`,
    "aria-hidden": "true",
    focusable: "false",
  });
  svg.appendChild(
    svgElement("polygon", {
      points: `${half},${pad} ${size - pad},${half} ${half},${size - pad} ${pad},${half}`,
      fill: descriptor.selected ? descriptor.color : "#ffffff",
      stroke: descriptor.color,
      "stroke-width": descriptor.selected ? "3" : "2",
      "stroke-dasharray": descriptor.dashArray,
      "stroke-linejoin": "round",
    }),
  );
  const text = svgElement("text", {
    x: String(half),
    y: String(half),
    "text-anchor": "middle",
    "dominant-baseline": "central",
    "font-size": descriptor.text.length > 2 ? "7" : "9",
    "font-weight": "700",
    fill: descriptor.selected ? "#ffffff" : descriptor.color,
  });
  text.textContent = descriptor.text;
  svg.appendChild(text);
  return L.divIcon({
    className: "flood-map-chokepoint-icon",
    html: svg as unknown as HTMLElement,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}
