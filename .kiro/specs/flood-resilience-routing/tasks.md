# Implementation Plan: Flood Resilience & Disaster Response Routing

## Overview

Build the complete client-side React/TypeScript/Vite application described by `requirements.md` and `design.md`. The implementation must preserve `graph-compact.rl` as the audited source, generate a verified browser asset, hydrate it through `@relate/relate-wasm@1.5.0`, validate the exact graph contract, run deterministic pure analysis over typed indexes, project the result through an imperative Leaflet adapter, and expose the workflow through a responsive accessible emergency-operations UI.

Implementation language is TypeScript. Tasks are ordered so the build and asset pipeline exist before runtime data loading, pure analysis exists before UI wiring, and automated verification is in place before release gates.

## Tasks

- [x] 1. Establish the Vite, TypeScript, test, and browser-preview foundation
  - [x] 1.1 Update `package.json` and `package-lock.json` with the React, React DOM, Leaflet, Vite, TypeScript, `fast-check`, Playwright, and test-runner dependencies required by the design; add `dev`, `build`, `typecheck`, `test`, `test:e2e`, `verify:graph`, and production-preview scripts without removing `@relate/relate-wasm@1.5.0`.
    - Keep the existing RelateDB/WASM version pinned to the audited 1.5.0 package line.
    - _Requirements: 11.1, 11.2_
  - [x] 1.2 Create `tsconfig.json`, `tsconfig.node.json`, `vite.config.ts`, `playwright.config.ts`, and test-runner configuration with strict application typechecking, browser asset handling, test discovery, and a production-preview command.
    - Do not use a blanket `skipLibCheck` or compiler bypass to suppress application errors.
    - Configure the `.wasm` URL import and static `public/` assets for production output.
    - _Requirements: 2.1, 11.1, 11.2, 11.3_
  - [x] 1.3 Create `index.html`, `src/main.tsx`, `src/styles/tokens.css`, and `src/styles/emergency.css` with a minimal mount point, dark emergency theme tokens, responsive layout primitives, and base focus styles.
    - Keep the first page shell renderable before graph loading completes so boot and error states have a stable host.
    - _Requirements: 10.1, 10.2, 10.3_

- [x] 2. Prepare and verify the audited graph browser asset
  - [x] 2.1 Implement `scripts/exportVerifiedGraph.ts` to read `graph-compact.rl` through Relate CLI v1.5.0 in read-only mode and emit `public/graph-compact.records.json` plus `public/graph-compact.manifest.json`.
    - Export exactly the audited Intersection, FloodGauge, ROAD, and FLOODS record shapes, including ROAD endpoint IDs and stable ordinals.
    - Use parameterized or fixed audited queries, reject unexpected labels/types/properties/statuses, validate safe integers, finite coordinates, non-negative lengths, endpoint validity, and one-to-one FLOODS links.
    - Include source SHA-256, Relate version, package version, schema version, audited counts, coordinate bounds, and record counts in the manifest.
    - _Requirements: 1.1, 1.2, 1.3, 11.4_
  - [x] 2.2 Implement `scripts/verifyGraphAsset.ts` to validate the generated manifest and record streams against the complete audited contract before build.
    - Report the failing check name and safe diagnostic details; fail visibly instead of adapting to a different graph.
    - _Requirements: 1.3, 11.4, 11.6_
  - [ ]* 2.3 Add `tests/integration/verifiedGraphSource.test.ts` for source export and asset verification against `graph-compact.rl`.
    - Assert the audited counts, coordinate bounds, property presence, allowed ROAD statuses, and one-to-one FLOODS links.
    - _Requirements: 1.1, 1.3, 11.4_

