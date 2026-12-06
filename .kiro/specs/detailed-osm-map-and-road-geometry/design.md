# Design Document: Detailed OSM Map and Road Geometry

## Overview

This feature adds an offline OpenStreetMap presentation layer and OSM road shapes and street names for audited graph roads. The shapes and names are imported from the workspace file `road_graph.json`, which joins one-to-one to the audited ROADs. It changes map projection and presentation data only. The verified graph remains the sole source for routing, scenario classification, KPI calculation, gauge ranking, graph validation, and graph readiness.

The implementation extends the existing `src/basemap` and `src/map` seams instead of adding a second map stack:

- `scripts/buildOsmBasemap.ts` becomes the deterministic basemap builder rather than remaining a v1 roads/water extractor.
- `src/basemap/basemapTypes.ts`, `basemapSource.ts`, and `BasemapLayer.ts` evolve from one eagerly loaded JSON asset to a versioned overview/detail asset family with a bounded runtime cache.
- `src/map/viewportIndex.ts` continues to find graph candidates, while a new presentation index supplies matched geometry and chunk readiness.
- `src/map/mapLayers.ts` continues to produce Leaflet-independent descriptors, but descriptors can carry a matched polyline, a straight-line fallback flag, and label metadata.
- `src/map/leafletController.ts` remains the imperative Leaflet owner. It gains asynchronous presentation asset loading, geometry-aware graph drawing, labels, draw-budget accounting, and the zoom cap of 18.
- Route and diagnosis components receive optional presentation view models. They never call the asset loader and never change analysis results.

The current audited graph has 20,896 intersections, 477 gauges, 46,401 directed `ROAD` relationships, and 477 `FLOODS` relationships. The current graph manifest identifies the graph source with SHA-256 `e7ce06e39c037e6b7c8a62ff315f5d84bae54facfa1922a29686160b613e7837`. The road geometry manifest must bind to that value and must be ignored if it changes.

### Source data finding that shapes the design

`road_graph.json` (21.7 MB; arrays `nodes`, `edges`, `pois`, `hwms`) was compared with `public/graph-compact.records.json`:

- Both have 20,896 nodes with identical ids and coordinates.
- The 46,401 edges and 46,401 ROADs have 46,401 distinct keys each, and the key sets are identical: `(edge.source, edge.target)` equals `(ROAD.fromId, ROAD.toId)`. There are no parallel ROADs and no unjoined ROAD or edge.
- Each edge has `coords` (`[lat, lon]` pairs at 5 decimals, mean 10.7 points, maximum 570, 9,526 edges with two points), `name` (43,351 non-empty, 3,050 empty), and `highway` (14 values, led by `residential` with 34,063). The first and last `coords` equal the endpoint node coordinates (checked on 5,000 edges, re-checked by the build for all).
- 44,520 of 44,598 opposite pairs have exactly reversed `coords`; the other 78 differ.
- Edge `length_m` differs from `ROAD.length_m` for most edges. `ROAD.length_m` is the straight-line endpoint distance (equal for all of the first 5,000 ROADs); edge `length_m` follows the shape. The design keeps `ROAD.length_m` as the only cost and ignores edge `length_m`.
- 10 edge names contain control or markup characters, so name sanitization is exercised by real data.

Because the join is exact, the earlier PBF-based spatial matcher (snap tolerance, candidate search, confidence score, match-rate gate) is removed. The PBF is used only by the basemap builder.

### Design decisions

1. **Node-only, offline build.** The builders run with Node.js and the existing `osm-pbf-parser-node` dependency. Docker, Java, tilemaker, tile servers, and network access are not used.
2. **Two logical passes with bounded retention.** The PBF is replayed only when relation members were not retained during the first pass. In normal extracts, nodes, ways, and relations arrive in a usable order and one stream pass is enough. The fallback replay makes multipolygon assembly correct when a relation references a way that was not retained initially.
3. **Canonical serialized output.** Features are sorted by stable numeric OSM id, classes use fixed enumerations, string tables are lexicographically sorted, and object keys are emitted in a fixed order. Geometry uses signed zigzag varints over delta-encoded integer coordinates. This makes repeated builds byte-identical.
4. **Asset separation.** OSM assets are separate files from `graph-compact.records.json` and `graph-compact.manifest.json`. Presentation loaders depend on the graph manifest only to verify the source hash; analysis modules do not import presentation modules.
5. **Fallback per road.** A missing, invalid, or unloaded road geometry entry never removes a graph road. The projection uses the existing endpoint segment for that road and records the fallback reason in diagnostics.
6. **Provenance labeling.** Every name and road shape is visibly described as `OpenStreetMap-derived`. Route and KPI distances remain the audited endpoint distances, and the interface says they can be shorter than the drawn shape. OSM names are display metadata, never routing inputs or audited graph properties.
7. **Exact join, no matching.** Road shapes and names come from an exact `(fromId, toId)` join to `road_graph.json`. The build fails on any unjoined ROAD, duplicate key, or endpoint mismatch instead of scoring approximate candidates.

## Existing implementation and integration boundary

The existing implementation provides these reusable contracts:

- `GraphSnapshot`, `GraphIndexes`, `RoadRecord`, and `GraphInventory` in `src/data/graphTypes.ts` intentionally contain no OSM fields.
- `routeMetrics.ts` sums only `ROAD.length_m`; `routingEngine.ts` filters roads by scenario status and never reads map data; `isolationDiagnosis.ts` reports audited road ordinals and lengths.
- `viewportIndex.ts` indexes endpoint bounding boxes and exposes `roadSegment()` for the current straight-line projection.
- `mapLayers.ts` owns status styles, panes, legends, route descriptors, and marker descriptors without importing Leaflet or React.
- `leafletController.ts` owns one Leaflet map and coalesces render work through `requestAnimationFrame`.
- `MapView.tsx` loads the current `public/osm-basemap.json` after map creation and treats it as decorative.
- `RouteComparison.tsx`, `IsolationDiagnosisPanel.tsx`, and `announcements.ts` explicitly say that the graph has no names.
- `verifyProduction.ts` runs graph verification, typecheck, build, tests, and browser checks in a fixed order.

The feature keeps those boundaries. The graph types are not expanded with `osmName`, geometry, or highway class. Instead, a `PresentationRoadIndex` is created beside the graph session and passed only to map and presentation view-model code.

## Architecture

### Build and runtime flow

```mermaid
flowchart LR
  PBF[north-carolina-261201.osm.pbf] --> B[Basemap builder]
  RG[road_graph.json] --> M[Road geometry importer]
  GRAPH[Verified graph records + manifest] --> M
  B --> BM[Basemap manifest + overview + detail chunks]
  M --> RM[Road geometry manifest + geometry chunks]
  BM --> BL[Overview/detail loader and LRU cache]
  RM --> GL[Road geometry loader and chunk index]
  GRAPH --> APP[Graph loader and analysis]
  APP --> MAP[LeafletController]
  BL --> MAP
  GL --> MAP
  APP --> PANELS[Route/diagnosis view models]
  GL --> PANELS
```

### Runtime layer architecture

