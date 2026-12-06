/**
 * Typed detail models and their shared text view (design, "Map descriptor, popup, legend, and
 * lifecycle design - popup safety" and "Grounded metrics and GaugeRankingPanel actions";
 * Requirements 9.1-9.6, 10.1-10.10, 11.6, 16.1, 16.4-16.5).
 *
 * One typed detail model exists per entity:
 * - gauge: `GaugeDetailSurface`, built once by the reducer (`src/app/gaugeDetailSurface.ts`);
 * - intersection: `IntersectionDetailSurface`;
 * - chokepoint candidate: `ChokepointDetailSurface`.
 *
 * Each model turns into one `DetailView` here: an identifier row followed by plain-text fact rows.
 * The Leaflet popup (DOM nodes, `textContent`) and the `Non_Map_Detail_Surface` (React text nodes)
 * both render that same `DetailView`, so the facts are identical wherever an entity is selected from
 * (map marker, quick list, full list, GaugeRankingPanel, keyboard control). Every value is data: no row
 * is markup, a query, or executable content.
 *
 * Coordinates that cannot be rendered produce the row text `coordinates unavailable`. The detail
 * stays available; only the map descriptor is omitted.
 *
 * Pure module: no React, Leaflet, DOM, or RelateDb imports.
 */
import { formatDistance } from "../analysis/dispatchTelemetry";
import type { RouteAwareImpactLabel } from "../analysis/routeImpact";
import { detourPolicyText } from "../app/announcements";
import type { GaugeDetailSurface } from "../app/appState";
import { getIntersectionLandmark, landmarkLabelOr } from "../data/ashevilleLandmarks";
import type { HwmId, IntersectionId } from "../data/graphTypes";
import { CHOKEPOINT_LABEL_TEXT, type ChokepointDescriptorInput } from "./mapLayers";
import { formatCoordinates } from "./mapSelection";

export const COORDINATES_UNAVAILABLE_TEXT = "coordinates unavailable";

export type DetailKind = "intersection" | "gauge" | "chokepoint";

/** What a popup or surface describes. `selected` overrides the stored selection for a just-made selection. */
export type DetailTarget =
  | { readonly kind: "intersection"; readonly id: IntersectionId }
  | { readonly kind: "chokepoint"; readonly id: IntersectionId }
  | { readonly kind: "gauge"; readonly id: HwmId; readonly selected?: boolean };

// ---------------------------------------------------------------------------
// Typed models
// ---------------------------------------------------------------------------

/** Candidate facts: present on a chokepoint detail, and on an intersection detail when it is a candidate. */
export interface ChokepointFacts {
  /** 1-based discovery rank; null for a route-intermediate probe that is not an articulation candidate. */
  readonly rank: number | null;
  readonly detachedCount: number;
  readonly detachedPercentage: number | null;
  /** Route-aware label, or `unavailable` when no route-aware result exists. */
  readonly impactLabel: RouteAwareImpactLabel | "unavailable";
  /** Flood-safe route distance change in meters when known; negative is shorter. */
  readonly distanceDeltaM: number | null;
}

interface IntersectionFacts {
  readonly intersectionId: IntersectionId;
  /** Null when the audited coordinate is not renderable (`coordinates unavailable`). */
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly coordinatesAvailable: boolean;
  /** Flood scenario status of the intersection (`active`, `flooded`, or `unknown`). */
  readonly scenarioStatus: string;
  readonly disabled: boolean;
}

export interface IntersectionDetailSurface extends IntersectionFacts {
  readonly kind: "intersection";
  /** Disruption/chokepoint facts when the intersection is a current candidate; null otherwise. */
  readonly candidate: ChokepointFacts | null;
}

export interface ChokepointDetailSurface extends IntersectionFacts {
  readonly kind: "chokepoint";
  readonly candidate: ChokepointFacts;
}

// ---------------------------------------------------------------------------
// Shared text view
// ---------------------------------------------------------------------------

export type DetailRowId =
  | "identifier"
  | "intersection"
  | "linked-intersection"
  | "area"
  | "coordinates"
  | "rank"
  | "simulated-impact"
  | "scenario-status"
  | "disabled"
  | "selected"
  | "detached"
  | "route-impact"
  | "route-delta"
  | "detour-policy"
  | "unavailable";

export interface DetailRow {
  readonly id: DetailRowId;
  /** Complete plain text, assigned as text only. */
  readonly text: string;
  /** Presentation hint; the text always states the status in words. */
  readonly tone?: "flooded";
}