- [x] 3. Define typed graph data, contract constants, and index construction
  - [x] 3.1 Create `src/data/graphTypes.ts`, `src/data/graphAssetTypes.ts`, and `src/data/graphContract.ts` with the audited Intersection, FloodGauge, ROAD, FLOODS, manifest, inventory, and mismatch types.
    - Encode the exact labels, relationship types, property types, counts, statuses, coordinate bounds, and component summary as versioned constants.
    - Exclude unsupported road names, speed limits, travel time, elevation, and geometry fields.
    - _Requirements: 1.2, 1.3, 3.1_
  - [x] 3.2 Create `src/data/graphSnapshot.ts`, `src/data/graphIndexes.ts`, and `src/data/spatialGrid.ts` to build immutable typed snapshots, adjacency indexes, incident-road indexes, gauge links, and deterministic spatial buckets.
    - Validate safe IDs, finite coordinates, non-negative lengths, known statuses, valid relationship endpoints, and duplicate/parallel ROAD ordinals.
    - Track invalid-coordinate omissions separately for map projection while retaining valid graph records for analysis.
    - _Requirements: 3.1, 3.5, 6.3, 9.1_
  - [ ]* 3.3 Add `tests/unit/graphIndexes.test.ts` covering index construction, parallel edges, spatial candidate lookup, invalid-coordinate warnings, and exact contract constants.
    - _Requirements: 1.2, 3.5_
  - [ ]* 3.4 Add the property test for contract mutation rejection in `tests/property/contractValidation.property.test.ts`.
    - **Property 10: Contract mutation rejection**
    - Generate mutations to labels, relationship types, required property names/types, and audited entity counts; assert validation returns the changed mismatch and never produces a graph-ready session.
    - **Validates: Requirements 1.2, 1.3**

- [x] 4. Implement RelateDB/WASM loading, hydration, and contract validation
  - [x] 4.1 Create `src/data/graphAssetSource.ts` to fetch and parse the same-origin manifest and record asset with abort support and provenance checks.
    - Convert fetch, JSON, hash, schema, and manifest failures into typed `GRAPH_ASSET_*` errors without exposing partial records.
    - _Requirements: 2.1, 2.3, 11.4_
  - [x] 4.2 Create `src/data/wireEnvelope.ts`, `src/data/relateDbAdapter.ts`, and `src/data/graphQueryError.ts` to initialize the Vite WASM URL, hydrate a fresh `RelateDb`, execute parameterized JSON-wire queries, parse envelopes, and dispose safely.
    - Keep the database handle private, use bounded/batched `UNWIND` hydration, never interpolate data values into Cypher, and classify unusable instances with `isWasmTrap`.
    - After a trap, discard the handle and expose reload/fresh-instance recovery; never reuse the trapped instance.
    - _Requirements: 2.1, 2.2, 2.3, 2.4_
  - [x] 4.3 Create `src/data/contractValidator.ts` to run bounded validation queries and compare labels, relationship types, property names/types, relationship-property rules, known statuses, coordinate bounds, endpoint validity, and audited counts.
    - Return individual `ContractMismatch` entries with expected value, actual value, path, and user-safe message.
    - _Requirements: 1.2, 1.3, 2.2, 11.4_
  - [x] 4.4 Create `src/data/graphLoader.ts` implementing `GraphDataLoader.loadAndValidate()` and `src/data/validatedGraphSession.ts` for the monotonic booting, hydrating, validating, ready, and error lifecycle.
    - Dispatch readiness only after hydration, contract validation, snapshot creation, and index construction succeed; clear all partially loaded state on failure.
    - _Requirements: 1.3, 2.2, 2.3, 2.4_
  - [ ]* 4.5 Add `tests/unit/wireEnvelope.test.ts`, `tests/unit/graphAssetSource.test.ts`, and `tests/integration/relateDbAdapter.test.ts`.
    - Cover wire errors, parameter JSON serialization, `RETURN 1`, bounded fixture hydration, disposal, manifest failures, and a controlled WASM trap seam.
    - _Requirements: 2.1, 2.3, 2.4, 11.4_