```mermaid
flowchart TB
  subgraph Browser
    React[React MapView and panels]
    Controller[LeafletController]
    Base[DetailedBasemapLayer]
    GraphProjection[Graph projection and draw budget]
    Labels[Label layout and collision resolver]
    Cache[Overview/detail and road-geometry caches]
    Analysis[Existing scenario/routing/KPI services]
  end
  subgraph Panes[Leaflet panes, bottom to top]
    Land[land and natural areas]
    Water[water areas]
    Buildings[buildings]
    Rail[railways]
    Ways[waterways]
    BaseRoads[OSM basemap roads]
    Flood[Flood overlay roads]
    Route[route highlights]
    Markers[intersections and gauges]
    Text[place and street labels]
  end
  React --> Controller
  Controller --> Cache
  Cache --> Base
  Controller --> GraphProjection
  Controller --> Labels
  Base --> Land
  Land --> Water --> Buildings --> Rail --> Ways --> BaseRoads --> Flood --> Route --> Markers --> Text
  Analysis --> GraphProjection
  Analysis --> React
```

### Import flow

```mermaid
flowchart TD
  Start[Load graph records, graph source hash, and road_graph.json] --> Nodes{Node ids and coordinates equal the graph Intersections?}
  Nodes -- no --> Fail[Exit non-zero; print counts and up to 20 offenders; do not promote]
  Nodes -- yes --> Index[Index edges by source and target; reject duplicate keys]
  Index --> Road[Take next ROAD by ordinal]
  Road --> Join{Edge for fromId and toId?}
  Join -- no --> Fail
  Join -- yes --> Orient{First and last coords equal endpoints?}
  Orient -- forward --> Entry[Write ordinal-keyed entry with points, name, highway class]
  Orient -- reversed --> Rev[Reverse points] --> Entry
  Orient -- neither --> Fail
  Entry --> More{More roads?}
  More -- yes --> Road
  More -- no --> Orphans{Any edge unused?}
  Orphans -- yes --> Fail
  Orphans -- no --> Report[Write chunks and manifest; require 100 percent coverage]
```

## Exact file and module layout

### Build-time modules

```text
scripts/
  buildOsmBasemap.ts                 # CLI: npm run build:basemap; rewritten v2 builder
  buildRoadGeometry.ts               # CLI: npm run build:road-geometry (reads road_graph.json, not the PBF)
  verifyOsmAssets.ts                 # reusable verifier used by verifyProduction
  osm/
    pbfReader.ts                     # bounded node/way/relation stream and replay seam
    featureCollector.ts              # tags, bounds, retained-way policy
    multipolygonAssembly.ts          # relation member joining and hole assignment
    basemapEncoder.ts                # simplification, canonical ordering, file output
    roadGraphSource.ts               # read and validate road_graph.json nodes and edges
    roadJoin.ts                      # exact (fromId, toId) join, orientation, name, highway class
    roadGeometryEncoder.ts           # chunk placement, string tables, canonical road chunk files
    roadCoverageReport.ts            # coverage, accounting, informational length diagnostics
```

The shared script modules are pure where possible and do not import React, Leaflet, RelateDB, or the browser. `buildRoadGeometry.ts` reads the same exported graph record schema verified by `verifyGraphAsset.ts` and the root file `road_graph.json`; it does not open the PBF and does not open or mutate `graph-compact.rl`.

## Components and Interfaces

The build and runtime seams use these interfaces so the optional presentation layer cannot leak into graph analysis:

```ts
export interface OSMAssetSource {
  loadManifest(signal?: AbortSignal): Promise<OSMAssetManifestResult>;
  loadOverview(signal?: AbortSignal): Promise<BasemapLoadResult>;
  loadDetailChunk(chunkKey: string, signal?: AbortSignal): Promise<BasemapChunkLoadResult>;
}

export interface RoadGeometrySource {
  loadManifest(signal?: AbortSignal): Promise<RoadGeometryManifestResult>;
  loadChunk(chunkKey: string, signal?: AbortSignal): Promise<RoadGeometryChunkLoadResult>;
}

export interface PresentationRoadIndex {
  readonly status: "ready" | "unavailable" | "hash-mismatch";
  entry(ordinal: number): PresentationRoad | null;
  chunksForBounds(bounds: CoordinateBounds): readonly string[];
  readonly loadedChunkCount: number;
  readonly failedChunkCount: number;
}

export interface BasemapCache {
  get(chunkKey: string): BasemapChunkAsset | null;
  put(chunkKey: string, asset: BasemapChunkAsset): void;
  markFailure(chunkKey: string, reason: string): void;
  retryable(chunkKey: string): boolean;
  readonly size: number;
}

export interface RoadDrawPresentation {
  readonly geometrySource: "matched" | "straight-fallback";
  readonly points: readonly LatLonTuple[];
  readonly osmName: string | null;
  readonly highwayClass: string | null;
  readonly vertexCount: number;
}
```

`LeafletControllerOptions` gains optional `presentationRoads`, `basemapSource`, and `onPresentationStatus` fields. `MapProjectionInput` gains an optional presentation-road index and `MapRenderCounts` gains `drawnVertices`, `omittedRoads`, `streetLabels`, `placeLabels`, `loadedDetailChunks`, and `failedDetailChunks`. These are additive fields; callers that do not supply assets get the current straight-line behavior.

### Runtime modules

```text
src/basemap/
  basemapTypes.ts                    # v2 asset schemas, classes, codec constants
  basemapSource.ts                   # overview/chunk fetch, parse, validation, diagnostics
  basemapCache.ts                    # bounded 24-entry LRU cache and retry state
  BasemapLayer.ts                    # evolved grid/canvas layer for all v2 feature classes
  basemapLabels.ts                   # place/OSM feature label candidates
src/geometry/
  presentationTypes.ts               # road geometry manifest/chunk and presentation metadata
  polylineCodec.ts                   # signed zigzag varint codec, round trips
  roadGeometrySource.ts              # manifest/chunk loading and per-entry validation
  roadGeometryIndex.ts               # ordinal lookup and cell-to-chunk lookup
  routeStreetGrouping.ts             # route grouping and name sanitization
  labelCollision.ts                  # screen rectangles, priorities, caps
src/map/
  viewportIndex.ts                   # existing graph index, extended for geometry vertex estimates
  mapLayers.ts                       # geometry-aware descriptors, labels, fallback styles
  leafletController.ts               # async assets, panes, draw budgets, label rendering
  MapView.tsx                        # optional asset status, accessible summary and notices
src/features/routes/
  RouteComparison.tsx                # optional grouped street-name section
src/features/diagnosis/
  IsolationDiagnosisPanel.tsx        # optional blocking-road names
src/app/
  announcements.ts                   # name-aware route/map announcements
```

`src/geometry` is presentation-only. `src/analysis` and `src/data` do not import it. The route grouping function consumes a `RouteResult`, `RoadRecord` lookup, and an optional `PresentationRoadIndex`, so it cannot change a route.

## Data Models

The graph models remain unchanged. Presentation models are separate and are never added to `GraphSnapshot`, `RoadRecord`, or `GraphIndexes`:

```ts
export interface PresentationRoad {
  readonly ordinal: number;
  readonly points: readonly LatLonTuple[];
  readonly osmName: string | null;
  readonly highwayClass: string | null;
}

export interface RouteStreetGroup {
  readonly displayName: string;
  readonly osmName: string | null;
  readonly roadOrdinals: readonly number[];
  readonly roadCount: number;
  readonly lengthM: number;
  readonly provenance: "OpenStreetMap-derived";
}

type BasemapFeatureClass =
  | "motorway" | "trunk" | "primary" | "secondary" | "tertiary"
  | "unclassified" | "residential" | "living_street" | "service" | "track"
  | "path" | "footway" | "cycleway" | "steps" | "pedestrian"
  | "rail" | "river" | "stream" | "canal" | "water"
  | "forest" | "wood" | "grass" | "meadow" | "farmland"
  | "landuse-residential" | "commercial" | "industrial"
  | "golf" | "pitch" | "nature-reserve" | "building" | "place";
```

`BasemapChunkAsset`, `RoadGeometryChunkAsset`, `OSMAssetManifest`, and `PresentationRoadIndex` are the serialized/runtime models defined in the build and runtime sections below. Every decoded object is frozen or treated as readonly after validation. Invalid entries never enter these maps.

## Build pipeline and asset production

### Source bounds and coordinate policy

The builder uses `GRAPH_CONTRACT.coordinateBounds` and expands it by exactly `0.02` degrees on all four sides. The expanded bounds are recorded in every manifest. OSM and graph coordinates are both WGS84 latitude/longitude. Integer coordinates use scale `100000` (approximately 1.1 meters in latitude); road geometry coordinates in `road_graph.json` already have 5 decimals, so the scale-100000 integers are lossless for them. Basemap coordinates are rounded to that scale.

The builder rejects a non-finite graph coordinate, an OSM coordinate outside WGS84, or an invalid source file. An OSM feature crossing the boundary is clipped into in-bounds runs for lines, while a polygon is retained only when its assembled ring intersects the expanded bounds. The graph coordinate bounds and OSM observed bounds are both logged. A large discrepancy between graph bounds and the OSM extract is a diagnostic only; it never causes invented coordinates.

### Passes and bounded retention

`pbfReader.ts` exposes a normalized stream of nodes, ways, and relations. The collector uses `withTags` to request only tags needed by the feature classifier.

Pass 1:

1. Store only OSM nodes whose coordinates fall within the expanded bounds in `Map<nodeId, {lat, lon}>`. Nodes outside the bounds are not retained, even though their ids may appear in the input.
2. For ways, retain the id, ordered node refs, selected tags, bounding box, and original tag values when the way is a supported highway, railway, waterway, building, area feature, or a possible member of a relevant relation. Retention is bounded to ways whose known-node geometry intersects the expanded bounds.
3. For relevant relations, retain relation id, tags, and ordered `outer`/`inner` way member ids. Relation members are sorted by their source member order for deterministic assembly.
4. Keep only the feature ways needed by the basemap. The way table contains refs, not duplicated coordinate arrays.

Relation members that are not present in the retained-way table trigger a replay of the PBF. Pass 2 requests the missing way ids, reads their refs/tags, and emits only those members. If a member remains unavailable, the relation is omitted and counted. The node map remains bounded by the same expanded coordinate bounds in both passes. The builder logs pass count, retained node/way/relation counts, and missing member counts.

This design trades a possible second sequential PBF read for correctness of multipolygon relations. It avoids storing all statewide nodes and avoids retaining unrelated ways. The normal local extract should use one pass; a fixture can force the replay path.

### Feature classification

The classifier maps tags to fixed classes:

- Highway lines: `motorway`, `trunk`, `primary`, `secondary`, `tertiary`, `unclassified`, `residential`, `living_street`, `service`, `track`, `path`, `footway`, `cycleway`, `steps`, `pedestrian`, plus each `_link` variant. Links inherit the base class (`motorway_link` maps to `motorway`, and so on). `service` remains distinct from minor residential roads in the v2 schema.
- Rail: `railway=rail`.
- Water lines: `waterway=river|stream|canal`.
- Water polygons: closed ways and multipolygon relations tagged `natural=water`, `waterway=riverbank`, or `landuse=reservoir`.
- Areas: `landuse=forest|wood|grass|meadow|farmland|residential|commercial|industrial`; natural forest/wood; leisure `golf_course|pitch|nature_reserve|park|garden`.
- Buildings: any `building=*` closed way or assembled polygon.
- Place labels: nodes with `place=city|town|village|suburb|neighbourhood` and a non-empty `name`.

A road `OSM_Name` is selected from `name`, falling back to `ref`, then an explicit absent-name marker. Raw names are sanitized before display by removing control characters and markup-like delimiters; the original raw tag is never inserted into HTML.

### Multipolygon assembly

`multipolygonAssembly.ts` builds rings from member ways by shared endpoint node ids. It tries both orientations for the next member, always selecting the lowest way id and original member position on ties. A ring is valid only when it closes to its first node and contains at least four coordinates including the repeated closing coordinate. Outer and inner rings are assembled independently.

Inner rings are assigned to exactly one outer ring using a point-in-polygon test on the first inner point. A relation is omitted if an outer/inner member cannot be found, a ring cannot close, an inner ring belongs to zero or multiple outers, or the result has invalid coordinates. The omission counter and relation ids are written to the build log and manifest diagnostics. Valid relation features do not lose vertices during assembly other than the documented per-zoom simplification.

### Simplification and chunking

Geometry is simplified separately for the overview and detail bands with integer Douglas-Peucker tolerances recorded in the manifest:

| Output | Zoom band | Tolerance in scaled integer units |
|---|---:|---:|
| Overview | 8-10 | 8 |
| Overview | 11-12 | 4 |
| Detail | 13-14 | 3 |
| Detail | 15-16 | 2 |
| Detail | 17-18 | 1 |

The first and last points of a line are never removed. Polygon rings are simplified while preserving closure; if simplification would reduce a ring below four points, the unsimplified ring is used. A feature stores the geometry for the highest applicable band, so loading a detail chunk at zoom 18 never requires rebuilding geometry.

The `Chunk_Grid` is a fixed `0.05` degree latitude/longitude grid over the expanded graph bounds. The overview is one always-loaded asset for zooms 8-12. Detail features are copied into every grid cell their bounding box intersects, including a one-cell geometry margin, so a viewport can load a feature crossing a cell boundary. Runtime deduplication uses the stable feature id. Road geometry uses the same grid; a road entry may appear in multiple chunk indexes, but ordinal lookup retains one validated entry.

### Canonical encoding

`polylineCodec.ts` uses this format for line and ring coordinate streams:

1. Convert `[lat, lon]` to signed integers by rounding each coordinate times `100000`.
2. Delta encode alternating latitude and longitude integers from an initial `(0,0)` origin.
3. Zigzag each signed delta: `(n << 1) ^ (n >> 31)`.
4. Encode each unsigned value as a canonical little-endian base-128 varint.
5. Store the resulting bytes as base64url without padding in the JSON asset envelope.

A geometry table stores one byte stream per asset and each feature has `{offset, length, ringOffsets}`. This removes repeated JSON number overhead while keeping assets fetchable with the existing `fetch().json()` path. No floating-point coordinates are serialized in geometry. The parser rejects truncated varints, non-canonical varints, odd coordinate counts, impossible ring offsets, and coordinates outside the manifest bounds.

### Asset schemas

The common manifest is `public/osm-presentation.manifest.json`:

```ts
interface OSMAssetManifest {
  schemaVersion: 2;
  source: {
    pbfFile: "north-carolina-261201.osm.pbf";
    bytes: number;
    sha256: string;
    attribution: "© OpenStreetMap contributors, ODbL 1.0";
  };
  graph: { sourceSha256: string; recordsSha256: string; coordinateBounds: CoordinateBounds };
  bounds: { south: number; west: number; north: number; east: number };
  chunkGrid: { cellSizeDegrees: 0.05; originLat: number; originLon: number; rows: number; columns: number };
  encoding: { codec: "delta-zigzag-varint-v1"; coordinateScale: 100000; simplificationToleranceByBand: Record<string, number> };
  files: Array<{ path: string; kind: "overview"|"detail"; chunkKey: string; bytes: number; sha256: string; featureCounts: Record<string, number> }>;
  totals: { byClass: Record<string, number>; omittedMultipolygonRelations: number };
}
```

`osm-presentation.manifest.json` describes the basemap files only and is written by `build:basemap`. Road geometry has its own manifest, `public/osm-road-geometry.manifest.json`, written by `build:road-geometry`, so the two builders are independent and neither rewrites the other's output.

The basemap file envelope is deterministic:

```ts
interface BasemapChunkAsset {
  schemaVersion: 2;
  kind: "basemap-overview" | "basemap-detail";
  chunkKey: "overview" | string;
  strings: readonly string[];
  classes: readonly string[]; // classes used by this file, in schema order; tuples index into it
  geometry: string; // base64url canonical varint byte stream
  // Positional tuple per feature, sorted by id. `extras` is omitted when empty.
  features: readonly [
    id: number,
    classIndex: number,
    minZoom: number,
    geometryOffset: number,
    geometryLength: number,
    extras?: {
      ringOffsets?: readonly number[]; // areas with holes only
      nameIndex?: number;
      placeType?: "city"|"town"|"village"|"suburb"|"neighbourhood";
    },
  ][];
}
```

`expandBasemapFeature` in `src/basemap/basemapTypes.ts` turns a tuple into the logical feature `{id, class, minZoom, geometry: {offset, length, ringOffsets?}, nameIndex?, placeType?}`. The tuple form is the result of open decision 2: as objects the per-feature JSON cost about 90 bytes and, with 18,000 to 21,000 features in the densest cells, pushed four chunks over the 1.5 MB budget (largest 2,856,412 bytes); the tuple form costs about 30. Cells copy a feature only into the cells its bounding box touches (no margin), and a single-ring area omits `ringOffsets`.

Features and strings are sorted before serialization. Area features with holes use ring offsets where the first ring is outer and subsequent rings are holes; an area without `ringOffsets` is one ring spanning its whole geometry. A class-specific feature count in the manifest includes repeated detail copies; the manifest also records unique source feature counts.

Road geometry chunk files, at `public/osm-road-geometry/<chunkKey>.json`, use:

```ts
interface RoadGeometryChunkAsset {
  schemaVersion: 2;
  kind: "road-geometry";
  chunkKey: string;
  graphSourceSha256: string;
  roadGraphSha256: string;
  encoding: { codec: "delta-zigzag-varint-v1"; coordinateScale: 100000 };
  strings: readonly string[];   // sorted unique names and highway classes
  geometry: string;
  entries: readonly {
    ordinal: number;
    geometry: { offset: number; length: number };
    nameIndex: number;     // -1 means unnamed
    highwayIndex: number;  // -1 means unknown
  }[];
}
```

`osm-road-geometry.manifest.json` records `schemaVersion`, `graphSourceSha256`, the graph records SHA-256, the Road_Graph_Source file name, byte size and SHA-256, the codec, per-chunk path, bytes, SHA-256, unique and duplicate entry counts, and totals: `totalRoads`, `entryCount`, `coveragePercent` (100), `namedRoads`, `unnamedRoads`, `twoPointRoads`, `byHighwayClass`, and informational `shapeLengthDiffersCount` and `maxShapeToLengthRatio`. Every ROAD has exactly one entry. The graph source hash is checked against `public/graph-compact.manifest.json` at build and load time.

Size estimate: 46,401 entries with a mean of 10.7 points, stored as delta-zigzag varints, are about 1 to 2 MB before base64url and chunk duplication (a road crossing a cell border is stored in each cell), far under the 15 MB budget. Both directions of a two-way street are stored separately because 78 opposite pairs have different shapes.

### Atomic output and provenance

Each output is written as `<file>.tmp-<pid>-<sequence>`, flushed and closed, then renamed to its final path. The builder writes the manifest last using the same operation. A missing/unreadable PBF is checked before any output is opened; the process exits nonzero and existing final files remain unchanged. The PBF, `road_graph.json`, graph records, and `.rl` source are opened read-only and their hashes are captured before writing.

## ROAD geometry import

### Inputs and validation

`buildRoadGeometry.ts` loads the verified graph records and manifest, validates the audited counts and source hash, then reads `road_graph.json`. `roadGraphSource.ts` parses only `nodes` and `edges` and ignores `pois`, `hwms`, and all edge fields other than `source`, `target`, `name`, `highway`, and `coords`. It checks:

- `nodes` and `edges` are arrays; each node id is a safe integer with finite WGS84 `lat`/`lon`;
- the node id set and coordinates equal the 20,896 graph Intersections (a count and a per-id comparison);
- each edge has integer `source` and `target` that exist in `nodes`, and `coords` of at least two finite WGS84 `[lat, lon]` pairs.

The file is 21.7 MB, so the importer reads it once with `JSON.parse` (about 0.2 s and well under 1 GB of memory in a measured run) and drops the ignored arrays before encoding.

### Exact join

`roadJoin.ts` builds a map from the key `source + ">" + target` to the edge. It fails on a duplicate edge key and on a duplicate ROAD key (parallel ROADs), because either would make the join ambiguous. For each ROAD by ascending ordinal:

1. Look up the edge for `fromId>toId`. A missing edge is a failure.
2. Compare the first and last `coords` with the Intersection coordinates at scale 100000 (integer equality). If both match, keep the points. If the first equals the `toId` coordinate and the last equals the `fromId` coordinate, reverse the points. Otherwise fail.
3. Take `name` trimmed (empty or missing gives `nameIndex = -1`) and `highway` (missing gives `highwayIndex = -1`).

After all ROADs, any edge not used by a ROAD is a failure. No distance is computed to decide the join. `ROAD.length_m` is never changed.

The importer also computes the geodesic shape length of each entry and counts entries that differ from `ROAD.length_m` by more than 1 m, plus the largest ratio. These two numbers go into the manifest and the build log for information. They are not a pass/fail check, because the audited `length_m` is an endpoint distance by construction.

### Chunk placement and encoding

`roadGeometryEncoder.ts` places each entry in every 0.05 degree Chunk_Grid cell that its bounding box intersects, with entries sorted by ordinal and strings sorted lexicographically. Points are encoded with the shared `delta-zigzag-varint-v1` codec at scale 100000 without simplification, so decoded points equal the source coordinates. Each chunk must stay at or under 1,000,000 bytes; if a cell would exceed it, the encoder fails the build and reports the cell (a design change, such as sub-chunking, is then needed; none is expected at the measured size).

### Coverage report and gate

