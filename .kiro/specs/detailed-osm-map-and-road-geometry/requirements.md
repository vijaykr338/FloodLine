# Requirements Document

## Introduction

Detailed OSM Map & Road Geometry upgrades the presentation layer of the Flood Resilience & Disaster Response Routing application (spec `flood-resilience-routing`). Today the map shows a simple offline basemap (roads, rivers, railways, closed water ways) and draws every audited ROAD as a straight two-point line between its two intersections. This feature delivers two things for a visually strong demo:

1. A detailed, offline, dark-themed basemap built from the local OpenStreetMap PBF: all highway types, railways, waterways, water polygons including multipolygon lakes, landuse, natural and leisure areas, buildings, place names, and street-name labels, with zoom-dependent detail.
2. A build-time import of the OpenStreetMap road shape, street name, and highway class of each audited ROAD from the workspace file `road_graph.json`. That file joins one-to-one to the ROADs of the Verified_Graph on `(fromId, toId)`, so no spatial matching is needed and graph roads and routes are drawn along real road shapes and carry street names.

Both outputs are presentation assets, separate from the audited graph. They never change the audited graph contract, `ROAD.length_m` as the only routing cost, analysis results, KPIs, gauge ranking, graph validation, or the graph-ready state. A missing or invalid OpenStreetMap asset degrades to the current straight-line rendering.

### Amendments to the prior spec

This feature intentionally amends the following statements in `flood-resilience-routing`. Everything else in that spec stays in force.

| Prior statement | Amendment |
|---|---|
| Introduction of Requirement set and "Assumptions and Constraints": the graph provides no road names, and the interface shall not present fabricated values for names. | Street names MAY be shown when they come from the OSM_Presentation_Assets (built from the Road_Graph_Source) and are labelled as OpenStreetMap-derived. Names from any other source remain prohibited. |
| Requirement 3.1: ROAD geometry is approximated from relationship endpoints. | ROAD geometry is drawn along Matched_Geometry when a valid entry exists, and falls back to the endpoint straight line otherwise. |
| Requirement 3.4: legend for dry/frontier/submerged states. | The legend adds the OpenStreetMap attribution and an indicator for straight-line fallback roads. |
| Requirement 10.5: non-color indicators for status. | The same non-color indicators apply on Matched_Geometry and on the new basemap layers where color alone carries meaning. |
| Existing offline basemap (`osm-basemap.json`, simple roads, rivers, railways, water). | Superseded by the Detailed_Basemap. The simple basemap remains the fallback only until the Overview_Asset is available. |

Unchanged by this feature: Requirements 1, 2, 4, 5, 6 (distances and route selection), 7 (reachability logic), 8, 9, and 11.4, and every correctness property of the prior spec.

## Glossary