- [x] 5. Implement deterministic scenario inputs, presets, and overlays
  - [x] 5.1 Create `src/scenario/scenarioTypes.ts`, `src/scenario/presetCatalog.ts`, and `src/scenario/classifyScenario.ts`.
    - Implement the four required presets and their documented severity, node intensity, and road intensity values.
    - Implement zero-severity all-active/all-dry behavior, clamped deterministic node and road exposure thresholds, dry/frontier/submerged transitions, and monotonic classifications.
    - Ensure overlay maps and sorted ID lists are immutable and carry the scenario revision and original input.
    - _Requirements: 4.1, 4.2, 4.3, 4.5, 4.6, 5.1, 5.2, 5.3_
  - [x] 5.2 Create `src/scenario/scenarioController.ts` with range validation, preset selection, Custom-state transitions, Clear Conditions reset behavior, and last-valid-state preservation.
    - Reject non-finite or out-of-range severity values with `INVALID_SCENARIO_INPUT` and retain all prior scenario-derived results.
    - _Requirements: 4.2, 4.4, 5.3, 5.4_
  - [ ]* 5.3 Add unit tests in `tests/unit/scenarioController.test.ts` for preset metadata, threshold boundaries, Custom transitions, zero reset, and invalid input handling.
    - _Requirements: 4.2, 4.3, 4.4, 5.1, 5.2, 5.3, 5.4_
  - [ ]* 5.4 Add the property test for scenario determinism in `tests/property/scenarioDeterminism.property.test.ts`.
    - **Property 1: Scenario determinism**
    - Apply identical scenarios twice to generated bounded fixtures and compare node states, road states, KPIs, gauge order, and route inputs/results.
    - **Validates: Requirements 4.5**
  - [ ]* 5.5 Add the property test for severity monotonicity in `tests/property/severityMonotonicity.property.test.ts`.
    - **Property 2: Severity monotonicity**
    - For ordered severities with unchanged parameters, assert flooded-node and submerged-road sets only grow.
    - **Validates: Requirements 4.6**
  - [ ]* 5.6 Add the property test for the zero-severity boundary in `tests/property/zeroSeverity.property.test.ts`.
    - **Property 3: Zero-severity reset boundary**
    - Assert every node is active and every road is dry for zero severity unless an explicitly documented non-zero baseline exception is represented by the fixture.
    - **Validates: Requirements 4.3**
  - [ ]* 5.7 Add the property test for Clear Conditions idempotence in `tests/property/clearConditions.property.test.ts`.
    - **Property 8: Clear Conditions reset idempotence**
    - Compare reset-from-prior and reset-from-fresh states and assert repeated Clear Conditions produces no additional state changes.
    - **Validates: Requirements 5.3**
  - [ ]* 5.8 Add the property test for invalid-input preservation in `tests/property/invalidScenarioInput.property.test.ts`.
    - **Property 9: Invalid-input preservation**
    - Generate finite and non-finite severities outside `[0, 100]`; assert scenario, KPI, ranking, and route state remain equal to the pre-input state.
    - **Validates: Requirements 4.4**

- [x] 6. Implement route search and route metrics
  - [x] 6.1 Create `src/analysis/priorityQueue.ts` and `src/analysis/shortestPath.ts` with deterministic directed Dijkstra search.
    - Use `ROAD.length_m` only, support zero-length edges and parallel roads, and tie-break by distance, edge count, stable ordinal path key, and node ID.
    - Implement baseline candidate filtering and flood-safe exclusion of simulated submerged roads.
    - _Requirements: 6.3, 6.4_
  - [x] 6.2 Create `src/analysis/routeMetrics.ts` and `src/analysis/routingEngine.ts` to reconstruct complete paths, calculate distance/count/status metrics, identify frontier ordinals, validate endpoints, attach scenario revisions, and return explicit no-route results.
    - Never return a partial path; invalidate prior route cache entries when the scenario revision changes.
    - _Requirements: 6.1, 6.2, 6.4, 6.5, 6.6_
  - [ ]* 6.3 Add unit tests in `tests/unit/shortestPath.test.ts` and `tests/unit/routeMetrics.test.ts` for equal-cost paths, zero-length edges, cycles, parallel edges, no routes, endpoint errors, and metric formatting.
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5_
  - [ ]* 6.4 Add the property test for flood-safe route and metric conservation in `tests/property/floodSafeRoute.property.test.ts`.
    - **Property 4: Flood-safe route and metric conservation**
    - Assert no safe route contains a submerged road, frontier ordinals match the path, counts conserve, and distance equals the road-length sum within tolerance.
    - **Validates: Requirements 6.2, 6.4**
  - [ ]* 6.5 Add the property test for baseline shortest-path semantics in `tests/property/baselineRoute.property.test.ts`.
    - **Property 5: Baseline shortest-path semantics**
    - Compare the production route to a simple reference search that permits all simulated road statuses.
    - **Validates: Requirements 6.3**

