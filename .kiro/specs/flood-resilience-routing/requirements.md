# Requirements Document

## Introduction

Flood Resilience & Disaster Response Routing is a production-quality browser application for emergency coordinators who need to understand flood-driven road disruption, compare route options, diagnose isolation, and prioritize flood-gauge chokepoints. The application shall run graph analysis in the browser from `graph-compact.rl` through RelateDB/WASM and shall present the result through a responsive dark emergency-operations interface with a Leaflet map.

This document defines the feature requirements only. Application code, build configuration, and implementation tasks are intentionally excluded from this phase.

## Pre-implementation Ground-Truth Audit

The following audit was completed before requirements were written against the workspace at `D:\Work\relateHackathon`:

- Relate CLI version: `Relate v1.5.0`.
- Installed npm package: `@relate/relate-wasm@1.5.0`.
- Existing npm setup: `package.json` contains only the RelateDB/WASM dependency; no build, typecheck, test, or browser-preview scripts exist yet.
- Existing workspace assets: `graph-compact.rl`, `graph.rl`, `road_graph.json`, and `north-carolina-261201.osm.pbf`; no application source directory exists.
- Existing MCP configuration points to `graph-compact.rl` in read-only mode.
- `@relate/relate-wasm@1.5.0` provides browser initialization, `RelateDb`, JSON wire envelopes, an exported `.wasm` asset, and trap classification. The package documentation states that bundlers may require an explicit `.wasm` URL.

### Verified graph inventory

The following values were read from `graph-compact.rl` through the configured read-only RelateDB connection:

| Entity | Verified result |
|---|---:|
| `Intersection` nodes | 20,896 |
| `FloodGauge` nodes | 477 |
| `ROAD` relationships | 46,401 |
| `FLOODS` relationships | 477 |
| Intersections linked by `FLOODS` | 441 |
| Distinct `Intersection.component_id` values | 150 |
| Intersections with `is_flooded=true` | 441 |
| Intersections with `is_lcc=true` | 17,955 |
| Intersection latitude range | 35.38776 to 35.77269 |
| Intersection longitude range | -82.70202 to -82.20822 |
| Intersection `id` range | 169,450,910 to 14,412,909,171 |
| Intersection `component_id` range | -1 to 148 |

### Verified graph schema

- `Intersection` properties: `id: Integer`, `lat: Float`, `lon: Float`, `component_id: Integer`, `is_flooded: Boolean`, `is_lcc: Boolean`, and `hwm_count: Integer`.
- `FloodGauge` properties: `hwm_id: Integer` and `affected_count: Integer`.
- `(:Intersection)-[:ROAD]->(:Intersection)` properties: `length_m: Float` and `status: String`.
- `(:FloodGauge)-[:FLOODS]->(:Intersection)` has no relationship properties.
- Every verified `Intersection` has all seven declared properties.
- Every verified `FloodGauge` has both declared properties.
- Every verified `ROAD` relationship has both declared properties.
- Verified `ROAD.status` values are `dry` (44,910), `frontier` (1,261), and `submerged` (230).
- Verified `ROAD.length_m` values range from 0.0 to 7,946.38 meters.
- Every verified `FloodGauge` has `affected_count=1`; `hwm_id` ranges from 1 to 884.
- Every verified `FloodGauge` has exactly one outgoing `FLOODS` relationship.

The audit is a release gate. Requirements that depend on graph labels, relationship types, properties, or counts shall use the names and types above. A loader or query that finds a different graph contract shall fail visibly rather than silently adapting to a different dataset.

## Glossary