- **Browser_Application**: The Flood Resilience & Disaster Response Routing application running in a supported browser.
- **Map_View**: The Leaflet-based map component of the Browser_Application.
- **Graph_Data_Loader**: The component that loads the Verified_Graph and validates the Audited_Graph_Contract.
- **Audited_Graph_Contract**: The audited labels, relationship types, properties, entity counts, and `sourceSha256` of the Verified_Graph as defined in `flood-resilience-routing`.
- **Verified_Graph**: The read-only graph bundle exported from `graph-compact.rl` (20,896 Intersections, 46,401 ROAD relationships, 477 FloodGauges, 477 FLOODS relationships).
- **Source_PBF**: The read-only OpenStreetMap extract `north-carolina-261201.osm.pbf` in the repository root.
- **OSM_Attribution**: The text `© OpenStreetMap contributors, ODbL 1.0`.
- **Basemap_Builder**: The reproducible Node.js build script that reads the Source_PBF and writes the Overview_Asset and the Detail_Chunks.
- **Road_Graph_Source**: The read-only workspace file `road_graph.json` with the top-level arrays `nodes`, `edges`, `pois`, and `hwms`. Only `nodes` (`id`, `lat`, `lon`) and `edges` (`source`, `target`, `name`, `highway`, `coords`) are read. Every other field, including edge `length_m`, `travel_time_s`, `is_bridge`, and `passable_*`, and the `pois` and `hwms` arrays, is ignored.
- **Road_Geometry_Importer**: The reproducible Node.js build script that joins each ROAD of the Verified_Graph to its Road_Graph_Source edge and writes the Road_Geometry_Asset. It does not read the Source_PBF.
- **Asset_Verifier**: The Node.js script that validates every OSM_Presentation_Asset and runs as part of `npm run verify:production`.
- **Overview_Asset**: The always-loaded basemap asset containing features for zoom levels 8 through 12.
- **Detail_Chunk**: A lazily loaded basemap asset covering one cell of the Chunk_Grid and containing features for zoom levels 13 through 18.
- **Chunk_Grid**: A fixed latitude/longitude grid with cells of 0.05 degrees, covering the Verified_Graph coordinate bounds plus a 0.02 degree margin.
- **Road_Geometry_Asset**: The set of presentation files keyed by ROAD `ordinal` that hold Matched_Geometry, OSM_Name, and Highway_Class, chunked on the Chunk_Grid.
- **OSM_Presentation_Assets**: The Overview_Asset, all Detail_Chunks, and the Road_Geometry_Asset together with their manifest.
- **Matched_Geometry**: An encoded polyline of at least two points taken from the Road_Graph_Source edge joined to one ROAD, running from the `fromId` Intersection to the `toId` Intersection. "Matched" means joined on node ids, not spatially matched.
- **Matched_Road**: A ROAD that has valid Matched_Geometry.
- **Unmatched_Road**: A ROAD that has no valid Matched_Geometry at runtime (asset missing, chunk failed, or entry invalid) and is drawn as a straight line between its endpoint Intersections. A build with any ROAD lacking a joined edge fails, so no ROAD is unmatched in a promoted asset.
- **Coverage**: The number of ROADs that have a Road_Geometry_Asset entry divided by the number of ROADs in the Verified_Graph, expressed as a percentage.
- **Highway_Class**: The Road_Graph_Source edge `highway` value, kept as a string-table entry in the Road_Geometry_Asset (for example `residential` or `motorway_link`).
- **OSM_Name**: The non-empty `name` value of the Road_Graph_Source edge joined to a ROAD, after trimming surrounding whitespace.
- **Unnamed_Road**: A Matched_Road whose joined edge has no non-empty `name`, or an Unmatched_Road.
- **Street_Label**: A text label of an OSM_Name drawn on the Map_View along or at the middle of a road.
- **Place_Label**: A text label of an OpenStreetMap `place` node (city, town, village, suburb, neighbourhood) drawn on the Map_View.
- **Detailed_Basemap**: The Overview_Asset and Detail_Chunks as drawn by the Map_View under the graph overlay.
- **Flood_Overlay**: The graph roads, intersections, gauges, and routes drawn above the Detailed_Basemap with dry, frontier, and submerged styling.
- **Route_Card**: The route comparison panel that shows Baseline_Route and Flood_Safe_Route results.
- **Isolation_Diagnoser**: The component that explains route disconnection and lists blocking ROAD statuses.
- **Reference_Device**: A desktop device with a current Chromium-based browser, four logical CPU cores, 8 GB RAM, and a 1440x900 viewport.
- **Warm_Interaction**: A pan or zoom interaction performed after the Overview_Asset and the Detail_Chunks and Road_Geometry_Asset chunks covering the viewport have been loaded and decoded.

## Assumptions and Constraints

- The Source_PBF is read-only, is never committed to a build output, and is never served to the browser.
- The Basemap_Builder runs on Node.js with the existing `osm-pbf-parser-node` dependency. The Road_Geometry_Importer runs on Node.js and reads only the Road_Graph_Source and the Verified_Graph records. Docker, Java, and tilemaker are not used.
- Build steps are run on demand by developers (`npm run build:basemap` and `npm run build:road-geometry`). `npm run build` does not rebuild assets from the Source_PBF. `npm run verify:production` verifies the committed or generated assets.
- The Leaflet map supports zoom levels 8 through 18. The design phase shall confirm that the Map_View allows zoom level 18; if the current maximum zoom is lower, the maximum is raised to 18.
- Size budgets are initial targets chosen before the first asset build. The design phase may propose different values only with a measured justification, and the changed values must be reflected in this document before implementation.
- The Road_Graph_Source and the Verified_Graph describe the same network. Measured on the repository files: both have 20,896 nodes with identical ids and coordinates, and the 46,401 Road_Graph_Source edges and 46,401 ROADs share 46,401 distinct `(source, target)` and `(fromId, toId)` keys, so every ROAD joins to exactly one edge. The Verified_Graph itself carries no OpenStreetMap way id, name, or shape.
- All Road_Graph_Source coordinates have at most 5 decimal places, so the codec scale of 100000 stores them without loss and no simplification is applied to Matched_Geometry.
- ROADs are directed. A two-way street is represented by two ROADs in opposite directions, each joined to its own Road_Graph_Source edge. The Verified_Graph has no parallel ROADs that share an ordered endpoint pair; the Road_Geometry_Importer fails the build if that stops being true. Direction of Matched_Geometry follows the ROAD direction from `fromId` to `toId`.
- All distance values shown for routes, KPIs, and rankings continue to come from `ROAD.length_m`. Lengths computed from Matched_Geometry and the Road_Graph_Source `length_m` are never used for routes, KPIs, or rankings. The audited `ROAD.length_m` is the straight-line distance between the endpoint Intersections, so it differs from the drawn shape length for most ROADs whose shape has more than two points (measured on the first 5,000 ROADs: `length_m` equals the endpoint distance for all, and equals the shape length for 2,666). The interface says this where distances are shown next to drawn shapes.
- Zoom thresholds in this document are Leaflet zoom levels. Pixel sizes are CSS pixels.