`roadCoverageReport.ts` computes `coveragePercent = entryCount / totalRoads * 100`, which must be exactly 100 for a promoted asset, plus the named, unnamed, two-point, and per-class counts. A failure exits non-zero after printing the failure kind counts (unjoined ROADs, duplicate ROAD keys, duplicate edge keys, unused edges, orientation failures, node mismatches) and up to 20 offending ordinals or keys per kind. The manifest is written last and only after every chunk file has been written, so a failed build leaves the previous promoted asset in place.

## Runtime architecture

### Load order and optional state

`MapView` creates the graph map controller exactly as before. It then starts independent same-origin requests:

1. Load and validate `osm-presentation.manifest.json` and the overview asset.
2. If overview fails, try the existing `osm-basemap.json` v1 asset through the compatibility parser.
3. At zoom >=13, compute padded detail cells and request missing detail chunks.
4. When the road manifest hash matches the graph source hash, request geometry chunks for the padded viewport cells. Otherwise mark geometry globally unavailable and use straight lines.

No request is awaited by `Graph_Data_Loader`; graph-ready dispatch happens on the existing path. `MapView` publishes `data-basemap-status`, `data-road-geometry-status`, failed chunk count, loaded chunk count, fallback road count, drawn vertex count, and omitted label/road counts for tests and diagnostics.

`basemapCache.ts` stores decoded detail chunks in an LRU map with capacity 24. A successful access moves a chunk to the newest position. A failed request is retained as one retryable failure; the next viewport change intersecting that cell retries once. Further failures stay unavailable for the current map session and produce one non-blocking notice with the failed-chunk count. Decoding and tile drawing are scheduled in small tasks; a chunk completion never blocks interaction for more than 50ms on the Reference_Device.

### Basemap drawing and panes

`BasemapLayer.ts` remains the grid/canvas layer, but its indexes become per feature class and its source is a `BasemapDataSource` rather than one v1 object. It draws only features selected for the current zoom and tile bounds. The pane order and z-indexes are:

| Layer | Pane role | Content |
|---|---:|---|
| land/natural | 200 | forest, wood, grass, meadow, farmland, landuse, leisure |
| water | 210 | water polygons and holes |
| buildings | 220 | building footprints |
| railways | 230 | railway lines |
| waterways | 240 | rivers, streams, canals |
| basemap roads | 250 | OSM highway lines |
| graph dry/frontier/submerged | 410/420/430 | audited graph overlay |
| routes | 460 | baseline and flood-safe route highlights |
| intersections/gauges | 470/480 | graph markers |
| labels | 500 | place and street labels |

The dark background is `#0b1118`. Basemap fills and lines are checked as design tokens to keep contrast at most 3:1 against that background. Flood overlay widths remain at least 1.5 times the corresponding basemap road width. The existing status dash patterns and text legend remain unchanged for matched and straight roads. A valid-asset straight fallback receives a distinct `short-dash`/butt variant and the legend text `Straight-line fallback; OpenStreetMap geometry unavailable for this ROAD`.

The map attribution control receives `© OpenStreetMap contributors, ODbL 1.0` whenever the overview, a detail chunk, or road geometry is visible. The application data-provenance/About text repeats that attribution. No tile layer is introduced.

Zoom behavior is explicit:

- `8..12`: overview motorway/trunk/primary/secondary/tertiary roads, rivers, railways, water areas above 0.05 km², forest/park areas, and city/town labels.
- `13..18`: load padded detail cells and add village/suburb/neighbourhood labels.
- `14..18`: add residential, unclassified, living street, service, and track roads.
- `15..18`: add buildings.
- `16..18`: add paths, footways, cycleways, pedestrian ways, and steps.

`LeafletController` changes `MAX_ZOOM` from 19 to 18. Reduced-motion mode disables tile/label fade and map animation transitions.

### Geometry-aware graph projection

`roadGeometryIndex.ts` exposes:

```ts
interface PresentationRoadIndex {
  readonly status: "ready" | "unavailable" | "hash-mismatch";
  readonly entry(ordinal: number): PresentationRoad | null;
  readonly chunksForBounds(bounds: CoordinateBounds): readonly string[];
  readonly loadedChunkCount: number;
  readonly failedChunkCount: number;
}

interface PresentationRoad {
  readonly ordinal: number;
  readonly points: readonly LatLonTuple[];
  readonly osmName: string | null;
  readonly highwayClass: string | null;
}
```

`buildRoadDescriptors()` first asks for a validated entry. It uses its points when the entry is available, otherwise the two endpoint points from `ViewportIndex.roadSegment()`. It always uses the scenario overlay status and the existing `ROAD_STATUS_STYLES`. `RoadDrawDescriptor` adds `geometrySource: "matched" | "straight-fallback"` and `vertexCount`.

`buildRouteDescriptor()` walks each route road ordinal instead of only joining intersection points. It appends the matched points in travel order and reverses a geometry only defensively if endpoint orientation disagrees. A missing entry appends the endpoint pair. Invalid graph coordinates still split a route exactly as before. Route membership, order, distance, status counts, and intersection ids are untouched.

Opposite roads are drawn from their own points without lateral offset (they are exact reverses for 44,520 of 44,598 pairs). Pane z-order and a stable ordinal sort draw the most severe status last in the order submerged, frontier, dry. This is a visual rule only; both directed ROADs remain present.

### Draw budgets and priority

`selectRoadsWithinVertexBudget()` is a pure helper. It assigns priority tuples:

```text
route road: 4
submerged: 3
frontier: 2
dry: 1, then descending ROAD.length_m, then ascending ordinal
```

It selects until 120,000 graph polyline vertices, with routes before status roads. The projection exposes `drawnVertexCount`, `omittedRoadCount`, and `omittedRoadOrdinals`. The map status text reports omitted roads whenever nonzero.

Below zoom 12, dry matched geometry is simplified to endpoint or two-point geometry first. Non-dry roads are retained with a two-point representation if necessary, ensuring all 46,401 production roads can fit under the 120,000-vertex cap when the whole audited extent is visible. At higher zooms, actual geometry is used and the priority policy applies. This is the explicit trade-off between low-zoom context and detail.

### Labels and collision handling

`labelCollision.ts` creates screen-space candidates after the map projection is available:

- graph street labels use matched OSM names and the road midpoint/longest readable segment;
- basemap road labels use feature name tables;
- place labels use place type and point geometry;
- candidate font size is at least 11 CSS pixels, with a dark halo and accessible text equivalent.

A label candidate contains a stable id, source type, status, road class/place type, text, angle, screen bounding box, and priority tuple. Angles are normalized to no more than 90 degrees from horizontal. Candidates are sorted by place rank, submerged/frontier status, road class, and lexicographic OSM name. The collision pass accepts a candidate only when its rectangle does not intersect an accepted rectangle. It emits at most 120 street labels and 60 place labels per frame. A connected road segment gets at most one street label.

Labels are drawn in the label pane and mirrored in the accessible map summary. Color never carries the only meaning: road status retains dash/weight/text cues, basemap classes have legend text or shape/position cues, and labels have a halo.

## Street-name data flow

### Shared presentation metadata

The graph remains unchanged. Components receive a read-only `PresentationRoadIndex` through an optional prop or selector-created view model. If the index is absent, all existing text and behavior remain valid.

`routeStreetGrouping.ts` returns:

```ts
interface RouteStreetGroup {
  readonly displayName: string; // sanitized OSM name or "unnamed road"
  readonly osmName: string | null;
  readonly roadOrdinals: readonly number[];
  readonly roadCount: number;
  readonly lengthM: number; // sum of audited ROAD.length_m
  readonly provenance: "OpenStreetMap-derived";
}
```

It walks `RouteResult.roadOrdinals` in order, groups consecutive equal names, groups consecutive unnamed entries as unnamed road, and sums the corresponding audited `length_m`. A ROAD with no valid presentation entry contributes to the `unnamed road` group. No matched-geometry length is used in the group total.

### Route card

`RouteComparison.tsx` receives optional grouped street entries for each found route. It renders a supplementary section labelled exactly `Street names from OpenStreetMap`, with a keyboard-focusable list in route order. Each item includes name, ROAD count, and audited length. A missing name is rendered as `unnamed road`. The panel also shows `OpenStreetMap-derived` adjacent to the list, with a one-line note that distances are audited endpoint distances and can be shorter than the drawn route shape. Existing distance, ROAD count, status counts, route descriptions, and no-route states are unchanged.

The route selection summary uses the incident ROADs at origin and destination, selects up to two distinct sanitized OSM names in deterministic order, and includes the same provenance text. It does not infer names when the geometry asset is unavailable.

### Isolation diagnosis

`IsolationDiagnosisPanel.tsx` receives an optional `roadPresentation(ordinal)` callback or a precomputed map. Each blocking-road row keeps ordinal, endpoints, status, distance from origin, and audited `ROAD.length_m`, then adds the OSM name or `unnamed road`. The table caption and focus order remain unchanged. When names are absent, the old ordinal-only table still renders.

### Accessible summary and announcements

`MapView.tsx` adds to its existing `map-summary` text:

- visible submerged-road count;
- visible frontier-road count;
- up to ten distinct named roads, sorted by status severity descending and then sanitized OSM name ascending;
- an explicit statement that names and road shapes are OpenStreetMap-derived and that distances are audited endpoint distances.

When a route changes, `announcements.ts` announces the number of named street groups and the first and last group names, while preserving the existing distance and road-count text. The live-region message says that names are supplementary and OpenStreetMap-derived. Reduced motion does not suppress announcements.

## Error Handling

### Validation and asset failure handling

### Runtime asset validation

`basemapSource.ts` validates the manifest version, source metadata, bounds, codec, chunk file hashes, and feature envelope before decoding. A top-level failure rejects the entire file and records a diagnostic. Within a valid file, each feature is validated independently; invalid entries are skipped while valid entries remain available.

`roadGeometrySource.ts` validates the top-level schema, `graphSourceSha256`, road graph hash, chunk key, codec, ordinal type, name and highway index ranges, geometry offsets, at least two points, and finite coordinates. It cross-checks each ordinal against the graph and checks that the first and last points equal the graph endpoint coordinates at scale 100000. Invalid entries are ignored. A top-level or graph-hash failure rejects the complete road geometry asset and switches all roads to straight fallback.

The production verifier performs the same checks plus manifest byte size/SHA-256, feature-class coverage, road coverage recomputation (must be 100 percent), exact endpoint checks, and budget checks. It reports `file name`, `check name`, `measured value`, and `limit` for failures.

### Failure and fallback matrix

| Failure | Runtime behavior | Diagnostic/recovery |
|---|---|---|
| Missing/unreadable overview | Use v1 `osm-basemap.json`; if unavailable use dark background | Non-blocking `Detailed basemap unavailable` notice; graph remains ready |
| Invalid overview top-level schema/hash | Ignore overview and use the same fallback | Record file/check reason |
| Invalid detail entry | Skip only that feature | Count invalid entries; other features draw |
| Detail chunk fetch/decode failure | Keep overview and prior chunks; retry once on next intersecting viewport | Notice failed-chunk count; no uncaught error |
| Missing road manifest or chunk | Draw every affected ROAD as endpoint line; no graph street labels | `Road geometry and street names unavailable` notice |
| Road top-level schema/version/hash mismatch | Ignore complete road asset; all roads are straight | Record mismatch against graph source hash |
| Invalid road entry | Ignore that ordinal only | That ROAD uses straight fallback |
| Coverage below 100% or any join failure during build | Do not promote final geometry asset; exit nonzero | Print failure kind counts and up to 20 offenders per kind |
| `road_graph.json` nodes differ from graph Intersections | Same build failure; runtime is unaffected because it never reads the file | No graph edits and no fabricated coordinates |
| All OSM assets unavailable | Preserve current graph map, routing, simulation, KPI, and ranking flow | Optional notices only |
| Third-party network request | No OSM tile/font request is made | E2E request assertion fails release verification if one appears |

Asset errors are caught inside loader promises. React receives status objects, not rejected promises, and `LeafletController` never throws an asset error into the browser event loop.

## Amendments to the flood-resilience design

The prior `flood-resilience-routing/design.md` is amended as follows; all other decisions remain in force:

1. The statement that the graph has no names remains true. The presentation layer may display only OSM-derived names from `PresentationRoadIndex`, with visible OpenStreetMap-derived provenance. No graph type gains a name field.
2. The `RoadDrawDescriptor.latLngs` field changes from exactly two points to a readonly polyline, and gains `geometrySource` and `vertexCount`. The endpoint segment remains the fallback.
3. `buildRouteDescriptor()` uses matched geometry per route ROAD when loaded and endpoint segments otherwise. It never changes route metrics.
4. `BasemapLayer` becomes the v2 detailed layer. The v1 `osm-basemap.json` parser remains only as the documented overview fallback.
5. `MapPaneName` and pane z-indexes gain detailed basemap and label panes, with graph flood panes above basemap roads and labels above markers.
6. `LeafletController.MAX_ZOOM` is 18, and viewport padding for detail/geometry chunk requests is 25 percent. Existing graph viewport indexing and invalid-coordinate omission rules remain.
7. `RouteComparison`, `IsolationDiagnosisPanel`, `MapView`, and `announcements.ts` receive optional presentation view data. Distances, ROAD counts, status counts, reachability, KPI values, and ranking are not recomputed from OSM data.
8. `verifyProduction.ts` adds an `osm-assets` check after `graph-asset` and before typecheck/build. The production build still never includes the Source_PBF.
9. The prior `graphTypes.ts`, `routingEngine.ts`, `routeMetrics.ts`, `isolationDiagnosis.ts`, scenario controller, KPI service, and gauge ranking service remain presentation-independent.

## Performance, offline operation, and accessibility

### Performance plan

- Overview loading starts after controller creation and never gates graph readiness.
- Detail and geometry chunks are requested only for padded viewport cells and deduplicated by cache key.
- Decoding uses typed arrays and one scheduled task per chunk; the performance recorder measures decode task duration.
- Basemap features are drawn on canvas tiles. Graph paths remain imperative Leaflet layers and are diffed by ordinal.
- Geometry is decoded once per chunk and shared by descriptors; no React element is created per feature.
- The hard graph vertex cap is 120,000 per frame; label caps are 120 street and 60 place labels.
- Release performance checks measure p95 warm pan/zoom latency <=100ms, KPI update <=500ms, geometry decode task <=50ms, and graph-ready time within 10% of the prior baseline on the Reference_Device.

