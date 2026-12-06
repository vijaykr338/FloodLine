/**
 * Presentation-only types for the offline OpenStreetMap layer and the OSM road
 * shapes, names and highway classes joined to audited `ROAD` relationships.
 *
 * Nothing here is part of the audited graph contract. `src/data` and
 * `src/analysis` must never import this module, and no OSM field is added to
 * `RoadRecord`, `GraphSnapshot` or `GraphIndexes`.
 *
 * Pure module: no React, Leaflet, browser or Node imports.
 */
import type {
  BasemapAssetFailure,
  BasemapChunkLoadResult,
  BasemapLoadResult,
  BasemapStatus,
  OSM_SCHEMA_VERSION,
} from "../basemap/basemapTypes";
import type { CoordinateBounds } from "../data/graphTypes";

export type {
  BasemapAssetFailure,
  BasemapCache,
  BasemapChunkAsset,
  BasemapChunkLoadResult,
  BasemapFeatureClass,
  BasemapLoadResult,
  BasemapStatus,
} from "../basemap/basemapTypes";

/** Required attribution wherever any OSM-derived layer is visible. */
export const OSM_ATTRIBUTION = "© OpenStreetMap contributors, ODbL 1.0";

/** Required provenance text next to every displayed OSM name or road shape. */
export const OSM_PROVENANCE = "OpenStreetMap-derived";

export type LatLonTuple = readonly [lat: number, lon: number];

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export type OSMAssetFileKind = "overview" | "detail";

export interface OSMAssetManifestFile {
  readonly path: string;
  readonly kind: OSMAssetFileKind;
  readonly chunkKey: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly featureCounts: Readonly<Record<string, number>>;
}

/** `public/osm-presentation.manifest.json`. */
export interface OSMAssetManifest {
  readonly schemaVersion: typeof OSM_SCHEMA_VERSION;
  readonly source: {
    readonly pbfFile: "north-carolina-261201.osm.pbf";
    readonly bytes: number;
    readonly sha256: string;
    readonly attribution: typeof OSM_ATTRIBUTION;
  };
  readonly graph: {
    readonly sourceSha256: string;
    readonly recordsSha256: string;
    readonly coordinateBounds: CoordinateBounds;
  };
  readonly bounds: { readonly south: number; readonly west: number; readonly north: number; readonly east: number };
  readonly chunkGrid: {
    readonly cellSizeDegrees: 0.05;
    readonly originLat: number;
    readonly originLon: number;
    readonly rows: number;
    readonly columns: number;
  };
  readonly encoding: {
    readonly codec: "delta-zigzag-varint-v1";
    readonly coordinateScale: 100000;
    readonly simplificationToleranceByBand: Readonly<Record<string, number>>;
  };
  readonly files: readonly OSMAssetManifestFile[];
  readonly totals: {
    /** Feature counts summed over every file, so repeated detail copies are counted each time. */
    readonly byClass: Readonly<Record<string, number>>;
    /** Distinct source features per class (each feature once, however many cells hold a copy). */
    readonly uniqueByClass?: Readonly<Record<string, number>>;
    readonly omittedMultipolygonRelations: number;
  };
  /** Free-text build notes, for example a measured size recorded when a budget was tuned. */
  readonly notes?: readonly string[];
}

export type OSMAssetManifestResult =
  | { readonly ok: true; readonly manifest: OSMAssetManifest }
  | { readonly ok: false; readonly failure: BasemapAssetFailure };

// ---------------------------------------------------------------------------
// Road geometry
// ---------------------------------------------------------------------------

export interface RoadGeometryChunkEntry {
  readonly ordinal: number;
  readonly geometry: { readonly offset: number; readonly length: number };
  /** Index into `strings`; -1 means unnamed. */
  readonly nameIndex: number;
  /** Index into `strings`; -1 means unknown highway class. */
  readonly highwayIndex: number;
}

/** `public/osm-road-geometry/<chunkKey>.json`. */
export interface RoadGeometryChunkAsset {
  readonly schemaVersion: typeof OSM_SCHEMA_VERSION;
  readonly kind: "road-geometry";
  readonly chunkKey: string;
  readonly graphSourceSha256: string;
  readonly roadGraphSha256: string;
  readonly encoding: { readonly codec: "delta-zigzag-varint-v1"; readonly coordinateScale: 100000 };
  readonly strings: readonly string[];
  /** base64url (no padding) canonical varint byte stream. */
  readonly geometry: string;
  readonly entries: readonly RoadGeometryChunkEntry[];
}