## Requirements

### Requirement 1: Cover all map feature types in the Detailed_Basemap

**User Story:** As a demo presenter, I want the map to show roads, water, land use, buildings, and names like a real map, so that the application looks credible and impressive.

#### Acceptance Criteria

1. THE Basemap_Builder SHALL extract from the Source_PBF all `highway` ways of the types motorway, trunk, primary, secondary, tertiary, unclassified, residential, living_street, service, track, path, footway, cycleway, steps, pedestrian, and their `_link` variants, and SHALL assign each to a road class.
2. THE Basemap_Builder SHALL extract railways (`railway=rail`), rivers, streams, and canals (`waterway=river|stream|canal`), and water areas from closed ways and from multipolygon relations tagged `natural=water`, `waterway=riverbank`, or `landuse=reservoir`.
3. WHEN a multipolygon relation has outer and inner members, THE Basemap_Builder SHALL assemble member ways into closed outer rings and closed inner rings, and SHALL emit each polygon with its holes.
4. IF a multipolygon relation has member ways that cannot be assembled into closed rings, THEN THE Basemap_Builder SHALL omit that relation, SHALL count the omission, and SHALL report the omission count in the build log.
5. THE Basemap_Builder SHALL extract area features for forest and wood, parks and gardens, grass and meadow, farmland, residential, commercial, and industrial land use, and leisure areas such as golf courses, pitches, and nature reserves, and SHALL assign each to an area class.
6. THE Basemap_Builder SHALL extract building footprints (`building=*`) as polygons.
7. THE Basemap_Builder SHALL extract `place` nodes of the types city, town, village, suburb, and neighbourhood with their `name` tag.
8. THE Basemap_Builder SHALL extract the OSM_Name of every extracted road way for Street_Label rendering.
9. THE Basemap_Builder SHALL restrict extraction to the Verified_Graph coordinate bounds plus a 0.02 degree margin.

### Requirement 2: Provide zoom-dependent detail and lazy loading

**User Story:** As an emergency coordinator, I want the map to show more detail as I zoom in without slowing the application, so that the map stays fast and readable.

#### Acceptance Criteria

1. WHEN the Browser_Application starts, THE Map_View SHALL load the Overview_Asset without delaying the graph-ready state of the Graph_Data_Loader.
2. WHILE the Map_View zoom level is from 8 through 12, THE Map_View SHALL draw motorway, trunk, primary, secondary, and tertiary roads, rivers, railways, water areas larger than 0.05 square kilometers, forest and park areas, and Place_Labels of type city and town from the Overview_Asset.
3. WHILE the Map_View zoom level is 13 or higher, THE Map_View SHALL load the Detail_Chunks of every Chunk_Grid cell that intersects the viewport expanded by 25 percent in each direction.
4. WHILE the Map_View zoom level is 14 or higher, THE Map_View SHALL draw residential, unclassified, living_street, service, and track roads.
5. WHILE the Map_View zoom level is 15 or higher, THE Map_View SHALL draw building footprints.
6. WHILE the Map_View zoom level is 16 or higher, THE Map_View SHALL draw path, footway, cycleway, pedestrian, and steps ways.
7. WHILE the Map_View zoom level is 13 or higher, THE Map_View SHALL draw Place_Labels of type village, suburb, and neighbourhood.
8. WHEN a Detail_Chunk finishes loading, THE Map_View SHALL draw the chunk content without a page reload and without blocking user interaction for more than 50 milliseconds on the Reference_Device.
9. THE Map_View SHALL keep decoded Detail_Chunks in memory up to a limit of 24 chunks and SHALL release the least recently used chunk when the limit is exceeded.
10. IF a Detail_Chunk fails to load or fails validation, THEN THE Map_View SHALL continue to draw the Overview_Asset and the previously loaded chunks, SHALL retry the failed chunk once on the next viewport change that intersects it, and SHALL show a non-blocking notice naming the number of failed chunks.

### Requirement 3: Apply a polished dark theme that keeps the flood overlay prominent

**User Story:** As a demo presenter, I want a good-looking dark map in which flood information stands out, so that the audience reads the flood story first.

#### Acceptance Criteria

1. THE Map_View SHALL draw the Detailed_Basemap with a muted dark palette in which every basemap color has a luminance contrast ratio of at most 3:1 against the map background, except Place_Labels and Street_Labels.
2. THE Map_View SHALL draw the Flood_Overlay above the Detailed_Basemap with a stroke width at least 1.5 times the stroke width of the basemap road of the same road class.
3. THE Map_View SHALL draw Street_Labels and Place_Labels with a text color that has a contrast ratio of at least 4.5:1 against the label halo and background.
4. THE Map_View SHALL draw layers in this order from bottom to top: land use and natural areas, water areas, buildings, railways, waterways, basemap roads, Flood_Overlay roads, route highlights, intersections and gauges, labels.
5. THE Map_View SHALL display the OSM_Attribution in the map attribution control at all times while any OpenStreetMap-derived layer is visible.
6. WHEN the Overview_Asset is not yet available and the simple basemap asset exists, THE Map_View SHALL draw the simple basemap until the Overview_Asset is loaded.

