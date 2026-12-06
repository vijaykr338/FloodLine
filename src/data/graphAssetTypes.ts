/**
 * Types for the generated browser graph asset (`graph-compact.records.json`
 * plus `graph-compact.manifest.json`) and for contract validation results.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphContract } from "./graphContract";
import type {
  CoordinateBounds,
  FloodGaugeRecord,
  FloodLinkRecord,
  GraphCounts,
  GraphInventory,
  IntersectionRecord,
  RoadRecord,
} from "./graphTypes";

/** Provenance and audited metadata written by the export script. */
export interface GraphManifest {
  /** SHA-256 (lowercase hex) of the `graph-compact.rl` source file. */
  readonly sourceSha256: string;
  /** Relate CLI version used for the export (audited: 1.5.0). */
  readonly relateVersion: string;
  /** `@relate/relate-wasm` package version (audited: 1.5.0). */
  readonly packageVersion: string;
  /** Asset schema version (`GRAPH_ASSET_SCHEMA_VERSION`). */
  readonly schemaVersion: number;
  /** Entity counts as queried from the source graph. */
  readonly counts: GraphCounts;
  readonly coordinateBounds: CoordinateBounds;
  /** Number of records actually written for each record stream. */
  readonly recordCounts: GraphCounts;
  /** Distinct `Intersection.component_id` values (audited: 150). */
  readonly componentCount: number;
}

/** The four typed record streams of the browser graph asset. */
export interface GraphAssetRecords {
  readonly intersections: readonly IntersectionRecord[];
  readonly gauges: readonly FloodGaugeRecord[];
  readonly roads: readonly RoadRecord[];
  readonly floods: readonly FloodLinkRecord[];
}

export interface GraphAsset {
  readonly manifest: GraphManifest;
  readonly records: GraphAssetRecords;
}

export type ContractMismatchValue = string | number | boolean;

export interface ContractMismatch {
  /** Dotted location of the difference, e.g. `counts.roads` or `roadProperties.status`. */
  readonly path: string;
  readonly expected: ContractMismatchValue;
  readonly actual: ContractMismatchValue | null;
  /** User-safe description. */
  readonly message: string;
}

export interface ContractValidationResult {
  readonly ok: boolean;
  readonly expected: GraphContract;
  readonly actual: Partial<GraphInventory>;
  readonly mismatches: readonly ContractMismatch[];
}
