# Implementation Plan: Detailed OSM Map and Road Geometry

## Overview

Implement the offline OpenStreetMap presentation layer and OSM road shapes and street names described by `requirements.md` and `design.md`. The work adds two Node-only build scripts. One turns `north-carolina-261201.osm.pbf` into a versioned overview/detail basemap asset family. The other joins every audited ROAD to its edge in `road_graph.json` on `(fromId, toId)` and writes a ROAD-ordinal-keyed road geometry asset family (shape, name, highway class). It then adds runtime loaders, a bounded cache, a geometry-aware Leaflet projection, labels, street-name UI, verification scripts, and browser regression tests.

Implementation language is TypeScript (Node.js scripts run through `tsx`, runtime code in React/Leaflet). The audited graph types in `src/data/graphTypes.ts`, the routing/KPI/ranking modules under `src/analysis`, and `graph-compact.rl` are never changed. Presentation code lives in `src/basemap`, `src/geometry`, and `src/map` and is never imported by `src/analysis` or `src/data`.

Tasks are ordered so shared codec and types come first, then the two build pipelines (which are independent of each other), then runtime loaders and verification, then map integration, then street-name UI, then browser/release checks. Each property test from the design is a required task placed next to the code it checks. Build scripts expose pure functions that accept in-memory fixtures, so property tests never read the real PBF or the real `road_graph.json`.

## Tasks

- [x] 1. Establish shared codec, presentation types, and script wiring
  - [x] 1.1 Create `src/geometry/polylineCodec.ts` implementing the `delta-zigzag-varint-v1` codec.
    - Convert `[lat, lon]` to integers at scale `100000`, delta-encode from origin `(0,0)`, zigzag each delta, write canonical little-endian base-128 varints, and expose base64url (no padding) helpers.
    - Export `encodePolyline`, `decodePolyline`, `encodeRings`, `decodeRings`, and a strict byte-level decoder that rejects truncated varints, non-canonical varints, odd coordinate counts, impossible ring offsets, and out-of-bounds coordinates.
    - The module must have no Node-only or browser-only imports so build scripts and runtime loaders share it.
    - _Requirements: 4.7, 4.8_
  - [x] 1.2 Create `src/geometry/presentationTypes.ts`, `src/basemap/basemapTypes.ts`, and `src/geometry/chunkGrid.ts`.
    - Define `OSMAssetManifest`, `BasemapChunkAsset`, `RoadGeometryChunkAsset`, `PresentationRoad`, `PresentationRoadIndex`, `RoadDrawPresentation`, `RouteStreetGroup`, `BasemapFeatureClass`, load-result/status types, and the `OSM_ATTRIBUTION` and (superseded by task 1.5) `APPROXIMATE_PROVENANCE` text constants.
    - In `chunkGrid.ts` implement the 0.05-degree `Chunk_Grid` over `GRAPH_CONTRACT.coordinateBounds` expanded by 0.02 degrees: `chunkKeyFor(row, col)`, `chunksForBounds(bounds, paddingFraction)`, and `chunksIntersectingBox(box)` with deterministic ordering.
    - Do not add any OSM field to `src/data/graphTypes.ts`, `RoadRecord`, `GraphSnapshot`, or `GraphIndexes`.
    - _Requirements: 1.9, 2.3, 4.2, 11.1, 11.2_
  - [x] 1.3 Update `package.json` scripts.
    - Add `build:road-geometry` (`tsx scripts/buildRoadGeometry.ts`) and `verify:osm-assets` (`tsx scripts/verifyOsmAssets.ts`); keep `build:basemap` and do not add either builder to `build`.
    - _Requirements: 4.1, 6.1, 5.4_
  - [x] 1.4 Write the property test for the geometry codec in `tests/property/polylineCodec.property.test.ts`.
    - **Property 1: Geometry codec round trip**
    - Generate integer polylines and ring streams; assert decode(encode(x)) equals x, re-encoding decoded values yields identical bytes, and malformed byte streams are rejected.
    - Use at least 100 runs and the comment `Feature: detailed-osm-map-and-road-geometry, Property 1`.
    - **Validates: Requirements 4.7, 4.8**
  - [x] 1.5 Align `src/geometry/presentationTypes.ts` with the `road_graph.json` import.
    - Replace `APPROXIMATE_PROVENANCE` with `OSM_PROVENANCE = "OpenStreetMap-derived"` and update every import and doc comment; remove "approximate" wording.
    - In `RoadGeometryChunkEntry` drop `wayIds` and `confidence` and add `highwayIndex` (-1 means unknown); in `RoadGeometryChunkAsset` replace `osmSourceSha256` with `roadGraphSha256`.
    - Replace `RoadGeometryManifestTotals` and `RoadGeometryManifest` with the design's fields: `totalRoads`, `entryCount`, `coveragePercent`, `namedRoads`, `unnamedRoads`, `twoPointRoads`, `byHighwayClass`, `shapeLengthDiffersCount`, `maxShapeToLengthRatio`, the Road_Graph_Source file name, bytes and SHA-256, and graph source and records hashes; remove `confidenceFormula`, `snapToleranceM`, and `lengthToleranceFraction`.
    - Remove `confidenceFormula` from `OSMAssetManifest`, narrow `OSMAssetFileKind` and the manifest `files[].kind` to `"overview" | "detail"`, and drop the road-geometry kind.
    - In `PresentationRoad` replace `wayIds`, `confidence`, and `approximate` with `highwayClass: string | null`; in `RoadDrawPresentation` replace `confidence` with `highwayClass`; in `RouteStreetGroup` remove `approximate` and type `provenance` as `typeof OSM_PROVENANCE`.
    - Keep `npm run typecheck` passing; no other module imports the removed names yet.
    - _Requirements: 6.6, 6.7, 7.1, 11.4_