### Requirement 4: Build the basemap assets reproducibly with provenance

**User Story:** As a release owner, I want the basemap build to be reproducible and traceable to its source, so that the demo data can be audited.

#### Acceptance Criteria

1. WHEN `npm run build:basemap` is executed with the Source_PBF present, THE Basemap_Builder SHALL write the Overview_Asset, the Detail_Chunks, and a basemap manifest into `public/` without network access.
2. THE Basemap_Builder SHALL record in the manifest the Source_PBF file name, byte size, SHA-256, schema version, Chunk_Grid definition, per-chunk feature counts, per-class feature counts, and the OSM_Attribution.
3. WHEN the Basemap_Builder runs twice on the same Source_PBF and the same Verified_Graph bounds, THE Basemap_Builder SHALL produce byte-identical Overview_Asset and Detail_Chunk files.
4. THE Basemap_Builder SHALL write each output file to a temporary name and rename the file to the final name only after the file is fully written.
5. IF the Source_PBF is missing or unreadable, THEN THE Basemap_Builder SHALL exit with a non-zero exit code, SHALL print the missing path, and SHALL leave existing output files unchanged.
6. THE Basemap_Builder SHALL leave the Source_PBF unmodified.
7. THE Basemap_Builder SHALL encode geometry as delta-encoded integer coordinates at a documented scale and SHALL simplify geometry with a documented tolerance per zoom band.
8. FOR ALL polylines and polygons written by the Basemap_Builder, decoding the encoded geometry and encoding the decoded result again SHALL produce the identical encoded geometry (round-trip property).

### Requirement 5: Enforce asset size budgets and verify assets

**User Story:** As a release owner, I want size budgets and automated verification of the map assets, so that the app loads quickly and a broken asset cannot ship.

#### Acceptance Criteria

1. THE Overview_Asset SHALL be at most 3 MB (3,000,000 bytes) uncompressed.
2. THE Detail_Chunks together SHALL total at most 60 MB uncompressed, and each Detail_Chunk SHALL be at most 1.5 MB uncompressed.
3. THE Road_Geometry_Asset files together SHALL total at most 15 MB uncompressed, and each Road_Geometry_Asset chunk SHALL be at most 1 MB uncompressed.
4. WHEN `npm run verify:production` is executed, THE Asset_Verifier SHALL check every OSM_Presentation_Assets file against its manifest for existence, byte size, schema version, and SHA-256.
5. WHEN `npm run verify:production` is executed, THE Asset_Verifier SHALL check the size budgets in this requirement and SHALL fail with the budget name, the measured size, and the limit when a budget is exceeded.
6. WHEN `npm run verify:production` is executed, THE Asset_Verifier SHALL check that the Overview_Asset and the Detail_Chunks contain at least one feature of each class listed in Requirement 1 for which the Source_PBF contains data in the Chunk_Grid area.
7. IF any OSM_Presentation_Assets file fails the checks in this requirement, THEN THE Asset_Verifier SHALL fail with the failing file name and check name.
8. WHEN the production build output is verified, THE Asset_Verifier SHALL confirm that the Source_PBF is not present in the production output directory.

### Requirement 6: Import each ROAD's road shape and name from the Road_Graph_Source

**User Story:** As an emergency coordinator, I want graph roads drawn along the real road shape and labelled with their street name, so that I can recognize the streets I am looking at.

#### Acceptance Criteria