- [x] 7. Implement connectivity, isolation diagnosis, KPIs, and gauge ranking
  - [x] 7.1 Create `src/analysis/connectedComponents.ts` and `src/analysis/isolationDiagnosis.ts`.
    - Compute weak active components over active intersections/non-submerged roads, directed origin and reverse destination reachability, stable minimum-ID component labels, origin-side blocking frontier ordering, and verified component summary.
    - Return scenario revision, reachability, component IDs, reachable count, blocking statuses, and flooded-isolated count for no-safe-route cases.
    - _Requirements: 7.1, 7.2, 7.3, 7.4_
  - [x] 7.2 Create `src/analysis/fragmentationKpis.ts` with Live_KPI derivation and prior/current/direction view models.
    - Calculate total, flooded, active, component, largest-component, fragmentation, flooded-road count, and flooded-road length values; use fragmentation `0` for zero active intersections and clamp valid values to `[0, 1]`.
    - Return unavailable state with a reason for uncomputable metrics instead of fabricated numbers.
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5_
  - [x] 7.3 Create `src/analysis/gaugeRanking.ts` to compute all 477 gauge rows from one-hop incident ROAD impact.
    - Count only simulated submerged roads for impact, sum their lengths, preserve audited `affected_count`, include linked Intersection `hwm_count`, and sort by descending impact tuple then ascending `hwm_id`.
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5_
  - [ ]* 7.4 Add unit tests in `tests/unit/connectivity.test.ts`, `tests/unit/fragmentationKpis.test.ts`, and `tests/unit/gaugeRanking.test.ts` for directed versus weak connectivity, zero active nodes, KPI directions, complete ties, source-data separation, and all-gauge coverage.
    - _Requirements: 7.1, 7.2, 7.4, 8.1, 8.3, 9.1, 9.2, 9.4, 9.5_
  - [ ]* 7.5 Add the property test for component and fragmentation conservation in `tests/property/componentConservation.property.test.ts`.
    - **Property 6: Active component and fragmentation conservation**
    - Assert active component sizes plus flooded intersections equal total intersections, component sizes sum to active intersections, and fragmentation follows the defined formula and bounds.
    - **Validates: Requirements 7.4, 8.3**
  - [ ]* 7.6 Add the property test for ranking ordering and tie-breaking in `tests/property/gaugeRankingOrdering.property.test.ts`.
    - **Property 7: Gauge ranking ordering and tie-breaking**
    - Permute identical generated impact records and assert deterministic descending impact ordering with ascending `hwm_id` for complete ties.
    - **Validates: Requirements 9.2, 9.4**
  - [ ]* 7.7 Add the property test for gauge source-data separation in `tests/property/gaugeSourceData.property.test.ts`.
    - **Property 12: Gauge source-data separation**
    - Generate rows where `affected_count` differs from simulated impact and assert ranking uses impact while preserving the source count unchanged.
    - **Validates: Requirements 9.5**
  - [ ]* 7.8 Add the property test for isolation diagnosis reference behavior in `tests/property/isolationDiagnosis.property.test.ts`.
    - **Property 13: Isolation diagnosis reference behavior**
    - Compare reachability, component IDs, reachable count, and ordered blocking frontier with a simple reference traversal when no flood-safe route exists.
    - **Validates: Requirements 6.5, 7.1, 7.2**

- [x] 8. Wire analysis coordination and application state transitions
  - [x] 8.1 Create `src/analysis/analysisCoordinator.ts` with scenario revision/request-token handling, synchronous analysis execution behind an async-compatible interface, stale-result rejection, and optional worker seam.
    - Keep the last valid result visible with a stale marker while new analysis runs; accept results only when both revision and request token match.
    - _Requirements: 4.1, 6.6, 7.3, 8.2, 9.3_
  - [x] 8.2 Create `src/app/appState.ts`, `src/app/appReducer.ts`, `src/app/selectors.ts`, and `src/app/announcements.ts`.
    - Implement booting/hydrating/validating/ready/analysis/error phases, graph failure containment, endpoint actions, preset/scenario actions, atomic previous/current KPI updates, route/diagnosis updates, and accessible status messages.
    - Disable graph-dependent controls until `GRAPH_READY` and preserve error diagnostics.
    - _Requirements: 2.2, 2.3, 4.1, 5.4, 6.6, 8.4, 10.4_
  - [ ]* 8.3 Add `tests/unit/appReducer.test.ts` and `tests/unit/analysisCoordinator.test.ts` for phase transitions, stale-result rejection, scenario revisions, prior-result retention, route invalidation, and announcements.
    - _Requirements: 2.2, 2.3, 6.6, 7.3, 8.2, 10.4_