- **Browser_Application**: The Flood Resilience & Disaster Response Routing application running in a supported desktop or mobile browser.
- **RelateDB_WASM**: The `@relate/relate-wasm@1.5.0` browser package and its WebAssembly graph engine.
- **Verified_Graph**: The read-only graph bundle at `graph-compact.rl` whose inventory and schema are recorded in the ground-truth audit.
- **Ground_Truth_Audit**: The pre-implementation record of package versions, workspace setup, graph inventory, graph labels, relationship types, properties, types, and measured values.
- **Graph_Data_Loader**: The client-side application component that initializes RelateDB_WASM, loads the Verified_Graph, validates the graph contract, and exposes read/query results to application features.
- **Map_View**: The Leaflet-based map presentation component for roads, intersections, gauges, selections, and flood overlays.
- **Scenario_Controller**: The component that converts preset or user-provided flood inputs into a deterministic Scenario overlay.
- **Disaster_Preset_Catalog**: The component that stores and presents named Disaster_Preset definitions.
- **Routing_Engine**: The component that calculates Baseline_Route and Flood_Safe_Route results from the Verified_Graph and active Scenario.
- **Isolation_Diagnoser**: The component that explains route disconnection and active-network fragmentation.
- **KPI_Panel**: The interface component that displays Live_KPI values and changes.
- **Emergency_UI**: The responsive, dark, keyboard-accessible application interface containing map, controls, route results, diagnoses, KPIs, and rankings.
- **Project**: The application package and its build, typecheck, test, and production-preview commands.
- **Release_Verification**: The automated verification suite for Project build, typecheck, graph validation, and Browser_Load_Smoke_Test checks.
- **Intersection**: A graph node labeled `Intersection` with the seven audited properties.
- **FloodGauge**: A graph node labeled `FloodGauge` with `hwm_id` and `affected_count` properties.
- **ROAD**: A directed graph relationship from one `Intersection` to another with `length_m` and `status` properties.
- **FLOODS**: A directed graph relationship from one `FloodGauge` to one `Intersection` without relationship properties.
- **Road_Status**: The verified `ROAD.status` value `dry`, `frontier`, or `submerged`.
- **Scenario**: A deterministic flood state composed of a disaster preset or user-controlled surge severity and the resulting simulated node and road classifications.
- **Disaster_Preset**: A named, selectable Scenario configuration supplied by the application.
- **Active_Intersection**: An Intersection that the active Scenario does not classify as flooded.
- **Baseline_Route**: The shortest available route by total `ROAD.length_m` without excluding roads according to simulated flood status.
- **Flood_Safe_Route**: The shortest route by total `ROAD.length_m` that excludes every `submerged` ROAD and reports any `frontier` ROAD used as exposed risk.
- **Isolation_Diagnosis**: A structured explanation of origin/destination reachability, active component membership, blocking road statuses, and nearby flooding evidence.
- **Fragmentation_Index**: `1 - (largest active connected-component size / active intersection count)`, with value `0` when the active intersection count is zero.
- **Live_KPI**: A scenario-derived metric rendered from the current in-memory state without a full page reload.
- **Gauge_Chokepoint_Ranking**: A deterministic ranking of all FloodGauge nodes by simulated network disruption near each gauge's linked Intersection.
- **Gauge_Impact_Key**: The descending tuple `(flooded road length in meters within one ROAD hop, flooded ROAD count within one ROAD hop, linked Intersection.hwm_count)` with ascending `hwm_id` as the final tie-breaker.
- **Reference_Device**: A desktop device with a current Chromium-based browser, four logical CPU cores, 8 GB RAM, and a 1440x900 viewport.
- **Browser_Load_Smoke_Test**: A production-preview browser test that verifies page load, WASM initialization, graph validation, map visibility, and absence of uncaught browser errors.

## Assumptions and Constraints