1. WHEN `npm run build:road-geometry` is executed with the Road_Graph_Source and the Verified_Graph records present, THE Road_Geometry_Importer SHALL read both files, join every ROAD to its Road_Graph_Source edge, and write the Road_Geometry_Asset keyed by ROAD `ordinal`, without network access and without reading the Source_PBF.
2. THE Road_Geometry_Importer SHALL join a ROAD to the Road_Graph_Source edge whose `source` equals the ROAD `fromId` and whose `target` equals the ROAD `toId`, and SHALL not use distance, snapping, or any other spatial criterion to join.
3. THE Road_Geometry_Importer SHALL validate the Road_Graph_Source before joining: `nodes` and `edges` are arrays, the node ids and coordinates are identical to the Verified_Graph Intersections, every edge has finite WGS84 `coords` of at least two points, and `source` and `target` reference existing nodes.
4. THE Road_Geometry_Importer SHALL accept a joined edge only when the first `coords` point equals the `fromId` Intersection coordinate and the last point equals the `toId` Intersection coordinate at coordinate scale 100000. WHEN an edge runs the other way (first point equals `toId`, last point equals `fromId`), THE Road_Geometry_Importer SHALL reverse its points. WHEN neither orientation matches, THE Road_Geometry_Importer SHALL reject the edge and fail the build under Requirement 7.
5. THE Road_Geometry_Importer SHALL store the edge points unchanged and without simplification, so that the first and last stored points are exactly the endpoint Intersection coordinates.
6. THE Road_Geometry_Importer SHALL record the OSM_Name as the trimmed edge `name` (an absent-name marker when it is missing or empty) and the Highway_Class as the edge `highway` string.
7. THE Road_Geometry_Importer SHALL not copy edge `length_m`, `travel_time_s`, `is_bridge`, `passable_*`, `hwm_ids`, `pois`, or `hwms` into the Road_Geometry_Asset and SHALL not alter any `ROAD.length_m`.
8. THE Road_Geometry_Importer SHALL place each entry in every Chunk_Grid cell that its bounding box intersects, so a viewport covering any part of a road can load the road.
9. WHEN the Road_Geometry_Importer runs twice on the same Road_Graph_Source and the same Verified_Graph records, or on a Road_Graph_Source whose `edges` array order differs, THE Road_Geometry_Importer SHALL produce byte-identical Road_Geometry_Asset files.
10. THE Road_Geometry_Importer SHALL leave the Road_Graph_Source, the Source_PBF, the Verified_Graph records, and `graph-compact.rl` unmodified, and SHALL write each output through a temporary name followed by a rename.
11. THE Road_Geometry_Importer SHALL write into the manifest the Road_Graph_Source file name, byte size, and SHA-256, and the Verified_Graph `sourceSha256` and records SHA-256.
12. THE Road_Geometry_Importer SHALL report, as information only and never as a pass/fail check, the number of ROADs whose geodesic Matched_Geometry length differs from `ROAD.length_m` by more than 1 meter, and the largest ratio of the two.

### Requirement 7: Report coverage and fall back per ROAD

**User Story:** As a release owner, I want a measurable coverage figure and a safe fallback, so that an incomplete import never ships and a runtime fault never breaks the map.

#### Acceptance Criteria

1. WHEN the Road_Geometry_Importer finishes, THE Road_Geometry_Importer SHALL write into the Road_Geometry_Asset manifest the total ROAD count, the entry count, the Coverage, the count of Matched_Roads with an OSM_Name, the count without, the count of Matched_Roads whose geometry has exactly two points, and the entry count per Highway_Class.
2. THE Road_Geometry_Importer SHALL achieve a Coverage of 100 percent on the Verified_Graph, with exactly one entry per ROAD `ordinal`.
3. IF any ROAD has no joined edge, any `(fromId, toId)` or `(source, target)` key occurs more than once, any edge has no ROAD, or any edge fails Requirement 6.3 or 6.4, THEN THE Road_Geometry_Importer SHALL exit with a non-zero exit code, SHALL print the counts of each failure kind and up to 20 offending ordinals or keys per kind, and SHALL not promote the manifest.
4. THE Road_Geometry_Importer SHALL write an entry for every ROAD, and the Map_View SHALL draw as a straight line every ROAD that has no valid entry at runtime.
5. WHEN the Asset_Verifier runs, THE Asset_Verifier SHALL recompute Coverage and the manifest counts from the Road_Geometry_Asset files and the Verified_Graph records and SHALL fail when a recomputed value differs from the manifest value or Coverage is below 100 percent.
6. WHEN the Asset_Verifier runs, THE Asset_Verifier SHALL check for every ROAD that the first and last polyline points equal the endpoint Intersection coordinates exactly at coordinate scale 100000 and that every ordinal exists in the Verified_Graph records.
7. IF the Road_Geometry_Asset manifest records a Verified_Graph `sourceSha256` that differs from the `sourceSha256` of the loaded Verified_Graph manifest, THEN THE Map_View SHALL ignore the entire Road_Geometry_Asset and SHALL draw every ROAD as a straight line.

### Requirement 8: Draw graph roads and routes along matched geometry

**User Story:** As an emergency coordinator, I want flooded roads and routes drawn along the actual streets, so that I can see which streets are affected and where to drive.

#### Acceptance Criteria

1. WHEN a ROAD is a Matched_Road and its Road_Geometry_Asset chunk is loaded, THE Map_View SHALL draw the ROAD along its Matched_Geometry with the styling of its current simulated Road_Status.
2. WHEN a ROAD is an Unmatched_Road or has no loaded Road_Geometry_Asset chunk, THE Map_View SHALL draw the ROAD as a straight line between its endpoint Intersections with the same Road_Status styling.
3. WHEN a Baseline_Route or Flood_Safe_Route is displayed, THE Map_View SHALL draw each route ROAD along its Matched_Geometry when available and as a straight line otherwise.
4. THE Map_View SHALL keep the dry, frontier, and submerged non-color cues (dash pattern or pattern fill and text legend) on Matched_Geometry exactly as defined for straight-line roads.
5. WHEN a ROAD is drawn as a straight-line fallback while its Road_Geometry_Asset is valid, THE Map_View SHALL mark the fallback style in the legend with a text label and a distinct line cap or dash variant.
6. WHEN the Map_View draws the two ROADs of a two-way street, THE Map_View SHALL draw each along its own Matched_Geometry without visual offset (the two are identical reversed for 44,520 of 44,598 opposite pairs in the repository data), and SHALL draw the more severe Road_Status on top, using the order submerged, frontier, dry.
7. WHEN the viewport changes, THE Map_View SHALL load the Road_Geometry_Asset chunks that intersect the viewport expanded by 25 percent and SHALL draw newly available Matched_Geometry without a page reload.
8. WHEN every Road_Geometry_Asset chunk intersecting the viewport has loaded, THE Map_View SHALL draw no Matched_Road as a straight line.
9. THE Map_View SHALL draw the same ROADs and the same routes as before this feature; Matched_Geometry changes only the drawn shape and never the set of drawn ROADs, route membership, or route metrics.