- [x] 9. Implement the Leaflet map adapter and map selection model
  - [x] 9.1 Create `src/map/viewportIndex.ts`, `src/map/mapLayers.ts`, and `src/map/mapSelection.ts` for deterministic viewport candidate lookup, coordinate omission tracking, nearest entity selection, route overlays, and non-color status cues.
    - Support valid endpoint polylines only, separate dry/frontier/submerged/selection panes, and preserve all non-map selection data in accessible structures.
    - _Requirements: 3.1, 3.5, 10.5_
  - [x] 9.2 Create `src/map/leafletController.ts` and `src/map/MapView.tsx` to mount one Leaflet instance, fit audited bounds, use Canvas/panes, schedule viewport updates on move/zoom, and apply scenario/restyle updates imperatively.
    - Render roads from endpoint coordinates, intersections and gauges from indexed coordinates, route polylines, legend, warnings, and selection highlights without one React element per road.
    - Record warm render and viewport interaction timing marks for release verification.
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5_
  - [ ]* 9.3 Add `tests/unit/mapProjection.test.ts` and `tests/property/invalidCoordinateIsolation.property.test.ts`.
    - **Property 11: Invalid-coordinate isolation**
    - Assert invalid entities are omitted and counted while every valid entity remains renderable; cover viewport candidate selection and route projection examples.
    - **Validates: Requirement 3.5**

- [x] 10. Build the emergency-operations UI shell and feature panels
  - [x] 10.1 Create `src/ui/EmergencyLayout.tsx`, `src/ui/MetricCard.tsx`, `src/ui/AccessibleSelect.tsx`, and `src/ui/StatusRegion.tsx`.
    - Provide the responsive grid/layout, reusable labels and status badges, focusable controls, live-region announcements, error presentation, and no-horizontal-scroll behavior from 320 through 2,560 CSS pixels.
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5_
  - [x] 10.2 Create `src/features/graph/GraphStatusPanel.tsx` to display boot progress, graph-ready audited counts, mismatch details, recovery actions, and coordinate omission warnings.
    - Keep routing, scenario, and selection controls unavailable for all non-ready phases.
    - _Requirements: 1.3, 2.2, 2.3, 3.5, 11.4, 11.6_
  - [x] 10.3 Create `src/features/scenario/ScenarioControls.tsx` and wire preset selection, severity input, parameter summaries, active Custom state, accepted-range errors, and scenario status announcements.
    - Show all classification-changing preset parameters and preserve the selected preset as a reset option after customization.
    - _Requirements: 4.1, 4.2, 4.4, 5.1, 5.2, 5.4, 10.4_
  - [x] 10.4 Create `src/features/routes/RouteComparison.tsx` with keyboard-accessible origin/destination selectors, baseline/flood-safe route cards, route metrics, frontier risk labels, explicit no-route states, and diagnosis linkage.
    - Display only audited identifiers and meters; never display fabricated road names or travel times.
    - _Requirements: 6.1, 6.2, 6.4, 6.5, 10.3, 10.5_
  - [x] 10.5 Create `src/features/diagnosis/IsolationDiagnosisPanel.tsx`, `src/features/kpis/KpiPanel.tsx`, and `src/features/gauges/GaugeRankingPanel.tsx`.
    - Render diagnosis reachability/components/blocking roads/revision, all required KPI values with prior/direction indicators or unavailable reasons, and all gauge source and simulated impact fields in deterministic rank order.
    - _Requirements: 7.1, 7.2, 7.3, 8.1, 8.3, 8.4, 8.5, 9.1, 9.2, 9.5_
  - [x] 10.6 Complete `src/app/App.tsx` and `src/main.tsx` wiring for loader startup, reducer dispatch, analysis coordinator, map adapter, scenario controls, route selection, KPI/ranking/diagnosis selectors, and error recovery.
    - Ensure the application reaches graph-ready only after the loader contract passes and recomputes all visible analysis from the current scenario revision.
    - _Requirements: 2.1, 2.2, 4.1, 6.6, 8.2, 9.3, 11.3_
  - [ ]* 10.7 Add `tests/unit/uiViewModels.test.tsx` for panel formatting, unavailable KPI states, route/no-route rendering, active preset/Custom labels, and status announcements.
    - _Requirements: 5.2, 6.2, 6.5, 8.4, 8.5, 9.1, 10.4, 10.5_