- [ ] 2. Build the detailed basemap assets from the PBF
  - [x] 2.1 Create `scripts/osm/pbfReader.ts` wrapping `osm-pbf-parser-node` as a normalized stream of nodes, ways, and relations.
    - Support a tag projection, ordered way node refs, relation members with roles, and a replay seam (`readPass(filter)`) so a second pass can request only missing way ids.
    - Fail with the missing path and a non-zero exit before any output is opened when the PBF is missing or unreadable; compute the PBF byte size and SHA-256 read-only.
    - _Requirements: 4.5, 4.6_
  - [x] 2.2 Create `scripts/osm/featureCollector.ts` implementing bounded retention and the fixed feature classifier.
    - Retain only nodes inside the expanded bounds (`GRAPH_CONTRACT.coordinateBounds` plus 0.02 degrees), way refs and tags, and relevant relation members; store node coordinates once.
    - Classify highway types (with `_link` variants inheriting the base class), railways, waterways, water polygons, area landuse/natural/leisure classes, buildings, and `place` nodes; select the road `OSM_Name` from `name`, then `ref`, then an absent marker.
    - Clip lines to in-bounds runs, keep polygons only when the ring intersects the bounds, and count missing relation members and replay passes.
    - Export a pure `collectFeatures(stream, options)` function that accepts in-memory fixtures.
    - _Requirements: 1.1, 1.2, 1.5, 1.6, 1.7, 1.8, 1.9_
  - [x] 2.3 Write the property test for feature classification and bounds filtering in `tests/property/featureClassification.property.test.ts`.
    - **Property 4: Feature-class and bounds filtering**
    - Generate OSM nodes, ways, and relations with random tags and coordinates; assert a feature is emitted if and only if its supported tags and geometry intersect the expanded bounds and its class equals the fixed classifier result.
    - **Validates: Requirements 1.1, 1.5, 1.6, 1.7, 1.9**
  - [x] 2.4 Create `scripts/osm/multipolygonAssembly.ts`.
    - Join member ways into closed rings by shared endpoint node ids, trying both orientations and choosing the lowest way id and member position on ties; require at least four coordinates including the closing coordinate.
    - Assign each inner ring to exactly one outer ring by point-in-polygon on its first point; omit the relation, record its id, and increment the omission counter when a member is missing, a ring cannot close, or an inner ring belongs to zero or several outers.
    - _Requirements: 1.2, 1.3, 1.4_
  - [x] 2.5 Write the property test for multipolygon assembly in `tests/property/multipolygonAssembly.property.test.ts`.
    - **Property 3: Multipolygon assembly conservation**
    - Generate assembleable outer/inner member sets with shuffled member order and orientation; assert closed rings, exactly one outer per inner ring, and preservation of the member vertex set.
    - **Validates: Requirements 1.2, 1.3, 1.4**
  - [x] 2.6 Create `scripts/osm/basemapEncoder.ts` and `scripts/osm/atomicWrite.ts`.
    - Implement integer Douglas-Peucker simplification with the per-band tolerances (overview 8 and 4, detail 3, 2, and 1) that never removes line endpoints and keeps rings closed with at least four points.
    - Split features into the always-loaded overview (zooms 8-12) and per-cell detail chunks (zooms 13-18), copying a feature into every intersected cell with one margin cell, with `minZoom` per feature, sorted strings table, sorted features by numeric id, fixed key order, and codec geometry streams.
    - `atomicWrite.ts` writes `<file>.tmp-<pid>-<sequence>`, flushes, then renames; the manifest is written last.
    - Export `buildBasemapFiles(collected, options)` returning a map of file name to bytes, with no file system access.
    - _Requirements: 4.2, 4.3, 4.4, 4.7_
  - [x] 2.7 Rewrite `scripts/buildOsmBasemap.ts` as the v2 CLI behind `npm run build:basemap`.
    - Wire reader, collector, multipolygon assembly, and encoder; write `public/osm-presentation.manifest.json`, `public/osm-overview.json`, and `public/osm-detail/<chunkKey>.json`.
    - Record in the manifest the PBF name, bytes, SHA-256, schema version 2, graph source hash and records hash, chunk grid, encoding and tolerances, per-file hashes and sizes, per-class counts, unique feature counts, omitted multipolygon count, and `OSM_ATTRIBUTION`; the manifest lists basemap files only (road geometry has its own manifest).
    - Log pass count, retained node/way/relation counts, missing members, graph and OSM observed bounds; leave the PBF, graph records, and `graph-compact.rl` unmodified.
    - Keep the existing `public/osm-basemap.json` file in place as the v1 fallback.
    - _Requirements: 4.1, 4.2, 4.4, 4.5, 4.6, 1.4_
  - [ ] 2.8 Write the property test for deterministic basemap serialization in `tests/property/basemapDeterminism.property.test.ts`.
    - **Property 2: Deterministic basemap serialization**
    - Generate bounded OSM fixtures (shuffled element order); run `collectFeatures` and `buildBasemapFiles` twice and assert byte-identical overview, detail, and manifest content.
    - **Validates: Requirements 4.1, 4.2, 4.3, 4.6**
  - [ ] 2.9 Run `npm run build:basemap` against the repository PBF and keep the generated assets under `public/`.
    - Confirm the overview is at most 3,000,000 bytes, each detail chunk is at most 1,500,000 bytes, details total at most 60,000,000 bytes, and a second run is byte-identical.
    - If a budget fails, reduce per-band geometry or adjust the encoder per the design's open decisions and record the measured value in the manifest notes; do not raise a budget without updating requirements first.
    - _Requirements: 4.1, 4.3, 5.1, 5.2_