### Requirement 9: Apply a draw budget and keep performance budgets

**User Story:** As an emergency coordinator, I want the detailed network to stay responsive, so that map interaction remains smooth during an incident.

#### Acceptance Criteria

1. THE Map_View SHALL draw at most 120,000 polyline vertices of graph ROADs per frame.
2. WHEN the number of ROAD vertices in the viewport exceeds the draw budget, THE Map_View SHALL draw ROADs in this priority order until the budget is reached: ROADs on a displayed route, submerged ROADs, frontier ROADs, then dry ROADs in descending `length_m`.
3. WHEN the number of ROADs omitted by the draw budget is greater than zero, THE Map_View SHALL display the omitted count in the map status text.
4. WHILE the Map_View zoom level is below 12, THE Map_View SHALL draw dry ROADs as straight lines or simplified Matched_Geometry limited to the draw budget, and SHALL draw all submerged and frontier ROADs in the viewport.
5. WHILE the Reference_Device displays the production dataset, THE Map_View SHALL keep p95 latency of Warm_Interactions at or below 100 milliseconds.
6. WHEN a Scenario changes, THE KPI_Panel SHALL update every Scenario-derived Live_KPI within 500 milliseconds on the Reference_Device with Road_Geometry_Asset and Detailed_Basemap loaded.
7. THE Browser_Application SHALL decode each Road_Geometry_Asset chunk with a main-thread task of at most 50 milliseconds on the Reference_Device.
8. THE Browser_Application SHALL keep the graph-ready time on the Reference_Device within 10 percent of the graph-ready time measured before this feature, measured with the same production preview procedure.

### Requirement 10: Show street names on the map and in result panels

**User Story:** As an emergency coordinator, I want to see street names on the map, in route directions, and in the isolation diagnosis, so that I can communicate locations to field teams.

#### Acceptance Criteria

1. WHILE the Map_View zoom level is 14 or higher, THE Map_View SHALL draw Street_Labels for motorway, trunk, primary, secondary, and tertiary roads.
2. WHILE the Map_View zoom level is 16 or higher, THE Map_View SHALL draw Street_Labels for residential, unclassified, and living_street roads.
3. THE Map_View SHALL draw at most 120 Street_Labels and 60 Place_Labels per frame.
4. WHEN two labels would overlap on screen, THE Map_View SHALL draw only the label with the higher priority, with priority order Place_Label of larger place type, Street_Label of a submerged ROAD, Street_Label of a frontier ROAD, Street_Label of a higher road class, then the label whose OSM_Name sorts first.
5. THE Map_View SHALL draw each Street_Label at most once per connected road segment within the viewport and SHALL orient the Street_Label along the road direction for text no steeper than 90 degrees from horizontal.
6. WHEN the Route_Card displays a route whose ROADs are Matched_Roads, THE Route_Card SHALL list the street names along the route, grouping consecutive ROADs that share the same OSM_Name into one entry with the number of ROADs and the sum of their `ROAD.length_m` values.
7. WHEN a route ROAD has no Matched_Geometry entry at runtime, THE Route_Card SHALL list that ROAD as "unnamed road".
8. WHEN a route entry has no OSM_Name (3,050 of 46,401 ROADs in the repository data), THE Route_Card SHALL show the entry as "unnamed road".
9. THE Route_Card SHALL label the street names with the text "Street names from OpenStreetMap" next to the list.
10. WHEN the Isolation_Diagnoser lists blocking ROAD statuses, THE Isolation_Diagnoser SHALL show the OSM_Name for each listed ROAD that has one and "unnamed road" otherwise, together with the Road_Status and `ROAD.length_m`.
11. THE Route_Card and THE Isolation_Diagnoser SHALL present street names as supplementary text and SHALL leave every distance, ROAD count, status count, and reachability value unchanged by the presence or absence of names.
12. WHERE the Road_Geometry_Asset is available, THE Browser_Application SHALL show up to two distinct OSM_Names of the roads incident to the selected origin and destination Intersections in the route selection summary.
13. IF a street name contains characters that are not valid text (control characters or markup; 10 Road_Graph_Source edge names contain such characters), THEN THE Browser_Application SHALL display the name as plain text with those characters removed.

