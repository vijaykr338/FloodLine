/**
 * Versioned constants for the audited graph contract (requirements.md,
 * "Pre-implementation Ground-Truth Audit"). The contract is fixed data, never
 * inferred from whatever graph happens to load.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { CoordinateBounds, GraphCounts, RoadStatus } from "./graphTypes";

/** Bump when any audited value below changes. */
export const GRAPH_CONTRACT_VERSION = "1.0.0" as const;
/** Relate CLI version used for the audit and export. */
export const AUDITED_RELATE_VERSION = "1.5.0" as const;
/** `@relate/relate-wasm` package version used for the audit. */
export const AUDITED_RELATE_WASM_PACKAGE_VERSION = "1.5.0" as const;
/** Schema version of the generated browser graph asset (manifest + records). */
export const GRAPH_ASSET_SCHEMA_VERSION = 1 as const;

export type GraphScalarType = "Integer" | "Float" | "Boolean" | "String";

export interface IntegerRange {
  readonly min: number;
  readonly max: number;
}

export interface GraphContract {
  readonly version: string;
  readonly labels: readonly string[];
  readonly relationshipTypes: readonly string[];
  readonly counts: GraphCounts;
  readonly intersectionProperties: Readonly<Record<string, GraphScalarType>>;
  readonly gaugeProperties: Readonly<Record<string, GraphScalarType>>;
  readonly roadProperties: Readonly<Record<string, GraphScalarType>>;
  readonly floodProperties: Readonly<Record<string, GraphScalarType>>;
  readonly roadStatuses: readonly RoadStatus[];
  readonly coordinateBounds: CoordinateBounds;
  /** Verified `Intersection.component_id` summary. */
  readonly componentSummary: {
    readonly verifiedComponentCount: number;
    readonly componentIdRange: IntegerRange;
  };
  /** Other audited measurements checked by the exporter and validator. */
  readonly audited: {
    readonly floodedIntersections: number;
    readonly lccIntersections: number;
    readonly intersectionsLinkedByFloods: number;
    readonly intersectionIdRange: IntegerRange;
    readonly hwmIdRange: IntegerRange;
    readonly gaugeAffectedCount: number;
    readonly roadStatusCounts: Readonly<Record<RoadStatus, number>>;
    readonly roadLengthRangeM: IntegerRange;
  };
}

export const GRAPH_CONTRACT = {
  version: GRAPH_CONTRACT_VERSION,
  labels: ["Intersection", "FloodGauge"],
  relationshipTypes: ["ROAD", "FLOODS"],
  counts: { intersections: 20896, gauges: 477, roads: 46401, floods: 477 },
  intersectionProperties: {
    id: "Integer",
    lat: "Float",
    lon: "Float",
    component_id: "Integer",
    is_flooded: "Boolean",
    is_lcc: "Boolean",
    hwm_count: "Integer",
  },
  gaugeProperties: { hwm_id: "Integer", affected_count: "Integer" },
  roadProperties: { length_m: "Float", status: "String" },
  floodProperties: {},
  roadStatuses: ["dry", "frontier", "submerged"],
  coordinateBounds: {
    minLat: 35.38776,
    maxLat: 35.77269,
    minLon: -82.70202,
    maxLon: -82.20822,
  },
  componentSummary: {
    verifiedComponentCount: 150,
    componentIdRange: { min: -1, max: 148 },
  },
  audited: {
    floodedIntersections: 441,
    lccIntersections: 17955,
    intersectionsLinkedByFloods: 441,
    intersectionIdRange: { min: 169450910, max: 14412909171 },
    hwmIdRange: { min: 1, max: 884 },
    gaugeAffectedCount: 1,
    roadStatusCounts: { dry: 44910, frontier: 1261, submerged: 230 },
    roadLengthRangeM: { min: 0, max: 7946.38 },
  },
} as const satisfies GraphContract;

/** Audited `ROAD.status` values, in severity order. */
export const ROAD_STATUSES: readonly RoadStatus[] = GRAPH_CONTRACT.roadStatuses;

export function isRoadStatus(value: unknown): value is RoadStatus {
  return typeof value === "string" && (ROAD_STATUSES as readonly string[]).includes(value);
}