- [ ] 3. Import ROAD shapes and names from `road_graph.json`
  - [x] 3.1 Create `scripts/osm/roadGraphSource.ts` to read and validate the Road_Graph_Source.
    - Export pure `parseRoadGraph(json)` and a file reader that returns only `nodes` (`id`, `lat`, `lon`) and `edges` (`source`, `target`, `name`, `highway`, `coords`), plus the file byte size and SHA-256; ignore `pois`, `hwms`, and every other edge field, and release the ignored arrays before returning.
    - Validate that `nodes` and `edges` are arrays, node ids are safe integers with finite WGS84 coordinates, the node id set and coordinates equal the graph Intersections, and every edge has existing `source` and `target` and at least two finite WGS84 `coords` pairs; return counted, bounded diagnostics (up to 20 offenders per kind) instead of throwing on the first problem.
    - Fail with the missing path before any output is opened when the file is missing or unreadable.
    - _Requirements: 6.1, 6.3, 6.10_
  - [x] 3.2 Create `scripts/osm/roadJoin.ts` with the exact join, orientation, and name/class extraction.
    - For each ROAD by ascending ordinal look up the edge by `fromId>toId`; compare first and last `coords` with the endpoint Intersection coordinates at scale 100000 (integer equality), keep the points when they match, reverse them when they match the opposite orientation, and reject otherwise.
    - Record the trimmed `name` (absent marker when missing or empty) and `highway` string; fail on duplicate edge keys, duplicate ROAD keys, ROADs without an edge, and edges without a ROAD; never read `length_m` of an edge into the output and never change `ROAD.length_m`.
    - Compute the informational shape-length diagnostics (count differing from `ROAD.length_m` by more than 1 m, and the largest ratio) with a haversine helper in `scripts/osm/geo.ts`; they never fail the build.
    - Export pure `joinRoads(roads, intersections, graph)` returning entries plus per-kind failure lists.
    - _Requirements: 6.2, 6.4, 6.5, 6.6, 6.7, 6.12, 7.3_
  - [x] 3.3 Write the property test for endpoint integrity and length independence in `tests/property/roadEndpointIntegrity.property.test.ts`.
    - **Property 5: Road endpoint integrity and length independence**
    - Generate small synthetic graphs and edge sets (forward, reversed, and neither orientation); assert accepted entries start and end at the exact endpoint coordinates, reversed edges are stored reversed, edges matching neither orientation are rejected, `ROAD.length_m` is unchanged, and edge `length_m` never appears in the output.
    - Use at least 100 runs and the comment `Feature: detailed-osm-map-and-road-geometry, Property 5`.
    - **Validates: Requirements 6.4, 6.5, 6.7**
  - [x] 3.4 Write the property test for join uniqueness and failure detection in `tests/property/roadJoinUniqueness.property.test.ts`.
    - **Property 6: Join uniqueness and failure detection**
    - Generate ROAD and edge sets that join fully and sets with a missing edge, a repeated edge key, a repeated ROAD key, an unused edge, or a node mismatch; assert exactly one entry per ROAD for the full joins and a failure listing the correct kind otherwise.
    - **Validates: Requirements 6.2, 6.3, 7.2, 7.3**
  - [x] 3.5 Write the property test for import determinism in `tests/property/roadImportDeterminism.property.test.ts`.
    - **Property 7: Import determinism**
    - Generate graph and edge fixtures; shuffle the `edges` array; run the join and encoder twice and assert byte-identical chunk and manifest content and unchanged input hashes.
    - **Validates: Requirements 6.9, 6.10, 6.11**
  - [x] 3.6 Create `scripts/osm/roadGeometryEncoder.ts` for chunk placement and canonical road chunk files.
    - Place each entry in every 0.05-degree Chunk_Grid cell its bounding box intersects (using `chunksIntersectingBox`), sort entries by ordinal and strings lexicographically, and encode points with the shared `delta-zigzag-varint-v1` codec at scale 100000 without simplification.
    - Fail with the cell key when a chunk would exceed 1,000,000 bytes.
    - Export pure `buildRoadGeometryFiles(entries, options)` returning file name to bytes, with no file system access, and reuse `scripts/osm/atomicWrite.ts` for output.
    - _Requirements: 6.5, 6.8, 6.9, 5.3_
  - [ ] 3.7 Write the property test for chunk placement completeness in `tests/property/roadChunkPlacement.property.test.ts`.
    - **Property 8: Chunk placement completeness**
    - Generate entry sets with random bounding boxes; assert each entry appears in exactly the cells its bounding box intersects, each chunk lists an ordinal at most once, and the union of chunk ordinals equals the ROAD ordinal set.
    - **Validates: Requirements 6.8, 7.2**
  - [ ] 3.8 Create `scripts/osm/roadCoverageReport.ts` with coverage accounting and the gate.
    - Compute `totalRoads`, `entryCount`, `coveragePercent`, named, unnamed, two-point, and per-highway-class counts, and the informational shape-length diagnostics.
    - Produce the failure report: counts of unjoined ROADs, duplicate ROAD keys, duplicate edge keys, unused edges, orientation failures, and node mismatches, each with up to 20 offending ordinals or keys, and a pass/fail result requiring exactly 100 percent coverage.
    - _Requirements: 7.1, 7.2, 7.3_
  - [ ] 3.9 Write the property test for coverage accounting in `tests/property/coverageAccounting.property.test.ts`.
    - **Property 11: Coverage accounting**
    - Generate fully joined ROAD and edge sets; assert every manifest count, per-class count, and `coveragePercent` equal recomputation from the written entries and that `coveragePercent` is 100.
    - **Validates: Requirements 7.1, 7.2, 7.5**
  - [ ] 3.10 Create `scripts/buildRoadGeometry.ts` as the CLI behind `npm run build:road-geometry`.
    - Load `public/graph-compact.records.json` and `public/graph-compact.manifest.json`, validate audited counts and `sourceSha256`, read `road_graph.json` from the repository root, run validation, join, encoder, and coverage report, and write `public/osm-road-geometry/<chunkKey>.json` files and `public/osm-road-geometry.manifest.json` atomically with the manifest last.
    - Exit non-zero without promoting the manifest on any join failure or coverage below 100 percent, printing the failure report; do not read the PBF; leave `road_graph.json`, the graph records, and `graph-compact.rl` unmodified; log the informational shape-length diagnostics.
    - _Requirements: 6.1, 6.9, 6.10, 6.11, 7.1, 7.2, 7.3, 5.3_
  - [ ] 3.11 Run `npm run build:road-geometry` against the repository data and meet the gates.
    - Confirm 46,401 of 46,401 ROADs have an entry (100 percent coverage), 0 duplicate keys, 0 unused edges, 0 orientation failures, determinism across two runs, and the 15,000,000 byte total and 1,000,000 byte per-chunk budgets.
    - Record the measured named/unnamed counts (expected 43,351 and 3,050 edges named and unnamed), two-point count (expected 9,526), and the informational shape-length diagnostics. If any gate fails, fix the import or report the source discrepancy; do not weaken validation.
    - _Requirements: 6.9, 7.2, 5.3_