### Requirement 11: Keep presentation assets separate from the audited graph

**User Story:** As a data steward, I want OpenStreetMap-derived data kept apart from the audited graph and clearly labelled, so that audited results stay trustworthy.

#### Acceptance Criteria

1. THE Browser_Application SHALL load the OSM_Presentation_Assets from files separate from `graph-compact.records.json` and `graph-compact.manifest.json`.
2. THE Browser_Application SHALL leave the Audited_Graph_Contract, the Verified_Graph record hash, the graph counts (20,896 Intersections, 477 FloodGauges, 46,401 ROADs, 477 FLOODS), and the graph validation result identical to the values before this feature.
3. THE Routing_Engine SHALL use only `ROAD.length_m` as routing cost, and THE Routing_Engine, Scenario_Controller, KPI_Panel, and Gauge_Chokepoint_Ranking SHALL not read the OSM_Presentation_Assets.
4. WHEN any user interface text displays OSM_Name, Matched_Geometry, or Detailed_Basemap content, THE Browser_Application SHALL show a visible provenance indicator that reads "OpenStreetMap-derived" for names and road shapes and shows the OSM_Attribution for basemap content.
5. THE Browser_Application SHALL display the OSM_Attribution in the map attribution control and in the About or data-provenance text of the application.
6. WHEN the Browser_Application loads an OSM_Presentation_Assets file, THE Browser_Application SHALL validate the file against its schema and SHALL ignore every entry that fails validation without ignoring valid entries.
7. IF an OSM_Presentation_Assets file fails its top-level schema check or manifest version check, THEN THE Browser_Application SHALL ignore the whole file and SHALL record the reason in diagnostic output.
8. THE Browser_Application SHALL keep the graph-ready state, routing controls, simulation controls, KPI_Panel, and gauge ranking available regardless of the state of the OSM_Presentation_Assets.
9. THE Map_View SHALL describe Matched_Geometry in the legend or map help text as OpenStreetMap-derived road shape, SHALL state that route and KPI distances are the audited endpoint distances and can be shorter than the drawn shape, and SHALL not describe the shape as surveyed.

### Requirement 12: Degrade gracefully and operate offline

**User Story:** As an emergency coordinator, I want the map to remain usable when map assets are missing or broken, so that routing and flood analysis never depend on the basemap.

#### Acceptance Criteria

1. IF the Overview_Asset is missing, unreadable, or invalid, THEN THE Map_View SHALL draw the simple basemap when available and otherwise a plain dark background, and SHALL show a non-blocking notice that the detailed basemap is unavailable.
2. IF the Road_Geometry_Asset is missing, unreadable, or invalid, THEN THE Map_View SHALL draw every ROAD as a straight line, SHALL omit Street_Labels from graph roads, and SHALL show a non-blocking notice that road geometry and street names are unavailable.
3. IF every OSM_Presentation_Assets file is unavailable, THEN THE Browser_Application SHALL behave as the application did before this feature, including all routing, simulation, KPI, and ranking behavior.
4. WHEN the production preview runs with no network access beyond the same origin, THE Browser_Application SHALL load and draw all OSM_Presentation_Assets from the same origin.
5. THE Browser_Application SHALL request no OpenStreetMap tile server, font server, or other third-party origin for map content.
6. WHEN an OSM_Presentation_Assets failure occurs, THE Browser_Application SHALL not raise an uncaught browser error.

### Requirement 13: Keep the enhanced map accessible

**User Story:** As a keyboard or screen-reader user, I want the names and map content available as text, so that I get the same information as a mouse user.

#### Acceptance Criteria

1. WHEN the map viewport or the Scenario changes, THE Browser_Application SHALL update the accessible map summary with the counts of visible submerged and frontier ROADs and the names of up to 10 distinct named roads with the most severe Road_Status in the viewport, ordered by severity and then by ascending OSM_Name.
2. WHEN a route is displayed or changes, THE Browser_Application SHALL announce the number of named street entries and the first and last street name through the accessible status region.
3. THE Map_View SHALL ensure that no label, road status, or basemap class is distinguishable by color alone, using text, shape, pattern, or position as an additional indicator.
4. WHEN a user navigates with a keyboard, THE Route_Card and THE Isolation_Diagnoser SHALL expose street names as text in reading order with visible focus on each focusable entry.
5. WHILE the user prefers reduced motion, THE Map_View SHALL apply chunk and label changes without fade or animation transitions.
6. THE Map_View SHALL draw label text at a font size of at least 11 CSS pixels.
7. THE Browser_Application SHALL pass the automated accessibility checks that applied before this feature with zero new violations on the map-ready page.

### Requirement 14: Verify matching, rendering, and assets with automated tests

**User Story:** As a release owner, I want automated tests for the new assets and map behavior, so that regressions are caught before a demo.

#### Acceptance Criteria