- [x] 11. Complete keyboard accessibility and non-map interaction equivalents
  - [x] 11.1 Update `src/features/routes/RouteComparison.tsx`, `src/features/gauges/GaugeRankingPanel.tsx`, `src/map/MapView.tsx`, and `src/ui/AccessibleSelect.tsx` so every pointer-only map action has a keyboard-accessible equivalent.
    - Provide labeled origin/destination comboboxes with audited IDs/coordinates, focusable gauge rows that select and pan, keyboard-operable scenario controls, visible focus, logical tab order, and stable accessible names.
    - _Requirements: 3.4, 10.3, 10.5_
  - [x] 11.2 Update `src/styles/emergency.css` and `src/ui/StatusRegion.tsx` with non-color status cues, contrast-safe state styles, live announcements for scenario/route/error changes, and responsive layouts without horizontal overflow.
    - Include text/icon/pattern indicators for dry, frontier, submerged, selected, warning, and error states.
    - _Requirements: 10.1, 10.2, 10.4, 10.5_
  - [ ]* 11.3 Add `tests/browser/accessibility.spec.ts` covering keyboard traversal, visible focus, accessible names, live-region announcements, non-map selection, viewport widths, and horizontal overflow.
    - _Requirements: 10.1, 10.3, 10.4, 10.5_

- [x] 12. Add bounded fixture generators and complete pure-analysis property coverage
  - [x] 12.1 Create `src/testFixtures/graphGenerators.ts` and `src/testFixtures/scenarioGenerators.ts` using `fast-check`.
    - Generate bounded valid directed graphs with isolated nodes, parallel/zero-length edges, cycles, disconnected components, equal-cost paths, gauge permutations/ties, coordinate mutations, contract mutations, and valid/invalid scenario inputs.
    - Keep generated fixtures independent from repeated full production-bundle hydration.
    - _Requirements: 4.5, 4.6, 6.3, 7.4, 8.3, 9.2, 11.6_
  - [x] 12.2 Add `tests/property/propertyTestHelpers.ts` with structural equality, numeric tolerance, reference shortest-path, reference reachability/components, ranking-order, and fixture validation helpers.
    - Configure every correctness property to run at least 100 cases and include the required feature/property comment format.
    - _Requirements: 11.6_
  - [x] 12.3 Reconcile the property test suite so `tests/property/` contains one independently runnable test for each design property 1 through 13, with no property delegated only to a browser test.
    - Ensure failures include reproducible fast-check counterexamples and map each property to its stated requirement clause.
    - _Requirements: 1.2, 1.3, 3.5, 4.3, 4.4, 4.5, 4.6, 5.3, 6.2, 6.3, 6.4, 6.5, 7.1, 7.2, 7.4, 8.3, 9.2, 9.4, 9.5_

- [x] 13. Add production-preview browser smoke and end-to-end verification
  - [x] 13.1 Create `tests/browser/browserLoadSmoke.spec.ts` to open the production preview, collect page/console errors, wait for graph-ready, and assert map, bounds, legend, endpoint controls, KPI labels, gauge ranking, and audited diagnostic counts.
    - Use the production preview rather than a development mock and fail on uncaught browser errors.
    - _Requirements: 3.4, 8.1, 9.1, 11.3, 11.4_
  - [x] 13.2 Extend `tests/browser/browserLoadSmoke.spec.ts` with preset selection, severity changes, valid keyboard endpoint selection, route or isolation diagnosis assertions, KPI-change assertions, and the two-second interaction budget.
    - Cover clear conditions, a non-zero preset, invalid input preservation, and scenario revision-driven recomputation.
    - _Requirements: 4.1, 4.4, 5.1, 6.1, 6.5, 7.3, 8.2, 11.5_
  - [x] 13.3 Add browser coverage for map viewport changes, visible layer updates, gauge selection, route overlays, error recovery, and contract mismatch control disabling using controlled test assets or seams where production data cannot trigger the state.
    - _Requirements: 2.3, 2.4, 3.2, 3.5, 6.6, 11.6_