- [ ] 4. Checkpoint - Build pipelines produce valid assets
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 5. Implement runtime loaders, cache, validation, and the asset verifier
  - [ ] 5.1 Create `src/basemap/basemapSource.ts` implementing `OSMAssetSource`.
    - Fetch same-origin `osm-presentation.manifest.json`, the overview, and detail chunks with abort support and the Vite base URL; validate manifest version, source metadata, bounds, codec, file hashes, and the feature envelope before decoding.
    - Skip individual invalid features while keeping valid ones; reject the whole file on top-level schema or version failure and record the reason; fall back to the v1 `osm-basemap.json` parser when the overview fails.
    - Convert all failures into status objects, never rejected promises.
    - _Requirements: 11.1, 11.6, 11.7, 12.1, 3.6_
  - [ ] 5.2 Create `src/basemap/basemapCache.ts` and `src/basemap/chunkSelection.ts`.
    - Implement `BasemapCache` as a 24-entry LRU that moves accessed chunks to newest, evicts the least recently used chunk without ever evicting the overview, and stores one retryable failure per chunk key (one retry on the next intersecting viewport, then unavailable for the session).
    - Implement `selectDetailChunks(bounds, zoom)` returning padded (25 percent) intersecting cells only at zoom 13 and above, deduplicated and sorted.
    - _Requirements: 2.3, 2.9, 2.10, 8.7_
  - [ ] 5.3 Write the property test for lazy chunk selection and LRU capacity in `tests/property/chunkCache.property.test.ts`.
    - **Property 15: Lazy chunk selection and LRU capacity**
    - Generate viewport and zoom sequences; assert requested cells equal the padded intersecting cells required by zoom rules, the cache never holds more than 24 detail chunks, the least recently used chunk is evicted first, and the overview remains.
    - **Validates: Requirements 2.2, 2.3, 2.9, 8.7**
  - [ ] 5.4 Create `src/geometry/roadGeometrySource.ts` implementing `RoadGeometrySource`.
    - Load the road manifest and chunks; read `public/osm-road-geometry.manifest.json`, check `graphSourceSha256` against `public/graph-compact.manifest.json`, and reject the entire asset on mismatch or top-level/version failure.
    - Validate per entry: ordinal type, ordinal exists in the graph, name and highway index ranges, geometry offsets, at least two finite points, and first/last points equal to the graph endpoint coordinates at scale 100000; ignore only invalid entries.
    - Export canonical `serializeRoadGeometryChunk` and `parseRoadGeometryChunk` so parse then print preserves chunk bytes.
    - _Requirements: 7.5, 7.6, 7.7, 11.6, 11.7_
  - [ ] 5.5 Create `src/geometry/roadGeometryIndex.ts` implementing `PresentationRoadIndex`.
    - Provide `entry(ordinal)`, `chunksForBounds(bounds)`, `loadedChunkCount`, `failedChunkCount`, and a `status` of `ready`, `unavailable`, or `hash-mismatch`; keep a single validated entry per ordinal even when a ROAD appears in several chunks.
    - The index depends only on `src/geometry` and `src/data` types and is never imported by `src/analysis`.
    - _Requirements: 7.7, 8.7, 11.1, 11.3_
  - [ ] 5.6 Write the property test for parse and validation isolation in `tests/property/roadGeometryValidation.property.test.ts`.
    - **Property 10: Road geometry asset parse and validation isolation**
    - Generate valid chunks and chunks with a random invalid-entry subset; assert canonical parse/print preserves bytes, exactly the invalid entries are rejected, and valid entries are retained unless the top-level schema or graph hash is invalid.
    - **Validates: Requirements 7.5, 7.6, 7.7, 11.6, 11.7**
  - [ ] 5.7 Create `scripts/verifyOsmAssets.ts` behind `npm run verify:osm-assets`.
    - Check every manifest file for existence, byte size, schema version, and SHA-256; enforce the budgets (overview 3 MB, detail total 60 MB, each detail chunk 1.5 MB, road geometry total 15 MB, each road chunk 1 MB); check feature-class coverage for classes present in the PBF area.
    - Recompute coverage and the manifest counts from the road chunks and graph records, fail when they differ from the manifest or coverage is below 100 percent; check each ROAD's first and last points equal its endpoint coordinates exactly and each ordinal exists; check the manifest graph hash against the graph manifest and the recorded `road_graph.json` hash and size against the file when it is present.
    - Every failure prints file name, check name, measured value, and limit; support a `--dist` option that fails when `north-carolina-261201.osm.pbf` or `road_graph.json` exists in `dist/`.
    - _Requirements: 5.4, 5.5, 5.6, 5.7, 5.8, 7.5, 7.6_
  - [ ]* 5.8 Add unit tests in `tests/unit/basemapSource.test.ts` and `tests/unit/roadGeometrySource.test.ts`.
    - Cover top-level schema failure, version mismatch, graph-hash mismatch, invalid-entry skipping, fetch failure status objects, and v1 fallback.
    - _Requirements: 11.6, 11.7, 12.1, 12.2_