- `graph-compact.rl` remains the authoritative production dataset for this feature and is shipped as a same-origin browser asset or an equivalent verified bundle produced from that file.
- Browser graph access is client-side. The application does not require a graph server, Bolt connection, or remote query endpoint for core routing and simulation.
- The initial product supports one loaded graph session at a time. Multiple concurrent graph bundles, editing of the graph, and persistence of simulation mutations are out of scope.
- The application treats the audited graph as read-only. Simulation changes are overlays and do not write back to `graph-compact.rl`.
- A surge severity control uses a documented normalized range of 0 through 100. Disaster presets provide named values and additional scenario parameters; the design phase shall define the mapping from those parameters to graph classifications while preserving deterministic results.
- The application shall provide a documented keyboard-accessible alternative for every pointer-only map action, including selecting an origin, destination, or gauge.
- Routing distances are measured in meters from `ROAD.length_m`. The graph does not provide speed limits, travel times, elevation, or road names; the interface shall not present fabricated values for those fields.

## Requirements

### Requirement 1: Preserve the audited data contract

**User Story:** As a data steward, I want the implementation to prove that the application uses the audited package and graph contract, so that emergency decisions are based on the intended dataset.

#### Acceptance Criteria

1. WHILE application implementation is pending, THE Ground_Truth_Audit SHALL record Relate v1.5.0, `@relate/relate-wasm@1.5.0`, the current npm package inventory, the absence of existing build scripts, and the exact Verified_Graph inventory and schema.
2. THE Graph_Data_Loader SHALL use the audited labels `Intersection` and `FloodGauge`, the audited relationship types `ROAD` and `FLOODS`, and the audited property names and scalar types.
3. IF the loaded graph contract differs from the Ground_Truth_Audit in labels, relationship types, required properties, or expected entity counts, THEN THE Graph_Data_Loader SHALL block routing and simulation controls and SHALL display the contract mismatch details.

### Requirement 2: Load the graph in the browser

**User Story:** As an emergency coordinator, I want the graph to load in the browser, so that core analysis remains available without a graph server.

#### Acceptance Criteria

1. WHEN the Browser_Application starts from a production preview, THE Graph_Data_Loader SHALL initialize RelateDB_WASM and make the Verified_Graph queryable in the browser without a network graph endpoint.
2. WHEN RelateDB_WASM initialization succeeds, THE Graph_Data_Loader SHALL expose a ready state only after the graph bundle has loaded and the graph contract has passed validation.
3. IF graph bundle loading, WebAssembly initialization, or graph contract validation fails, THEN THE Browser_Application SHALL show a user-readable recovery message, preserve the failure reason in diagnostic output, and keep routing and simulation controls unavailable.
4. IF a RelateDB_WASM trap makes a database instance unusable, THEN THE Graph_Data_Loader SHALL replace the unusable instance or request a page reload before allowing another graph operation.

### Requirement 3: Render the verified graph at map scale

**User Story:** As an emergency coordinator, I want the road network and flood evidence on a map, so that geographic impact is understandable during an incident.

#### Acceptance Criteria

1. WHEN graph loading completes, THE Map_View SHALL render Leaflet map content using Intersection coordinates, ROAD geometry approximated from relationship endpoints, FloodGauge locations derived from linked Intersections, and the audited latitude/longitude bounds.
2. WHEN the map viewport changes, THE Map_View SHALL update visible roads, intersections, and gauge markers without reloading the page.
3. WHILE the Reference_Device displays the production dataset, THE Map_View SHALL keep p95 viewport interaction-to-render latency at or below 100 milliseconds after initial layer preparation.
4. WHEN the Browser_Load_Smoke_Test reaches the map-ready state, THE Map_View SHALL display a visible map, a legend for dry/frontier/submerged states, and a control surface for origin and destination selection.
5. IF a graph entity lacks a coordinate required for map rendering, THEN THE Map_View SHALL omit the invalid entity from the affected layer and SHALL report the omission count without preventing valid entities from rendering.

### Requirement 4: Simulate interactive flood surge

**User Story:** As an emergency coordinator, I want to adjust flood severity interactively, so that route resilience can be evaluated before conditions change.

#### Acceptance Criteria

