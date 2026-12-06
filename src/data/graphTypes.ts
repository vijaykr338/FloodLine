/**
 * Typed model of the audited `graph-compact.rl` graph.
 *
 * Pure module: no React, Leaflet, or RelateDb imports (scripts import it too).
 *
 * The model mirrors the Ground_Truth_Audit exactly. It deliberately has no
 * road names, speed limits, travel times, elevation, or geometry fields,
 * because the audited graph does not contain them.
 */

export type IntersectionId = number;
export type HwmId = number;
export type ComponentId = number;
export type RoadStatus = "dry" | "frontier" | "submerged";

export interface IntersectionRecord {
  readonly kind: "Intersection";
  readonly id: IntersectionId;
  readonly lat: number;
  readonly lon: number;
  readonly component_id: ComponentId;
  readonly is_flooded: boolean;
  readonly is_lcc: boolean;
  readonly hwm_count: number;
}

export interface FloodGaugeRecord {
  readonly kind: "FloodGauge";
  readonly hwm_id: HwmId;
  readonly affected_count: number;
}

export interface RoadRecord {
  readonly kind: "ROAD";
  /** Stable identity assigned at export time; distinguishes parallel roads. */
  readonly ordinal: number;
  readonly fromId: IntersectionId;
  readonly toId: IntersectionId;
  readonly length_m: number;
  readonly status: RoadStatus;
}

export interface FloodLinkRecord {
  readonly kind: "FLOODS";
  readonly hwm_id: HwmId;
  readonly intersectionId: IntersectionId;
}

export interface CoordinateBounds {
  readonly minLat: number;
  readonly maxLat: number;
  readonly minLon: number;
  readonly maxLon: number;
}

/** Entity counts for the four audited record kinds. */
export interface GraphCounts {
  readonly intersections: number;
  readonly gauges: number;
  readonly roads: number;
  readonly floods: number;
}

export interface GraphInventory extends GraphCounts {
  readonly coordinateBounds: CoordinateBounds;
  /** Distinct `Intersection.component_id` values. */
  readonly componentCount: number;
}

export interface GraphSnapshot {
  readonly intersections: readonly IntersectionRecord[];
  readonly gauges: readonly FloodGaugeRecord[];
  readonly roads: readonly RoadRecord[];
  readonly floods: readonly FloodLinkRecord[];
  readonly inventory: GraphInventory;
}

/**
 * Entities omitted from map projection because a coordinate required to draw
 * them is missing, non-finite, or outside WGS84 limits (Requirement 3.5).
 * The omitted records stay in the snapshot and indexes for analysis; only map
 * layers skip them. All id lists are in ascending order.
 */
export interface MapDataWarnings {
  /** Intersections whose own `lat`/`lon` is not renderable. */
  readonly omittedIntersectionIds: readonly IntersectionId[];
  /** ROAD ordinals with at least one endpoint intersection that is not renderable. */
  readonly omittedRoadOrdinals: readonly number[];
  /** Gauges whose linked intersection is missing or not renderable. */
  readonly omittedGaugeHwmIds: readonly HwmId[];
  readonly omittedIntersections: number;
  readonly omittedRoads: number;
  readonly omittedGauges: number;
  /** `omittedIntersections + omittedRoads + omittedGauges`. */
  readonly totalOmitted: number;
}

/**
 * Deterministic latitude/longitude bucket index over intersections with
 * renderable coordinates. The implementation lives in `spatialGrid.ts`.
 */
export interface SpatialGrid {
  /** Number of intersections indexed (those with renderable coordinates). */
  readonly indexedCount: number;
  readonly cellSizeDegrees: number;
  /** Intersection ids whose coordinates fall inside `bounds` (inclusive), in ascending id order. */
  intersectionIdsInBounds(bounds: CoordinateBounds): readonly IntersectionId[];
  /** Nearest indexed intersection to the point, or null when the grid is empty. */
  nearestIntersectionId(lat: number, lon: number): IntersectionId | null;
}

export interface GraphIndexes {
  readonly intersectionById: ReadonlyMap<IntersectionId, IntersectionRecord>;
  readonly gaugeByHwmId: ReadonlyMap<HwmId, FloodGaugeRecord>;
  readonly roadsByFrom: ReadonlyMap<IntersectionId, readonly RoadRecord[]>;
  readonly roadsByTo: ReadonlyMap<IntersectionId, readonly RoadRecord[]>;
  readonly floodIntersectionByHwmId: ReadonlyMap<HwmId, IntersectionId>;
  readonly incidentRoadsByIntersection: ReadonlyMap<IntersectionId, readonly RoadRecord[]>;
  readonly spatialGrid: SpatialGrid;
  /** Map-projection omissions; analysis indexes above still contain every valid record. */
  readonly mapWarnings: MapDataWarnings;
}