export interface RoadGeometryManifestTotals {
  readonly totalRoads: number;
  readonly entryCount: number;
  /** `entryCount / totalRoads * 100`; exactly 100 in a promoted asset. */
  readonly coveragePercent: number;
  readonly namedRoads: number;
  readonly unnamedRoads: number;
  readonly twoPointRoads: number;
  readonly byHighwayClass: Readonly<Record<string, number>>;
  /** Informational only: ROADs whose shape length differs from `ROAD.length_m` by more than 1 m. */
  readonly shapeLengthDiffersCount: number;
  /** Informational only: largest shape length to `ROAD.length_m` ratio. */
  readonly maxShapeToLengthRatio: number;
}

/** `public/osm-road-geometry.manifest.json`. */
export interface RoadGeometryManifest {
  readonly schemaVersion: typeof OSM_SCHEMA_VERSION;
  readonly graphSourceSha256: string;
  readonly graphRecordsSha256: string;
  readonly roadGraph: {
    readonly file: "road_graph.json";
    readonly bytes: number;
    readonly sha256: string;
  };
  readonly encoding: { readonly codec: "delta-zigzag-varint-v1"; readonly coordinateScale: 100000 };
  readonly totals: RoadGeometryManifestTotals;
  readonly chunks: readonly {
    readonly chunkKey: string;
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly uniqueEntryCount: number;
    readonly duplicateEntryCount: number;
  }[];
}

export type RoadGeometryManifestResult =
  | { readonly ok: true; readonly manifest: RoadGeometryManifest }
  | { readonly ok: false; readonly failure: BasemapAssetFailure };

export type RoadGeometryChunkLoadResult =
  | {
      readonly ok: true;
      readonly asset: RoadGeometryChunkAsset;
      /** Entries rejected by per-entry validation; the valid entries remain usable. */
      readonly invalidEntryCount: number;
    }
  | { readonly ok: false; readonly failure: BasemapAssetFailure };

// ---------------------------------------------------------------------------
// Runtime sources and index
// ---------------------------------------------------------------------------

export interface OSMAssetSource {
  loadManifest(signal?: AbortSignal): Promise<OSMAssetManifestResult>;
  loadOverview(signal?: AbortSignal): Promise<BasemapLoadResult>;
  loadDetailChunk(chunkKey: string, signal?: AbortSignal): Promise<BasemapChunkLoadResult>;
}

export interface RoadGeometrySource {
  loadManifest(signal?: AbortSignal): Promise<RoadGeometryManifestResult>;
  loadChunk(chunkKey: string, signal?: AbortSignal): Promise<RoadGeometryChunkLoadResult>;
}

export type RoadGeometryStatus = "loading" | "ready" | "unavailable" | "hash-mismatch";

/** Validated, decoded road shape, name and highway class for one audited `ROAD` ordinal. */
export interface PresentationRoad {
  readonly ordinal: number;
  readonly points: readonly LatLonTuple[];
  readonly osmName: string | null;
  readonly highwayClass: string | null;
}

export interface PresentationRoadIndex {
  readonly status: "ready" | "unavailable" | "hash-mismatch";
  entry(ordinal: number): PresentationRoad | null;
  chunksForBounds(bounds: CoordinateBounds): readonly string[];
  readonly loadedChunkCount: number;
  readonly failedChunkCount: number;
}

/** Status snapshot published through `LeafletControllerOptions.onPresentationStatus`. */
export interface PresentationStatus {
  readonly basemap: BasemapStatus;
  readonly roadGeometry: RoadGeometryStatus;
  readonly loadedDetailChunks: number;
  readonly failedDetailChunks: number;
  readonly loadedGeometryChunks: number;
  readonly failedGeometryChunks: number;
}

/** What the map draws for one audited road. */
export interface RoadDrawPresentation {
  readonly geometrySource: "matched" | "straight-fallback";
  readonly points: readonly LatLonTuple[];
  readonly osmName: string | null;
  readonly highwayClass: string | null;
  readonly vertexCount: number;
}

export interface RouteStreetGroup {
  /** Sanitized OSM name, or "unnamed road". */
  readonly displayName: string;
  readonly osmName: string | null;
  readonly roadOrdinals: readonly number[];
  readonly roadCount: number;
  /** Sum of audited `ROAD.length_m`; drawn shape length is never used. */
  readonly lengthM: number;
  readonly provenance: typeof OSM_PROVENANCE;
}
