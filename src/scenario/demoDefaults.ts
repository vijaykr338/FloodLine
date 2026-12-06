/**
 * Default demo state applied when the audited graph finishes loading.
 *
 * The app opens on the Helene Historic Peak scenario with an origin and a destination chosen on
 * the Swannanoa River / French Broad River corridor of Asheville. Under that scenario the
 * baseline route (shortest by audited `ROAD.length_m`, ignoring flood status) crosses flooded
 * intersections and submerged roads, while the flood-safe route takes a visible detour.
 *
 * The two ids were found by searching the audited graph with the production classifier and
 * routing engine (Helene Historic Peak, severity 75): both endpoints are active, the baseline route
 * is 8,443 m over 49 roads and uses 18 submerged roads and 10 flooded intersections, and the
 * flood-safe route is 11,822 m over 90 roads (a 3,379 m detour, +40%). They are application
 * policy, not graph properties. `resolveDemoEndpoints` checks them against the loaded graph, so a
 * graph that no longer contains them starts with no endpoints instead of failing.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphIndexes, IntersectionId } from "../data/graphTypes";
import type { PresetId } from "./scenarioTypes";

/** Preset selected when the graph is ready. */
export const DEFAULT_PRESET_ID: PresetId = "helene-peak";

/** Oteen / Swannanoa River corridor, east Asheville (35.58068, -82.49155). */
export const DEMO_ORIGIN_ID: IntersectionId = 3471362460;

/** Biltmore Village / French Broad River corridor, south Asheville (35.57012, -82.56642). */
export const DEMO_DESTINATION_ID: IntersectionId = 169659519;

export interface DemoEndpoints {
  readonly originId: IntersectionId;
  readonly destinationId: IntersectionId;
}

/** The demo origin and destination when both exist in `indexes`; otherwise null. */
export function resolveDemoEndpoints(indexes: Pick<GraphIndexes, "intersectionById">): DemoEndpoints | null {
  if (!indexes.intersectionById.has(DEMO_ORIGIN_ID) || !indexes.intersectionById.has(DEMO_DESTINATION_ID)) return null;
  return { originId: DEMO_ORIGIN_ID, destinationId: DEMO_DESTINATION_ID };
}