1. WHEN a user changes surge severity within the range 0 through 100, THE Scenario_Controller SHALL recompute the Scenario overlay and SHALL update affected map layers and Live_KPI values without a page reload.
2. WHEN a user selects a Disaster_Preset, THE Scenario_Controller SHALL apply the preset's documented severity and parameters, identify the active preset, and update the Scenario summary.
3. WHEN the surge severity is 0, THE Scenario_Controller SHALL classify every audited ROAD as `dry` for the Scenario overlay and SHALL classify every audited Intersection as active unless a preset explicitly documents a different baseline condition.
4. IF a user supplies a surge severity outside the range 0 through 100, THEN THE Scenario_Controller SHALL reject the value, preserve the last valid Scenario, and display the accepted range.
5. WHEN the same Scenario input is applied repeatedly to the same Verified_Graph, THE Scenario_Controller SHALL produce identical node classifications, road classifications, Live_KPI values, and route results.
6. WHILE surge severity increases without a preset change, THE Scenario_Controller SHALL preserve every previously flooded Intersection and every previously `submerged` ROAD as flooded or `submerged`, respectively.

### Requirement 5: Provide disaster presets

**User Story:** As an incident commander, I want ready-made disaster scenarios, so that common response conditions can be assessed without manual calibration.

#### Acceptance Criteria

1. WHEN a user opens the Disaster_Preset selector, THE Disaster_Preset_Catalog SHALL provide at least four named presets: `Clear Conditions`, `Flash Flood`, `Major Flood`, and `Hurricane Evacuation`.
2. WHEN a user selects a Disaster_Preset, THE Disaster_Preset_Catalog SHALL show the preset name, severity, and every parameter that changes route or flood classification.
3. WHEN a user selects `Clear Conditions`, THE Scenario_Controller SHALL restore the zero-severity Scenario and SHALL clear Scenario-only route and isolation annotations.
4. WHEN a user changes a Scenario after selecting a Disaster_Preset, THE Disaster_Preset_Catalog SHALL identify the active configuration as `Custom` and SHALL preserve the selected preset as a reset option.

### Requirement 6: Compare baseline and flood-safe routes

**User Story:** As an emergency coordinator, I want baseline and flood-safe route alternatives, so that a response plan exposes both the shortest normal path and a resilient path.

#### Acceptance Criteria

1. WHEN a valid origin and destination are selected and a path exists, THE Routing_Engine SHALL display a Baseline_Route and a Flood_Safe_Route when both routes exist.
2. WHEN the Routing_Engine displays a route, THE Routing_Engine SHALL report total distance in meters, ROAD count, ROAD status counts, and the selected origin and destination identifiers.
3. THE Routing_Engine SHALL compute the Baseline_Route by total `ROAD.length_m` without excluding simulated flood statuses.
4. THE Routing_Engine SHALL compute the Flood_Safe_Route by total `ROAD.length_m` while excluding every simulated `submerged` ROAD and SHALL identify every simulated `frontier` ROAD included in the route.
5. IF no path exists for a requested route type, THEN THE Routing_Engine SHALL display an explicit no-route result and SHALL provide the Isolation_Diagnosis instead of displaying a partial path.
6. WHEN a user changes the Scenario, THE Routing_Engine SHALL invalidate route results derived from the previous Scenario and SHALL recompute visible routes from the current Scenario before displaying route metrics.

### Requirement 7: Diagnose isolation and fragmentation

**User Story:** As an emergency coordinator, I want to know why an area is isolated, so that response teams can identify blocked crossings and remaining access.

#### Acceptance Criteria

1. WHEN a Flood_Safe_Route does not exist, THE Isolation_Diagnoser SHALL report origin reachability, destination reachability, active component identifiers, and the count of active Intersections reachable from the origin.
2. WHEN an origin and destination belong to different active components, THE Isolation_Diagnoser SHALL identify the component boundary and SHALL list the nearest blocking ROAD statuses available from the origin-side frontier.
3. WHEN the Scenario changes, THE Isolation_Diagnoser SHALL update the diagnosis and SHALL identify the Scenario revision used to calculate the diagnosis.
4. WHEN the active Scenario has zero flooded Intersections, THE Isolation_Diagnoser SHALL report zero flood-induced isolated Intersections and SHALL preserve the verified graph component summary.