export interface DetailView {
  readonly kind: DetailKind;
  /** `<kind>:<id>`: stable React key and popup key. */
  readonly key: string;
  readonly entityId: number;
  /** Same text as the first row (the identifier row). */
  readonly title: string;
  readonly coordinatesAvailable: boolean;
  /** Identifier row first, then the facts in a fixed order. */
  readonly rows: readonly DetailRow[];
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function coordinateText(available: boolean, lat: number | null, lon: number | null): string {
  return available && lat !== null && lon !== null ? formatCoordinates(lat, lon) : COORDINATES_UNAVAILABLE_TEXT;
}

function scenarioRow(status: string): DetailRow {
  return {
    id: "scenario-status",
    text: `Scenario status: ${status}`,
    ...(status === "flooded" ? { tone: "flooded" as const } : {}),
  };
}

function disabledRow(disabled: boolean): DetailRow {
  return { id: "disabled", text: disabled ? "Disabled" : "Not disabled" };
}

/** Candidate rows. The 500-meter detour policy always follows the route-aware impact rows (Requirement 8.8). */
function candidateRows(facts: ChokepointFacts, includeRank: boolean): readonly DetailRow[] {
  const rows: DetailRow[] = [];
  if (includeRank && facts.rank !== null) rows.push({ id: "rank", text: `Chokepoint candidate rank ${facts.rank}` });
  const percentage = facts.detachedPercentage === null ? "" : ` (${facts.detachedPercentage.toFixed(1)} percent)`;
  rows.push({
    id: "detached",
    text: `Detaches ${plural(facts.detachedCount, "intersection", "intersections")}${percentage}`,
  });
  rows.push({ id: "route-impact", text: `Route impact: ${CHOKEPOINT_LABEL_TEXT[facts.impactLabel]}` });
  if (facts.distanceDeltaM !== null) {
    const delta = facts.distanceDeltaM;
    rows.push({ id: "route-delta", text: `Route delta: ${formatDistance(Math.abs(delta))} ${delta < 0 ? "shorter" : "longer"}` });
  }
  rows.push({ id: "detour-policy", text: detourPolicyText() });
  return rows;
}

/** An "Area" row for a named Asheville landmark; no rows for any other intersection. */
function areaRows(id: number): DetailRow[] {
  const landmark = getIntersectionLandmark(id);
  return landmark === null ? [] : [{ id: "area", text: `Area: ${landmark.area}` }];
}

function view(kind: DetailKind, entityId: number, coordinatesAvailable: boolean, rows: readonly DetailRow[]): DetailView {
  const title = (rows[0] as DetailRow).text;
  return Object.freeze({ kind, key: `${kind}:${entityId}`, entityId, title, coordinatesAvailable, rows: Object.freeze(rows.slice()) });
}

/** Intersection identifier, coordinates, scenario and disabled status, and candidate facts when it is one. */
export function intersectionDetailView(surface: IntersectionDetailSurface): DetailView {
  const id = surface.intersectionId;
  const rows: DetailRow[] = [
    { id: "identifier", text: landmarkLabelOr(id, `Intersection ${id}`) },
    ...areaRows(id),
    { id: "coordinates", text: coordinateText(surface.coordinatesAvailable, surface.latitude, surface.longitude) },
    scenarioRow(surface.scenarioStatus),
    disabledRow(surface.disabled),
  ];
  if (surface.candidate !== null) rows.push(...candidateRows(surface.candidate, true));
  return view("intersection", id, surface.coordinatesAvailable, rows);
}

/** Candidate identifier and rank, intersection, coordinates, statuses, detached count, route-aware impact and policy. */
export function chokepointDetailView(surface: ChokepointDetailSurface): DetailView {
  const id = surface.intersectionId;
  const rank = surface.candidate.rank;
  const rows: DetailRow[] = [
    { id: "identifier", text: rank === null ? "Route-intermediate closure probe" : `Chokepoint candidate ${rank}` },
    { id: "intersection", text: landmarkLabelOr(id, `Intersection ${id}`) },
    ...areaRows(id),
    { id: "coordinates", text: coordinateText(surface.coordinatesAvailable, surface.latitude, surface.longitude) },
    scenarioRow(surface.scenarioStatus),
    disabledRow(surface.disabled),
    ...candidateRows(surface.candidate, false),
  ];
  return view("chokepoint", id, surface.coordinatesAvailable, rows);
}

/**
 * Gauge identifier, linked intersection, coordinates, rank, simulated impact, scenario status, disabled
 * status, and selected state: exactly the fields of the reducer's `GaugeDetailSurface`.
 */
export function gaugeDetailView(surface: GaugeDetailSurface): DetailView {
  const rows: DetailRow[] = [
    { id: "identifier", text: `Flood gauge ${surface.gaugeId}` },
    { id: "linked-intersection", text: landmarkLabelOr(surface.linkedIntersectionId, `Intersection ${surface.linkedIntersectionId}`) },
    { id: "coordinates", text: coordinateText(surface.coordinatesAvailable, surface.latitude, surface.longitude) },
    { id: "rank", text: `Chokepoint rank ${surface.rank}` },
    {
      id: "simulated-impact",
      text: `Simulated impact: ${formatDistance(surface.simulatedImpact)} flooded road within one road hop`,
    },
    scenarioRow(surface.scenarioStatus),
    disabledRow(surface.disabled),
    { id: "selected", text: surface.selected ? "Selected" : "Not selected" },
  ];
  return view("gauge", surface.gaugeId, surface.coordinatesAvailable, rows);
}

/** A detail whose facts are not available yet (for example a gauge with no ranking row). Identifier only. */
export function unavailableDetailView(target: DetailTarget, reason: string): DetailView {
  const title =
    target.kind === "gauge"
      ? `Flood gauge ${target.id}`
      : target.kind === "chokepoint"
        ? landmarkLabelOr(target.id, `Chokepoint candidate at intersection ${target.id}`)
        : landmarkLabelOr(target.id, `Intersection ${target.id}`);
  return view(target.kind, target.id, false, [
    { id: "identifier", text: title },
    { id: "unavailable", text: reason },
  ]);
}

/** Candidate facts from a map/list candidate record. */
export function chokepointFactsFromInput(input: ChokepointDescriptorInput): ChokepointFacts {
  return {
    rank: input.rank,
    detachedCount: input.detachedCount,
    detachedPercentage: input.detachedPercentage ?? null,
    impactLabel: input.impactLabel ?? "unavailable",
    distanceDeltaM: input.distanceDeltaM ?? null,
  };
}