- [ ] 6. Integrate the detailed basemap and geometry-aware roads into the map
  - [ ] 6.1 Create `src/basemap/zoomPolicy.ts` and `src/basemap/basemapTheme.ts`.
    - Encode the zoom thresholds (overview classes at 8-12, detail loading at 13+, minor roads at 14+, buildings at 15+, paths and footways at 16+, village/suburb/neighbourhood at 13+, street labels at 14+/16+) as a pure `classesVisibleAt(zoom)` function.
    - Define dark-palette tokens (background `#0b1118`), basemap road widths, flood overlay width rule (at least 1.5 times the same-class basemap width), label font size (at least 11 px), pane names with z-indexes (200 land, 210 water, 220 buildings, 230 rail, 240 waterways, 250 basemap roads, 500 labels), and a contrast helper limiting basemap colors to 3:1 against the background.
    - _Requirements: 2.2, 2.4, 2.5, 2.6, 2.7, 3.1, 3.2, 3.3, 3.4, 13.6_
  - [ ] 6.2 Evolve `src/basemap/BasemapLayer.ts` and add `src/basemap/basemapLabels.ts`.
    - Draw all v2 feature classes on canvas tiles with per-class indexes from a `BasemapDataSource` (overview plus cached detail chunks), selecting features through `classesVisibleAt`, deduplicating by stable feature id across chunks, and keeping the v1 data path as a fallback.
    - `basemapLabels.ts` produces place and OSM feature label candidates from decoded feature name tables.
    - Apply the pane order and muted palette; honor reduced motion by disabling fade.
    - _Requirements: 1.1, 2.2, 2.4, 2.5, 2.6, 2.7, 3.1, 3.4, 3.6, 13.5_
  - [ ] 6.3 Write the property test for zoom and layer projection in `tests/property/zoomLayerProjection.property.test.ts`.
    - **Property 18: Zoom and layer projection**
    - For generated features and zoom levels 8 through 18, assert exactly the classes enabled by the documented thresholds are visible, basemap pane z-indexes stay below graph overlay panes, and label font size is at least 11 CSS pixels.
    - **Validates: Requirements 2.4, 2.5, 2.6, 2.7, 3.2, 3.4, 13.6**
  - [ ] 6.4 Create `src/map/drawBudget.ts` and extend `src/map/viewportIndex.ts`.
    - Implement `selectRoadsWithinVertexBudget()` with priority route (4), submerged (3), frontier (2), then dry (1) ordered by descending `length_m` and ascending ordinal, a hard 120,000 vertex cap, and counters `drawnVertexCount`, `omittedRoadCount`, and `omittedRoadOrdinals`.
    - Add vertex-count estimates to `viewportIndex.ts`; below zoom 12 reduce dry roads to two points and keep all submerged and frontier roads in the viewport.
    - _Requirements: 9.1, 9.2, 9.3, 9.4_
  - [ ] 6.5 Update `src/map/mapLayers.ts` for geometry-aware descriptors.
    - Change `RoadDrawDescriptor.latLngs` to a readonly polyline and add `geometrySource` (`matched` or `straight-fallback`) and `vertexCount`; `buildRoadDescriptors()` uses a validated `PresentationRoadIndex` entry and otherwise the endpoint segment from `ViewportIndex.roadSegment()`.
    - `buildRouteDescriptor()` walks `RouteResult.roadOrdinals` in order and appends matched points per ROAD (reversing defensively when orientation disagrees) and endpoint pairs otherwise; invalid graph coordinates still split the route as before.
    - Draw opposite ROADs on the same geometry with the most severe status last (submerged, frontier, dry) and a stable ordinal sort.
    - Keep status styles, dash patterns, and legend text for matched and straight roads; add the `short-dash`/butt fallback variant and the legend text `Straight-line fallback; OpenStreetMap geometry unavailable for this ROAD`, plus a help text that describes shapes as OpenStreetMap-derived and states that route and KPI distances are the audited endpoint distances and can be shorter than the drawn shape.
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.9, 11.9_
  - [ ] 6.6 Write the property test for draw-budget priority and counters in `tests/property/drawBudget.property.test.ts`.
    - **Property 16: Draw-budget priority and counters**
    - Generate viewport road sets over the budget; assert no more than 120,000 drawn vertices, every drawn ROAD has priority at least that of every omitted ROAD, and the reported omitted and drawn counts are exact.
    - **Validates: Requirements 9.1, 9.2, 9.3, 9.4**
  - [ ] 6.7 Write the property test for fallback totality in `tests/property/fallbackTotality.property.test.ts`.
    - **Property 9: Fallback totality**
    - Generate ROAD sets with a random subset lacking a valid entry (missing chunk, invalid entry, absent asset); assert each ROAD without an entry is projected as exactly one endpoint segment and each valid entry is projected exactly once.
    - **Validates: Requirements 7.4, 8.2**
  - [ ] 6.8 Write the property test for non-color status invariants in `tests/property/statusCues.property.test.ts`.
    - **Property 20: Non-color status invariants**
    - For every road status and geometry source, assert the descriptor keeps a text label and a non-color cue (weight, dash, cap, or pattern) and that matched geometry uses the same status semantics as straight fallback.
    - **Validates: Requirements 3.3, 8.1, 8.4, 8.5, 13.3**
  - [ ] 6.9 Create `src/geometry/labelCollision.ts`.
    - Build screen-space candidates (street, basemap road, place) with stable id, source type, status, class, text, angle normalized to at most 90 degrees from horizontal, bounding box, and priority tuple (larger place type, submerged, frontier, higher road class, ascending name).
    - Accept candidates greedily without rectangle overlap, at most 120 street and 60 place labels per frame, and at most one street label per connected road segment.
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5_
  - [ ] 6.10 Write the property test for label collision in `tests/property/labelCollision.property.test.ts`.
    - **Property 17: Label visibility and collision priority**
    - Generate label candidates; assert caps of 120 and 60, no overlapping accepted rectangles, one label per connected segment, and every omitted overlapping candidate has lower or equal priority than the accepted one.
    - **Validates: Requirements 10.1, 10.2, 10.3, 10.4, 10.5**
  - [ ] 6.11 Update `src/map/leafletController.ts` for asynchronous presentation assets.
    - Change `MAX_ZOOM` from 19 to 18; add optional `presentationRoads`, `basemapSource`, and `onPresentationStatus` options and the additive `MapRenderCounts` fields (`drawnVertices`, `omittedRoads`, `streetLabels`, `placeLabels`, `loadedDetailChunks`, `failedDetailChunks`).
    - Start the overview load after controller creation without gating graph readiness; load padded detail and road geometry chunks on viewport change; create the detailed and label panes; run the draw budget and label collision pass; show `OSM_ATTRIBUTION` in the attribution control whenever an OSM layer is visible; disable animation transitions under reduced motion.
    - Catch every asset error inside loader promises so no uncaught browser error occurs, and record decode and draw durations through `src/performance/performanceMarks.ts`.
    - _Requirements: 2.1, 2.3, 2.8, 2.10, 3.5, 8.7, 8.8, 9.1, 9.7, 12.6, 13.5_
  - [ ] 6.12 Update `src/map/MapView.tsx` for optional asset status and notices.
    - Publish `data-basemap-status`, `data-road-geometry-status`, failed and loaded chunk counts, fallback road count, drawn vertices, and omitted road/label counts as attributes; show non-blocking notices (`Detailed basemap unavailable`, `Road geometry and street names unavailable`, failed chunk count) and the omitted-road count in the map status text.
    - Add the provenance indicator `OpenStreetMap-derived` and the straight-line fallback legend entry; keep graph readiness independent of all OSM state.
    - _Requirements: 2.10, 9.3, 11.4, 11.8, 12.1, 12.2, 12.3_