### Requirement 8: Show live fragmentation KPIs

**User Story:** As an incident commander, I want live network health metrics, so that the response team can see how flooding changes connectivity.

#### Acceptance Criteria

1. WHEN the Browser_Application enters the map-ready state, THE KPI_Panel SHALL display total Intersections, flooded Intersections, active Intersections, active component count, largest active component size, Fragmentation_Index, flooded ROAD count, and flooded ROAD length in meters.
2. WHEN a Scenario changes, THE KPI_Panel SHALL update every Scenario-derived Live_KPI within 500 milliseconds on the Reference_Device.
3. THE KPI_Panel SHALL calculate Fragmentation_Index as `1 - (largest active connected-component size / active intersection count)` and SHALL use value `0` when active intersection count is zero.
4. WHEN a Live_KPI changes, THE KPI_Panel SHALL show the current value, the prior value, and a direction indicator for metrics with a meaningful increase or decrease.
5. IF a Live_KPI cannot be calculated from the current graph state, THEN THE KPI_Panel SHALL display an unavailable state with a reason and SHALL not display a fabricated numeric value.

### Requirement 9: Rank flood-gauge chokepoints

**User Story:** As an incident commander, I want flood gauges ranked by network impact, so that field attention can focus on the most consequential chokepoints.

#### Acceptance Criteria

1. WHEN the Verified_Graph is ready, THE Gauge_Chokepoint_Ranking SHALL include all 477 audited FloodGauge nodes and SHALL display `hwm_id`, linked Intersection identifier, `affected_count`, and the current Gauge_Impact_Key fields.
2. WHEN a Scenario is active, THE Gauge_Chokepoint_Ranking SHALL order gauges by the Gauge_Impact_Key using simulated ROAD impact within one ROAD hop of each gauge's linked Intersection and ascending `hwm_id` for complete ties.
3. WHEN a Scenario changes, THE Gauge_Chokepoint_Ranking SHALL recompute impacted road length, impacted ROAD count, and rank without a page reload.
4. WHEN all gauges have equal Scenario impact, THE Gauge_Chokepoint_Ranking SHALL order gauges by ascending `hwm_id`.
5. THE Gauge_Chokepoint_Ranking SHALL present the audited `affected_count` value as source data and SHALL not treat `affected_count=1` as a complete network-impact score.

### Requirement 10: Provide an emergency-operations interface

**User Story:** As an emergency coordinator, I want a clear and accessible operations interface, so that critical information remains usable during a high-pressure response.

#### Acceptance Criteria

1. WHEN the Browser_Application is displayed at a viewport width from 320 through 2,560 CSS pixels, THE Emergency_UI SHALL keep the map, scenario controls, route comparison, isolation diagnosis, Live_KPI panel, and gauge ranking accessible without horizontal page scrolling.
2. THE Emergency_UI SHALL use a dark emergency-operations visual theme with distinguishable colors for dry, frontier, submerged, selected, warning, and error states.
3. WHEN a user navigates with a keyboard, THE Emergency_UI SHALL expose visible focus, logical focus order, accessible names, and keyboard operation for scenario controls, route controls, preset selection, result panels, and non-map equivalents of map selection.
4. WHEN a user changes a scenario or route selection, THE Emergency_UI SHALL announce the updated Scenario status, route availability, and critical error state through an accessible status region.
5. IF a color distinction is insufficient for a status, THEN THE Emergency_UI SHALL provide a text label, icon, pattern, or other non-color indicator alongside the color.

### Requirement 11: Verify production build and browser loading

**User Story:** As a release owner, I want automated build and browser-load checks, so that deployment does not ship a broken map or graph runtime.

#### Acceptance Criteria