The existing `performanceMarks.ts`, `LeafletController` timing callback, and `tests/browser/performance.spec.ts` are extended rather than replaced. Counters include overview/detail decode time, geometry decode time, loaded/failed chunks, drawn vertices, omitted roads, and accepted labels.

### Offline and production rules

All assets are emitted under `public/` and fetched with the Vite same-origin base URL. The application makes no request to OpenStreetMap tiles, fonts, or other third-party origins. `Source_PBF` is a build input only and is not copied to `dist/`. `npm run build` does not rebuild the PBF assets; developers run the explicit build commands before committing generated output.

### Accessibility plan

The map canvas remains keyboard focusable and retains its existing controls. Route and diagnosis name lists are semantic text/list/table content with visible focus. The map summary and route announcements are polite live-region updates. Labels are at least 11px and have a halo. Status uses text, dash pattern, weight, and legend descriptions in addition to color. Reduced motion disables fade/animation transitions. Playwright plus axe verifies zero new violations at the map-ready state.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system. These properties bridge the requirements and executable tests. Property tests use bounded in-memory fixtures and at least 100 runs; real PBF and browser timing are covered by integration tests.*

### Property 1: Geometry codec round trip

For all valid integer polylines and polygon ring streams, decoding the canonical delta-zigzag-varint encoding and encoding the decoded coordinates again SHALL produce identical bytes, and encoding then decoding SHALL reproduce the original integer coordinates.

**Validates: Requirements 4.7, 4.8**

### Property 2: Deterministic basemap serialization

For any identical bounded OSM fixture, graph bounds, codec version, and simplification configuration, two Basemap_Builder runs SHALL produce byte-identical overview, detail, and manifest files and SHALL leave the source PBF hash unchanged.

**Validates: Requirements 4.1, 4.2, 4.3, 4.6**

### Property 3: Multipolygon assembly conservation

For all valid generated multipolygon member sets with assembleable outer and inner rings, the emitted polygons SHALL have closed rings, each inner ring SHALL belong to exactly one outer ring, and the assembled member vertex set SHALL be preserved before simplification.

**Validates: Requirements 1.2, 1.3, 1.4**

### Property 4: Feature-class and bounds filtering

For any generated OSM node, way, or relation, the builder SHALL emit it if and only if its supported tags and geometry intersect the expanded graph bounds, and its emitted class SHALL equal the fixed classifier result.

**Validates: Requirements 1.1, 1.5, 1.6, 1.7, 1.9**

### Property 5: Road endpoint integrity and length independence

For every generated ROAD and Road_Graph_Source edge set, every accepted Matched_Geometry SHALL start at the exact graph `fromId` coordinate and end at the exact graph `toId` coordinate; an edge whose first and last points equal the `toId` and `fromId` coordinates SHALL be stored reversed; an edge matching neither orientation SHALL be rejected; and `ROAD.length_m` SHALL be unchanged while the edge `length_m` SHALL not appear in any written file.

**Validates: Requirements 6.4, 6.5, 6.7**

### Property 6: Join uniqueness and failure detection

For every generated ROAD set and edge set, the importer SHALL write exactly one entry per ROAD when every ROAD key has exactly one edge and every edge has one ROAD, and SHALL fail without promoting output when a ROAD has no edge, an edge key or ROAD key repeats, an edge has no ROAD, or the node sets differ.

**Validates: Requirements 6.2, 6.3, 7.2, 7.3**

### Property 7: Import determinism

For every generated input, running the importer twice, including with the `edges` array shuffled, SHALL produce byte-identical chunk and manifest files and SHALL leave the Road_Graph_Source and graph record hashes unchanged.

**Validates: Requirements 6.9, 6.10, 6.11**

### Property 8: Chunk placement completeness

For every generated entry set, each entry SHALL appear in every Chunk_Grid cell that its bounding box intersects and in no other cell, each chunk SHALL list each ordinal at most once, and the ordinal set of the union of all chunks SHALL equal the ROAD ordinal set.

**Validates: Requirements 6.8, 7.2**

### Property 9: Fallback totality

For any generated ROAD set and any subset of ROADs without a valid asset entry (missing chunk, invalid entry, or absent asset), each ROAD without a valid entry SHALL be projected as exactly one endpoint straight-line fallback, while every valid entry SHALL be projected once.

**Validates: Requirements 7.4, 8.2**

### Property 10: Road geometry asset parse and validation isolation

For all valid road geometry chunks, parsing and canonical serialization SHALL preserve the chunk bytes, and for any chunk containing invalid entries, the loader SHALL reject exactly those entries while retaining every valid entry unless the top-level schema or graph hash is invalid.

**Validates: Requirements 7.5, 7.6, 7.7, 11.6, 11.7**

### Property 11: Coverage accounting

For any generated ROAD set and edge set that joins fully, manifest `totalRoads`, `entryCount`, `coveragePercent`, named, unnamed, two-point, and per-highway-class counts SHALL equal recomputation from the written entries, and `coveragePercent` SHALL equal 100.

**Validates: Requirements 7.1, 7.2, 7.5**

### Property 12: Geometry does not change analysis

For all generated graph snapshots, scenarios, routes, and presentation asset states, route distance, ROAD count, status counts, reachability, KPIs, and gauge ranking SHALL be identical with matched geometry loaded, partially loaded, absent, or invalid.

**Validates: Requirements 8.9, 10.11, 11.2, 11.3, 11.8, 14.6**

### Property 13: Route street grouping conservation

For any generated route and presentation name map, grouping consecutive equal names SHALL preserve route ROAD order, the grouped ROAD counts SHALL sum to the route ROAD count, grouped lengths SHALL sum to the route total based only on audited `ROAD.length_m`, and every ROAD without a name or without a presentation entry SHALL fall in an `unnamed road` group.

**Validates: Requirements 10.6, 10.7, 10.8, 10.11**

### Property 14: Name sanitization and bounded incident names

For all generated OSM names, rendered text SHALL contain no control characters or markup delimiters, route/diagnosis names SHALL retain their source order, and the endpoint summary SHALL expose no more than two distinct incident names.

**Validates: Requirements 10.10, 10.12, 10.13**

### Property 15: Lazy chunk selection and LRU capacity

For any viewport sequence and zoom sequence, the loader SHALL request exactly the padded intersecting cells required by the zoom rules, retain at most 24 decoded detail chunks, and evict the least recently used chunk while preserving loaded overview content.

**Validates: Requirements 2.2, 2.3, 2.9, 8.7**

### Property 16: Draw-budget priority and counters

For any generated viewport road set, the projection SHALL draw no more than 120,000 graph vertices, shall prefer route, submerged, frontier, and then longer dry roads in that order, and shall report exactly the number of omitted roads and drawn vertices.

**Validates: Requirements 9.1, 9.2, 9.3, 9.4**

### Property 17: Label visibility and collision priority

For any generated label candidates, the resolver SHALL emit no more than 120 street labels and 60 place labels, shall emit no overlapping accepted screen rectangles, shall place each connected road segment at most once, and every omitted overlapping candidate SHALL be lower or equal priority than the accepted candidate.

**Validates: Requirements 10.1, 10.2, 10.3, 10.4, 10.5**

### Property 18: Zoom and layer projection

For all generated features and Leaflet zoom levels from 8 through 18, the projection SHALL include exactly the feature classes enabled by the documented zoom thresholds, keep basemap panes below graph overlays, and keep label text at least 11 CSS pixels.