- [ ] 7. Add street-name presentation to route, diagnosis, summary, and announcements
  - [ ] 7.1 Create `src/geometry/routeStreetGrouping.ts` and `src/geometry/sanitizeName.ts`.
    - `sanitizeName` removes control characters and markup delimiters (`<`, `>`, `&`, quotes) and returns plain text.
    - `groupRouteStreets(route, roadLookup, presentationIndex)` walks `RouteResult.roadOrdinals` in order, groups consecutive equal sanitized names (consecutive unnamed entries group as `unnamed road`), sums audited `ROAD.length_m` only, and puts every ROAD without a name or without a valid presentation entry into an `unnamed road` group.
    - Add `incidentRoadNames(intersectionId, ...)` returning at most two distinct sanitized names in deterministic order.
    - _Requirements: 10.6, 10.7, 10.8, 10.11, 10.12, 10.13_
  - [ ] 7.2 Write the property test for route street grouping in `tests/property/routeStreetGrouping.property.test.ts`.
    - **Property 13: Route street grouping conservation**
    - Generate routes and name maps; assert grouped ROAD counts sum to the route ROAD count, grouped lengths sum to the audited total, order is preserved, and ROADs without a name or presentation entry fall in an `unnamed road` group.
    - **Validates: Requirements 10.6, 10.7, 10.8, 10.11**
  - [ ] 7.3 Write the property test for name sanitization in `tests/property/nameSanitization.property.test.ts`.
    - **Property 14: Name sanitization and bounded incident names**
    - Generate arbitrary strings with control and markup characters; assert rendered text contains none of them, source order is retained in route and diagnosis lists, and the endpoint summary exposes at most two distinct names.
    - **Validates: Requirements 10.10, 10.12, 10.13**
  - [ ] 7.4 Update `src/features/routes/RouteComparison.tsx`.
    - Accept optional grouped street entries per found route; render a keyboard-focusable ordered list under the label `Street names from OpenStreetMap` with name, ROAD count, audited length, and `unnamed road` as specified, plus the `OpenStreetMap-derived` provenance text and a one-line note that distances are audited endpoint distances and can be shorter than the drawn shape.
    - Add the origin/destination incident-name summary (up to two names each) when presentation data is available; leave distance, ROAD count, status counts, and no-route states unchanged.
    - _Requirements: 10.6, 10.7, 10.8, 10.9, 10.11, 10.12, 13.4, 11.4_
  - [ ] 7.5 Update `src/features/diagnosis/IsolationDiagnosisPanel.tsx`.
    - Accept an optional `roadPresentation(ordinal)` callback; each blocking-road row keeps ordinal, endpoints, status, distance, and audited length, and adds the OSM name or `unnamed road`.
    - When no names are available render the existing ordinal-only table unchanged with the same caption and focus order.
    - _Requirements: 10.10, 10.11, 13.4_
  - [ ] 7.6 Update `src/app/announcements.ts`.
    - Extend route announcements with the number of named street groups and the first and last group names while preserving the existing distance and ROAD count text, and state that names are supplementary and OpenStreetMap-derived; do not suppress announcements under reduced motion.
    - _Requirements: 13.2, 11.4_
  - [ ] 7.7 Create `src/map/accessibleSummary.ts` and update `src/map/MapView.tsx`.
    - Build the `map-summary` text with visible submerged and frontier ROAD counts, up to ten distinct named roads ordered by status severity then ascending sanitized name, and the statement that names and road shapes are OpenStreetMap-derived and that distances are audited endpoint distances.
    - Update the summary on viewport and scenario changes through a polite live region.
    - _Requirements: 13.1, 11.4, 11.9_
  - [ ] 7.8 Update `src/app/App.tsx` and `src/app/selectors.ts` to wire presentation data.
    - Create the road geometry source and `PresentationRoadIndex` beside the graph session, pass them to `MapView`, route grouping selectors, and diagnosis callbacks; leave every analysis input unchanged and tolerate an absent or unavailable index.
    - Add the `OSM_ATTRIBUTION` and provenance text to the application About/data-provenance text.
    - _Requirements: 11.1, 11.3, 11.5, 11.8, 12.3_
  - [ ] 7.9 Write the property test for analysis independence in `tests/property/geometryIndependence.property.test.ts`.
    - **Property 12: Geometry does not change analysis**
    - Generate graph snapshots, scenarios, and presentation index states (loaded, partial, absent, invalid); assert route distance, ROAD count, status counts, reachability, KPIs, and gauge ranking are identical across all states.
    - **Validates: Requirements 8.9, 10.11, 11.2, 11.3, 11.8, 14.6**
  - [ ] 7.10 Write the property test for provenance and source separation in `tests/property/provenanceSeparation.property.test.ts`.
    - **Property 19: Provenance and source separation**
    - For generated valid presentation states, assert every displayed OSM name or matched shape carries the `OpenStreetMap-derived` provenance text, every visible basemap state carries the exact attribution, and no presentation operation changes graph records or source hashes.
    - **Validates: Requirements 3.5, 4.2, 6.10, 11.1, 11.4, 11.5**
  - [ ]* 7.11 Add unit tests in `tests/unit/streetNameViewModels.test.tsx`.
    - Cover route card rendering with and without names, the `unnamed road` label and the markup-containing name case, diagnosis rows without presentation data, announcement text, and accessible summary ordering.
    - _Requirements: 10.6, 10.7, 10.8, 10.10, 10.13, 13.1, 13.2_