1. WHEN `npm run build` is executed after implementation, THE Project SHALL complete with exit code 0 and SHALL emit the production browser assets.
2. WHEN `npm run typecheck` is executed after implementation, THE Project SHALL complete with exit code 0 without suppressing application type errors through a blanket compiler bypass.
3. WHEN the Browser_Load_Smoke_Test opens the production preview, THE Browser_Application SHALL reach the graph-ready state, show the Leaflet map, and report zero uncaught browser errors.
4. WHEN the Browser_Load_Smoke_Test runs the graph validation query, THE Graph_Data_Loader SHALL report 20,896 Intersections, 477 FloodGauges, 46,401 ROAD relationships, and 477 FLOODS relationships.
5. WHEN the Browser_Load_Smoke_Test selects a disaster preset, changes surge severity, and selects valid route endpoints, THE Browser_Application SHALL update at least one Live_KPI and SHALL display route results or an Isolation_Diagnosis within 2 seconds on the Reference_Device.
6. IF any production build, typecheck, graph validation, or Browser_Load_Smoke_Test check fails, THEN THE Release_Verification SHALL fail with the failing check name and diagnostic output.

## Correctness Properties for Property-Based Testing

The following properties are required candidates for property-based tests over generated graph fixtures and generated valid Scenario inputs. Each property complements example-based browser and integration tests; property-based tests must use bounded in-memory fixtures rather than repeatedly loading the full production bundle.

1. **Scenario determinism:** For every valid Verified_Graph fixture and every valid Scenario input, applying the same Scenario twice SHALL produce equal node classifications, equal ROAD classifications, equal Live_KPI values, equal Gauge_Chokepoint_Ranking order, and equal route results.
2. **Severity monotonicity:** For every valid graph fixture and two otherwise identical Scenario inputs where severity A is less than or equal to severity B, the flooded Intersection set at A SHALL be a subset of the flooded Intersection set at B, and the `submerged` ROAD set at A SHALL be a subset of the `submerged` ROAD set at B.
3. **Flood-safe route invariant:** For every returned Flood_Safe_Route, every route ROAD SHALL have a simulated status other than `submerged`, and the reported total distance SHALL equal the sum of the route ROAD `length_m` values within the chosen numeric tolerance.
4. **Route metric conservation:** For every returned route, the reported ROAD count SHALL equal the number of route ROAD relationships, the status counts SHALL sum to the ROAD count, and the reported distance SHALL equal the sum of route ROAD lengths within the chosen numeric tolerance.
5. **Component conservation:** For every Scenario, the sum of active connected-component sizes plus flooded Intersection count SHALL equal the total Intersection count in the fixture. The Fragmentation_Index SHALL remain within the inclusive range 0 through 1.
6. **Ranking determinism and ordering:** For every permutation of the same gauge-impact records, Gauge_Chokepoint_Ranking SHALL return the same order, and every adjacent pair SHALL satisfy descending Gauge_Impact_Key order with ascending `hwm_id` for complete ties.
7. **Preset reset idempotence:** For every valid Scenario, selecting `Clear Conditions` after the Scenario SHALL produce the same state as selecting `Clear Conditions` from a fresh graph session. Selecting `Clear Conditions` repeatedly SHALL produce no additional state changes.
8. **Invalid-input preservation:** For every valid Scenario state and every generated surge severity outside 0 through 100, rejecting the invalid input SHALL leave node classifications, road classifications, Live_KPI values, rankings, and route results equal to the pre-input state.
9. **Graph contract validation:** For every generated graph fixture that changes a required label, relationship type, property name, property type, or audited entity count, Graph_Data_Loader validation SHALL return a contract mismatch and SHALL not return the graph-ready state.

## Verification Scope

The implementation phase shall add automated checks for the listed correctness properties, unit and integration coverage for graph loading and routing, and the Browser_Load_Smoke_Test. The implementation phase shall also establish the `npm run build` and `npm run typecheck` commands required by Requirement 11. No application implementation is authorized by this requirements document.