1. WHEN `npm run test` is executed, THE Project SHALL run property-based and unit tests for the Road_Geometry_Importer, the polyline codec, label collision handling, route street grouping, and asset validation, using bounded in-memory fixtures.
2. WHEN `npm run test:e2e` is executed against the production preview, THE Project SHALL verify that the Overview_Asset loads, at least one Detail_Chunk loads at zoom 15, graph ROADs draw along Matched_Geometry, at least one Street_Label is visible at zoom 16, and the OSM_Attribution is visible.
3. WHEN `npm run test:e2e` is executed with the Road_Geometry_Asset requests blocked, THE Project SHALL verify that the graph reaches the ready state, the map shows straight-line roads, a route is computed with unchanged distance, and no uncaught browser error occurs.
4. WHEN `npm run test:e2e` is executed with network access disabled except for the same origin, THE Project SHALL verify that all map content loads.
5. WHEN the performance spec runs, THE Project SHALL verify the p95 Warm_Interaction latency budget of 100 milliseconds and the 500 millisecond KPI update budget with the OSM_Presentation_Assets loaded.
6. WHEN the same route and Scenario are computed with and without the Road_Geometry_Asset loaded, THE Project SHALL verify that distance, ROAD count, status counts, and KPI values are identical.
7. IF any check in this requirement fails, THEN THE Release_Verification SHALL fail with the failing check name and diagnostic output.

## Correctness Properties for Property-Based Testing

These properties are required candidates for property-based tests over bounded generated fixtures. Fixtures use small synthetic OpenStreetMap way sets and small synthetic graphs, never the full Source_PBF.

1. **Endpoint fidelity:** For every generated ROAD and Road_Graph_Source edge set, every accepted Matched_Geometry SHALL start at the exact `fromId` Intersection coordinate and end at the exact `toId` Intersection coordinate, and an edge matching neither orientation SHALL be rejected.
2. **Orientation consistency:** For every generated ROAD whose joined edge runs from `toId` to `fromId`, the stored Matched_Geometry SHALL be the exact reverse of the edge points, and for an edge already in ROAD direction SHALL equal the edge points.
3. **Length independence:** For every generated ROAD and edge, `ROAD.length_m` SHALL be unchanged by the import, and the edge `length_m` SHALL not appear in any written file.
4. **Fallback totality:** For every generated ROAD set, every ROAD without a valid entry in the Road_Geometry_Asset SHALL be drawn as a straight line, and the set of drawn ROADs SHALL equal the set of ROADs in the graph.
5. **Determinism:** For every generated input, including shuffled `edges` order, running the Road_Geometry_Importer twice SHALL produce byte-identical output, and running the Basemap_Builder twice on the same generated PBF fixture SHALL produce byte-identical output.
6. **Join uniqueness:** For every generated ROAD set and edge set, the importer SHALL write one entry per ROAD when every ROAD key has exactly one edge, and SHALL fail the build when a ROAD has no edge, a key repeats, or an edge has no ROAD.
7. **Polyline codec round-trip:** For every generated integer polyline, decode(encode(x)) SHALL equal x, and encode(decode(e)) SHALL equal e for every valid encoded polyline e.
8. **Asset parse/print round-trip:** For every valid Road_Geometry_Asset chunk object, parsing the serialized chunk and serializing the result again SHALL produce the identical chunk.
9. **Invalid-entry isolation:** For every Road_Geometry_Asset chunk with a generated subset of invalid entries, the loader SHALL ignore exactly the invalid entries and SHALL accept every valid entry.
10. **Graph independence:** For every generated Scenario, route, and Road_Geometry_Asset state (loaded, partially loaded, absent), route distance, ROAD count, status counts, KPIs, and gauge ranking SHALL be equal.
11. **Draw-budget priority:** For every generated viewport ROAD set exceeding the draw budget, every drawn ROAD SHALL have priority greater than or equal to the priority of every omitted ROAD, and the drawn vertex count SHALL not exceed 120,000.
12. **Route name grouping conservation:** For every generated route with names, the sum of grouped entry lengths SHALL equal the route total `length_m`, the sum of grouped ROAD counts SHALL equal the route ROAD count, and concatenating the groups SHALL reproduce the route ROAD order.
13. **Label collision:** For every generated set of candidate labels, no two drawn labels SHALL have overlapping screen bounding boxes, and every omitted label SHALL overlap a drawn label of higher or equal priority.
14. **Multipolygon assembly:** For every generated multipolygon fixture with closed outer rings and inner rings, the assembled polygons SHALL have closed rings, SHALL contain every inner ring inside exactly one outer ring, and SHALL preserve the total vertex set of the member ways.

## Verification Scope

The implementation phase shall add the build scripts, the Asset_Verifier integration into `npm run verify:production`, the listed property-based and example-based tests, and the Playwright checks in Requirement 14. No change to `graph-compact.rl`, the Audited_Graph_Contract, the routing algorithms, or the KPI and ranking calculations is authorized by this document.