- [ ] 8. Checkpoint - Runtime integration and property tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 9. Add integration, browser, release, and performance verification
  - [ ] 9.1 Create `tests/integration/osmAssets.test.ts` against the committed assets.
    - Verify manifest hashes and sizes, feature-class coverage, graph hash binding, all 46,401 ROADs have exactly one entry (100 percent coverage), exact endpoint checks, and that loading assets leaves graph record counts and hashes (20,896 / 477 / 46,401 / 477) unchanged.
    - _Requirements: 5.4, 5.6, 7.1, 7.2, 7.5, 7.6, 11.2, 14.1_
  - [ ] 9.2 Create `tests/browser/detailedMap.spec.ts` and update `tests/browser/helpers.ts` with asset request-tracking helpers.
    - Against the production preview assert graph-ready occurs before optional assets finish, the overview loads, at least one detail chunk loads and draws at zoom 15, graph ROADs draw along matched geometry (`data-road-geometry-status` ready with a nonzero matched count), a street label is visible at zoom 16, and attribution and provenance text are visible.
    - _Requirements: 2.1, 2.3, 8.1, 10.1, 10.2, 3.5, 14.2_
  - [ ] 9.3 Create `tests/browser/presentationFallback.spec.ts`.
    - Block road geometry requests and assert graph-ready, straight-line roads, no street labels, the unavailable notice, unchanged route distance, and no page error.
    - Corrupt or block the overview and a detail chunk and assert notices, one retry on the next viewport change, retention of prior content, and no uncaught error; block every non-same-origin request and assert all OSM assets load and no third-party request occurs.
    - _Requirements: 2.10, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 14.3, 14.4_
  - [ ] 9.4 Create `tests/browser/streetNames.spec.ts`.
    - Assert the route card lists street entries under `Street names from OpenStreetMap` in route order, the diagnosis table shows names or `unnamed road`, the accessible map summary and live announcement include named-street information, keyboard tab order reaches each entry with visible focus, and axe reports zero new violations at the map-ready state; also assert reduced-motion produces no fade transition.
    - _Requirements: 10.6, 10.9, 10.10, 13.1, 13.2, 13.4, 13.5, 13.7_
  - [ ] 9.5 Create `tests/browser/geometryRegression.spec.ts`.
    - Compute the same origin, destination, and scenario with and without road geometry requests blocked and assert distance, ROAD count, status counts, KPI values, and gauge ranking are identical.
    - _Requirements: 8.9, 11.3, 14.6_
  - [ ] 9.6 Update `tests/browser/performance.spec.ts`.
    - With the overview, detail chunks, and road geometry loaded, assert p95 warm pan/zoom latency at most 100 ms, KPI updates within 500 ms, geometry decode task at most 50 ms, and graph-ready time within 10 percent of the recorded prior baseline; report sample counts, p95 values, and the failing budget name.
    - _Requirements: 2.8, 9.5, 9.6, 9.7, 9.8, 14.5_
  - [ ] 9.7 Create `tests/release/osmProductionAssets.test.ts`.
    - Inspect `dist/` after build: all OSM assets present with manifest sizes and hashes, same-origin references only, no third-party URLs in the bundle, and `north-carolina-261201.osm.pbf` and `road_graph.json` absent.
    - _Requirements: 5.1, 5.2, 5.3, 5.8, 12.4, 12.5, 14.7_
  - [ ]* 9.8 Add boundary example tests in `tests/unit/presentationBoundaries.test.ts`.
    - Cover a reversed edge, an edge matching neither orientation, an empty and a missing `name`, a two-point edge, zoom 12/13/14/15/16/18 class visibility, 24/25 chunk cache sizes, and the 120,000 vertex cap.
    - _Requirements: 2.9, 6.2, 6.4, 6.6, 9.1_