- [x] 14. Instrument map and analysis performance against release budgets
  - [x] 14.1 Create `src/performance/performanceMarks.ts` and connect it to `src/map/leafletController.ts` and `src/analysis/analysisCoordinator.ts`.
    - Measure warm viewport interaction-to-render p95, visible candidate counts, and scenario dispatch-to-KPI paint duration without changing analysis correctness.
    - _Requirements: 3.3, 8.2_
  - [x] 14.2 Create `tests/browser/performance.spec.ts` to run repeated warm pan/zoom/severity changes on the Reference_Device profile and assert p95 viewport render latency at or below 100 ms and KPI updates within 500 ms.
    - Report warm-up, sample counts, p95 values, and failing budget names as diagnostics.
    - _Requirements: 3.3, 8.2, 11.6_

- [x] 15. Add release verification orchestration and production asset checks
  - [x] 15.1 Implement `scripts/verifyProduction.ts` to run graph verification, typecheck, build, and browser smoke checks in a known order and report command, exit status, check name, and safe diagnostics.
    - Fail the release verification when any required check fails; do not hide application type errors or browser errors.
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.6_
  - [x] 15.2 Update `vite.config.ts`, `package.json`, and `README.md` only as needed to verify the production asset manifest, `.wasm` URL output, same-origin graph records, and preview command.
    - Confirm that the production bundle contains the generated graph assets and browser WASM asset without introducing a graph server dependency.
    - _Requirements: 2.1, 11.1, 11.3, 11.4_
  - [ ]* 15.3 Add `tests/release/productionAssets.test.ts` to inspect the built output for required graph manifest/records, WASM asset references, and absence of development-only graph endpoints.
    - _Requirements: 2.1, 11.1, 11.3_

- [x] 16. Checkpoint - Run the complete automated verification suite
  - Run `npm run verify:graph`, `npm run typecheck`, `npm run test`, `npm run build`, and `npm run test:e2e` against the production preview.
  - Ensure all tests pass, confirm the graph-ready smoke flow reaches routes or diagnosis, and ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional test tasks and can be skipped only when a faster MVP is explicitly desired; they remain part of the release-quality plan.
- No task changes or overwrites `requirements.md` or `design.md`; both remain the source of truth.
- All implementation tasks use TypeScript and the file boundaries defined by `design.md`.
- Pure analysis code must not import React, Leaflet, or RelateDB. Data loading must remain behind the graph loader adapter. Leaflet must remain behind the imperative map adapter.
- The graph is read-only. Scenario overlays, route results, KPIs, rankings, and diagnoses are in-memory results and must never mutate `graph-compact.rl` or the hydrated database.
- Property tests use bounded generated fixtures and at least 100 runs. Integration and browser tests cover the audited production graph and runtime boundaries.
- The plan ends with release verification and does not implement application code.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "1.3"] },
    { "id": 1, "tasks": ["2.1", "3.1", "12.1"] },
    { "id": 2, "tasks": ["2.2", "3.2", "12.2"] },
    { "id": 3, "tasks": ["2.3", "3.3", "4.1", "4.2", "5.1"] },
    { "id": 4, "tasks": ["4.3", "6.1", "7.1", "7.2", "7.3"] },
    { "id": 5, "tasks": ["3.4", "4.4", "4.5", "5.2", "5.3", "6.2", "7.4"] },
    { "id": 6, "tasks": ["5.4", "5.5", "5.6", "5.7", "5.8", "6.3", "6.4", "6.5", "7.5", "7.6", "7.7", "7.8", "8.1", "8.2"] },
    { "id": 7, "tasks": ["8.3", "9.1"] },
    { "id": 8, "tasks": ["9.2", "10.1", "10.2", "10.3", "10.4", "10.5"] },
    { "id": 9, "tasks": ["9.3", "10.6", "10.7", "11.1", "11.2"] },
    { "id": 10, "tasks": ["11.3", "12.3"] },
    { "id": 11, "tasks": ["13.1", "13.2", "13.3", "14.1"] },
    { "id": 12, "tasks": ["14.2", "15.2"] },
    { "id": 13, "tasks": ["15.3"] },
    { "id": 14, "tasks": ["15.1"] },
    { "id": 15, "tasks": ["16"] }
  ]
}
```