**Validates: Requirements 2.4, 2.5, 2.6, 2.7, 3.2, 3.4, 13.6**

### Property 19: Provenance and source separation

For any valid presentation asset state, every displayed OSM name or matched shape SHALL carry the `OpenStreetMap-derived` provenance text, every visible basemap state SHALL carry the exact OSM attribution, and no presentation operation SHALL mutate graph records or graph source hashes.

**Validates: Requirements 3.5, 4.2, 6.16, 11.1, 11.4, 11.5**

### Property 20: Non-color status invariants

For all generated road statuses and geometry sources, the rendered descriptor SHALL retain a text label and a non-color cue such as weight, dash, cap, or pattern, and matched geometry SHALL use the same status semantics as straight fallback geometry.

**Validates: Requirements 3.3, 8.1, 8.4, 8.5, 13.3**

## Testing strategy

### Unit and property tests

Add bounded fast-check suites under `tests/unit`, `tests/property`, and `tests/integration` for:

- `polylineCodec.ts`, canonical varints, malformed bytes, and codec round trips;
- tag/class filtering, bounds clipping, simplification, multipolygon assembly, and name selection;
- `road_graph.json` validation, the exact join, orientation handling, duplicate and missing key failures, chunk placement, and coverage accounting;
- asset manifest and per-entry validation, graph-hash mismatch, invalid-entry isolation, and canonical parse/print;
- detail-cell selection, LRU cache, draw-budget priority, route grouping, name sanitization, label collision, and accessible summaries.

Every property test runs at least 100 cases and includes a comment of the form `Feature: detailed-osm-map-and-road-geometry, Property N: ...`. Example and edge-case tests cover a reversed edge, an edge matching neither orientation, an empty and a markup-containing name, a two-point edge, zoom 12/13/14/15/16/18, 24/25 chunks, and 120,000 vertices.

### Real-asset integration tests

Run `npm run build:basemap` against the repository PBF and `npm run build:road-geometry` against `road_graph.json` and the verified records in a controlled release fixture. Verify output hashes, feature coverage, multipolygon omission count, 46,401 of 46,401 ROADs with an entry (100 percent coverage), exact endpoint checks, and size budgets. Run each builder twice and compare bytes. Hash `north-carolina-261201.osm.pbf`, `road_graph.json`, `graph-compact.records.json`, and `graph-compact.rl` before and after.

`verifyOsmAssets.ts` is added to `verifyProduction.ts` as a required check with requirement ids `1.1-5.8`, `6.1-7.7`, and `11.1-12.6` as applicable. The verifier checks the generated/committed assets, not the source PBF in `dist`.

### Playwright and regression tests

Extend `tests/browser` to:

1. Load the production preview and assert graph-ready before optional map assets finish.
2. Assert overview loading, a detail request/draw at zoom 15, matched graph geometry, a street label at zoom 16, attribution, and provenance text.
3. Block road geometry requests and assert ready state, straight-line fallback, no street labels, unchanged route distance, and no page error.
4. Block all third-party origins and assert same-origin assets still load.
5. Block or corrupt overview/detail chunks and assert notices, retry behavior, prior content, and no uncaught errors.
6. Keyboard-tab through route street groups and diagnosis names, inspect the accessible map summary/live announcements, and run axe with no new violations.

Extend `tests/browser/performance.spec.ts` for p95 warm interaction <=100ms, KPI update <=500ms, decode task <=50ms, and graph-ready regression within 10%. Existing graph smoke, recovery, scenario, route, and accessibility tests remain mandatory.

### Release and size checks

Add package scripts:

```json
{
  "build:road-geometry": "tsx scripts/buildRoadGeometry.ts",
  "verify:osm-assets": "tsx scripts/verifyOsmAssets.ts"
}
```

`npm run verify:production` runs `verify:osm-assets` after graph verification and before typecheck/build. `npm run build` does not invoke either PBF builder. Any failure includes the named check, file, measured value, limit or expected value, and bounded diagnostic output. Production inspection asserts `north-carolina-261201.osm.pbf` is absent from `dist`.

## Risks, assumptions, and open decisions

### Risks and mitigations

- **`road_graph.json` drift:** If the graph is re-exported with different ids or ordering, the join fails closed at build time (node or key mismatch) and the previous promoted asset stays in place. The manifest binds to the graph source hash, so a stale asset is ignored at runtime.
- **Shape longer than audited distance:** The drawn shape is longer than `ROAD.length_m` for most multi-point roads. The interface states that distances are audited endpoint distances; no distance is recomputed from shapes.
- **PBF memory pressure:** Store bounded nodes once and way refs rather than duplicated coordinates; replay only missing relation members. Add a build-memory diagnostic.
- **Multipolygon complexity:** Relations with disconnected or ambiguous rings are omitted and counted. Do not emit visually misleading broken polygons.
- **Asset size growth:** Shared geometry streams, string tables, simplification bands, per-class counts, and CI budgets limit growth. A budget failure blocks promotion.
- **Canvas label quality:** Collision boxes use measured text width where available and conservative width estimates in tests. The accessible text summary remains authoritative.
- **Large source file:** `road_graph.json` is 21.7 MB. It is a build input in the repository root and is never copied to `public/` or `dist/`; the verifier asserts it is absent from `dist/`.
- **Browser main-thread work:** Chunk decode and tile drawing are scheduled and measured. If the 50ms task limit fails, reduce per-band geometry or move decode to a worker without changing the schema.

### Assumptions

- `osm-pbf-parser-node` continues to expose node, way, and relation records with ordered refs/member roles and supports the requested tag projection.
- The local PBF and verified graph describe overlapping WGS84 territory. The basemap builder logs both bounds. Road shapes do not depend on the PBF.
- `road_graph.json` stays in the repository root with its current structure (`nodes`, `edges`, `pois`, `hwms`). Its `pois` and `hwms` arrays are out of scope for this feature.
- JSON asset envelopes with base64url geometry are acceptable for the existing Vite static deployment and can meet the stated uncompressed budgets after simplification and shared streams.
- `ROAD.ordinal` is stable across verified graph exports as required by the existing graph asset contract.
- The reference device and production preview procedure from the requirements are available for performance gates.

### Open decisions to resolve during implementation

1. **Exact PBF replay behavior:** Confirm whether the installed parser can seek/replay reliably. If not, retain all bounded way refs in pass 1 and make pass 2 a no-op for the repository extract.
2. **Binary versus JSON envelope:** The design selects canonical JSON plus base64url streams for implementation simplicity. Measure the real asset size; if a budget fails, preserve the same logical schema in a binary payload with an unchanged codec and manifest contract.
3. **Detail feature duplication:** The design duplicates a feature into every intersected 0.05-degree chunk for viewport correctness. Measure duplicate overhead and, if needed, replace it with a manifest-level cross-chunk index without changing runtime semantics.
4. **Name normalization:** Confirm whether names differing only by whitespace/case should group together. Default grouping uses exact sanitized OSM strings, preserving source distinctions.
5. **Reverse-pair storage:** Both directions are stored separately because 78 opposite pairs differ. If the size budget is ever tight, store exact reverses by reference without changing runtime semantics.
6. **Attribution/About host:** Identify the existing About/data-provenance host component during implementation and add the exact attribution there as well as to Leaflet's control.