- [ ] 10. Integrate scripts, release verification, and documentation
  - [ ] 10.1 Update `scripts/verifyProduction.ts` to add an `osm-assets` check.
    - Run `verify:osm-assets` after `graph-asset` and before typecheck/build; after the build step run the `dist` check that confirms the PBF and `road_graph.json` are absent; report command, exit status, check name, file, measured value, and limit for failures.
    - Do not make `npm run build` invoke either PBF builder.
    - _Requirements: 5.4, 5.5, 5.7, 5.8, 14.7_
  - [ ] 10.2 Update `README.md` with the asset build and verification workflow.
    - Document `npm run build:basemap`, `npm run build:road-geometry`, `npm run verify:osm-assets`, the output files under `public/`, the size budgets, the 100 percent coverage gate, the attribution and `OpenStreetMap-derived` provenance wording, the note that audited distances are endpoint distances, and the fallback behavior; state that the PBF and `road_graph.json` are build inputs only and are never served, and that `build:road-geometry` does not read the PBF.
    - _Requirements: 4.1, 6.1, 7.2, 11.4, 11.5_

- [ ] 11. Final checkpoint - Run the complete verification suite
  - Run `npm run build:basemap`, `npm run build:road-geometry`, `npm run verify:osm-assets`, `npm run verify:graph`, `npm run typecheck`, `npm run test`, `npm run build`, `npm run test:e2e`, and `npm run verify:production`.
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional unit tests that can be skipped; every correctness property (1 through 20), browser, regression, performance, and release check is a required task.
- `requirements.md` and `design.md` were revised to import road shapes and names from `road_graph.json` (exact join) instead of matching against the PBF; this plan follows the revised documents.
- `src/data/graphTypes.ts`, `src/analysis/*`, `graph-compact.rl`, and `public/graph-compact.*` are never changed; `src/analysis` and `src/data` never import `src/basemap` or `src/geometry`.
- The PBF and `road_graph.json` are build inputs only: neither is copied to `dist/`, and `npm run build` never rebuilds OSM assets.
- If the road geometry import reports any join failure or coverage below 100 percent, report the diagnostics and fix the import or the source discrepancy; do not weaken validation or promote a partial asset.
- Property tests use bounded in-memory fixtures, at least 100 runs, and a comment of the form `Feature: detailed-osm-map-and-road-geometry, Property N: ...`.
- Build scripts export pure functions so tests never need the real PBF or the real `road_graph.json`; real-asset checks live in integration and release tests.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "1.3"] },
    { "id": 1, "tasks": ["1.4", "1.5", "2.1"] },
    { "id": 2, "tasks": ["2.2", "2.4", "3.1"] },
    { "id": 3, "tasks": ["2.3", "2.5", "2.6", "3.2"] },
    { "id": 4, "tasks": ["2.7", "3.3", "3.4", "3.5", "3.6"] },
    { "id": 5, "tasks": ["2.8", "2.9", "3.7", "3.8"] },
    { "id": 6, "tasks": ["3.9", "3.10"] },
    { "id": 7, "tasks": ["3.11"] },
    { "id": 8, "tasks": ["4"] },
    { "id": 9, "tasks": ["5.1", "5.2", "5.4", "6.1", "6.4", "7.1"] },
    { "id": 10, "tasks": ["5.3", "5.5", "5.8", "6.2", "6.5", "6.9", "7.2", "7.3"] },
    { "id": 11, "tasks": ["5.6", "5.7", "6.3", "6.6", "6.7", "6.8", "6.10", "6.11", "7.4", "7.5", "7.6", "7.9"] },
    { "id": 12, "tasks": ["6.12", "7.11"] },
    { "id": 13, "tasks": ["7.7"] },
    { "id": 14, "tasks": ["7.8", "7.10"] },
    { "id": 15, "tasks": ["8"] },
    { "id": 16, "tasks": ["9.1", "9.2", "9.7", "9.8"] },
    { "id": 17, "tasks": ["9.3", "9.4", "9.5", "9.6"] },
    { "id": 18, "tasks": ["10.1", "10.2"] },
    { "id": 19, "tasks": ["11"] }
  ]
}
```
