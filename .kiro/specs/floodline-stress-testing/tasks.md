# Implementation Plan: FloodLine Stress Testing UI

## Overview

Implement the FloodLine guided stress-testing experience in the existing React/TypeScript/Vite emergency-routing application. The plan preserves the validated graph boundary, immutable scenario inputs, reducer-owned freshness state, existing map controller, complete GaugeRankingPanel, and shared accessibility/token conventions. It adds explicit deterministic fixture seams, shared map/list detail models, the bounded `latestResponse` state contract, the selected 768–1359px map-first layout, UI-independent preflight, complete keyed-layer cleanup, and a measured performance go/no-go decision with the worker contingency.

Every test task in this plan is acceptance-required and mandatory. No task changes `graph-compact.rl`, persists stress state, adds a graph session, performs an unproxied client-side model call, or performs an unrelated application refactor.

## Tasks

- [x] 1. Establish FloodLine seams and deterministic fixtures
  - **Depends on:** Existing graph, scenario, reducer, analysis, map, panel, browser, and release-test seams.
  - **Acceptance criteria:** FloodLine consumes the validated graph session and existing boundaries; deterministic fixture injection can produce every required browser, integration, and preflight edge state without timing, network failure, or live graph mutation.
  - **Traceability:** Requirements 4.1-4.2, 18.2-18.5, 18.10-18.12; Design—Architecture; Deterministic fixture and preflight seams; Testing Strategy.
  - [x] 1.1 Inspect `src/app`, `src/scenario`, `src/analysis`, `src/map`, `src/features`, `src/ui`, existing test harnesses, and `scripts/preflightChokepoints.ts`; add `src/testFixtures/floodlineFixtures.ts` and a focused seam test.
    - Prove that FloodLine receives `ValidatedGraphSession`, `GraphSnapshot`, `GraphIndexes`, `ScenarioOverlay`, routing, component, map-selection, and reducer seams rather than a second graph/database boundary.
    - Assert that a fresh graph-ready session creates an empty stress overlay and that the no-stress analysis path preserves existing baseline behavior.
    - _Requirements: 4.1, 4.2, 18.2_
    - _Design: Architecture; Existing repository seams to preserve; Testing Strategy—unit tests_
  - [x] 1.2 Extend `src/testFixtures/graphGenerators.ts`, `src/testFixtures/scenarioGenerators.ts`, and `tests/property/propertyTestHelpers.ts` with bounded directed multigraph, self-loop, disconnected-component, equal-cost route, invalid-coordinate, flooded/disabled-overlap, endpoint, and superseded-request fixtures.
    - Include stable ROAD ordinals, safe Intersection IDs, deterministic permutations, and a bounded brute-force articulation reference helper.
    - Configure every property helper for at least 100 reproducible generated cases.
    - _Requirements: 14.1-14.4, 18.3-18.4_
    - _Design: Testing Strategy—property tests; Iterative Tarjan discovery_
  - [x] 1.3 Add deterministic fixture kinds and injection seams for `graph-unavailable`, `graph-ready`, `analysis-pending`, `stale-retained-values`, `current-key-error`, `no-current-flood-safe-route`, `no-active-lcc`, and `no-articulation-candidate`.
    - Define fixed revisions, endpoints, identifiers, typed errors or empty reasons, announcements, recovery actions, graph sessions, and analysis results according to `DeterministicFixture`.
    - Make `createFloodLineHarness` inject the fixture at reducer initialization and the `AnalysisExecutor` seam, and expose the selected executor and phase timings for browser, integration, and preflight tests.
    - Ensure the harness never waits for production scheduling, network failure, real map rendering, or a live mutation to produce an edge state.
    - _Requirements: 18.3-18.5, 18.10-18.12_
    - _Design: Deterministic fixture and preflight seams; Error Handling_
  - [x] 1.4 Add mandatory fixture-injection tests covering all required fixture kinds, fixed revisions, expected announcements, typed error/empty reasons, recovery actions, and preservation of injected state across reducer and executor calls.
    - _Requirements: 18.3-18.5, 18.10-18.12_
    - _Design: Testing Strategy—unit, integration, and browser tests; Deterministic fixture and preflight seams_
  - [x] 1.5 Add the property test for **Property 15: Deterministic fixtures reproduce declared states**.
    - Inject each required fixture and assert its fixed revisions, endpoints, typed status, empty reason, announcement, recovery action, and bounded presentation without waiting for timing or network behavior.
    - **Validates:** Requirements 8.5, 12.9, 13.3, 13.5, 14.10, 18.10-18.11
    - _Design: Correctness Property 15; Deterministic fixture and preflight seams_

- [x] 2. Implement stress state, mutations, and composite activity
  - **Depends on:** 1.1-1.5.
  - **Acceptance criteria:** Valid mutations create immutable sorted overlays, invalid/no-op mutations preserve overlay identity and revision, and composite predicates exclude disabled intersections and incident roads without changing flood classification.
  - **Traceability:** Requirements 4.1-4.6, 5.1-5.7, 6.1-6.3, 15.1-15.5; Design—Stress overlay and composite activity; Stage, disruption, and freshness behavior.
  - [x] 2.1 Add immutable `StressOverlay`, `CompositeOverlay`, mutation error, and transition types to `src/scenario/scenarioTypes.ts`; implement `src/scenario/stressController.ts` and re-export its public boundary from `src/scenario/scenarioController.ts`.
    - Create revision-zero empty state, sorted/deduplicated disabled IDs, read-only lookup sets, typed invalid/unknown/duplicate/not-disabled errors, exact one-step revision increments, identity no-ops, restore-all, and fresh-session initialization.
    - Add composite intersection, road, and incident-road predicates in `src/scenario/classifyScenario.ts` without changing `ScenarioOverlay.nodeState` or `roadState`.
    - _Requirements: 4.1-4.6, 5.1-5.7, 15.1-15.5_
    - _Design: Stress overlay and composite activity; Error Handling—invalid stress ID and no-op mutations_
  - [x] 2.2 Add mandatory unit tests for validation, immutable set identity, sorted IDs, duplicate/no-op operations, restore-all, unknown IDs, invalid IDs, composite road/node filtering, flooded-and-disabled overlap, self-loops, parallel ROAD ordinals, and incident-road exclusion.
    - _Requirements: 4.3-4.6, 5.2-5.7, 18.1_
    - _Design: Testing Strategy—unit tests_
  - [x] 2.3 Add the property test for **Property 1: Stress mutations preserve immutable inputs**.
    - Assert graph snapshot, `ScenarioOverlay`, and original `StressOverlay` values and identities remain unchanged after valid closures and route-impact probes.
    - **Validates:** Requirements 4.1, 4.2, 7.1, 14.5, 17.5-17.6
    - _Design: Correctness Property 1; Stress overlay and composite activity; Performance and resource plan_
  - [x] 2.4 Add the property test for **Property 2: Stress mutation idempotence and revision discipline**.
    - Assert applying the same valid disable or restore operation twice changes the disabled set and increments `Stress_Revision` exactly once; invalid and no-op operations preserve the prior overlay and revision.
    - **Validates:** Requirements 4.4-4.5, 6.2-6.3, 15.1-15.2
    - _Design: Correctness Property 2; Stress overlay and composite activity_
  - [x] 2.5 Add the property test for **Property 3: Composite network excludes disabled intersections and incident roads**.
    - Assert every composite-active intersection is neither flooded nor disabled, every composite-active ROAD has two composite-active endpoints and is not submerged, and every disabled intersection and incident ROAD is absent from both route variants and weak-component edges.
    - **Validates:** Requirements 4.3, 7.2-7.4
    - _Design: Correctness Property 3; Composite routing, components, KPIs, and diagnosis_

- [x] 3. Thread stress through classification, routes, components, KPIs, ranking, and diagnosis
  - **Depends on:** 2.1-2.5.
  - **Acceptance criteria:** Baseline and flood-safe routes, weak components, KPIs, gauge ranking, and isolation diagnosis all consume composite activity and carry the current stress revision while preserving no-stress outputs.
  - **Traceability:** Requirements 6.1-6.8, 7.1-7.7, 10.1, 10.6, 13.1-13.6; Design—Freshness and result bundle; Composite routing, components, KPIs, and diagnosis; Grounded metrics and GaugeRankingPanel actions.
  - [x] 3.1 Extend `src/analysis/connectedComponents.ts`, `src/analysis/shortestPath.ts`, and `src/analysis/routingEngine.ts` to accept composite activity or an optional stress overlay.
    - Keep baseline routing directed and permissive of dry/frontier/submerged roads, keep flood-safe routing limited to dry/frontier roads, and reject disabled endpoints and incident roads in both variants.
    - Preserve stable ordinal tie-breaking, complete-path guarantees, existing no-stress behavior, and immutable graph/index inputs.
    - _Requirements: 6.1-6.3, 7.1-7.4_
    - _Design: Composite routing, components, KPIs, and diagnosis_
  - [x] 3.2 Extend `src/analysis/fragmentationKpis.ts`, `src/analysis/isolationDiagnosis.ts`, and `src/analysis/gaugeRanking.ts` with stress-aware accounting and revision stamps.
    - Add disabled and disabled-flooded counts, composite component metrics, conservation-safe KPI derivation, endpoint reachability, active component IDs, reachable count, ordered blocking ROAD records, and current stress revision.
    - Keep audited `component_id` and gauge `affected_count` as source metadata; do not replace them with derived scenario values.
    - _Requirements: 7.4-7.7, 10.1, 10.6, 13.1-13.3_
    - _Design: Freshness and result bundle; Composite routing, components, KPIs, and diagnosis_
  - [x] 3.3 Add mandatory unit tests for disabled route exclusion, frontier/submerged semantics, weak-versus-directed connectivity, KPI conservation, unchanged ranking values, topology-preserving stress changes, isolation fields, source-data separation, and stale-value wrappers.
    - _Requirements: 7.1-7.7, 10.1, 13.1-13.6, 18.1_
    - _Design: Testing Strategy—unit and integration tests; Freshness and result bundle_
  - [x] 3.4 Add the property test for **Property 4: Composite component and KPI conservation**.
    - Assert component sizes sum to composite-active intersections and active/flooded/disabled overlap accounting equals the total; compare derived KPI fields with those counts.
    - **Validates:** Requirements 7.4-7.5
    - _Design: Correctness Property 4; Composite routing, components, KPIs, and diagnosis_
  - [x] 3.5 Add the property test for **Property 5: Topology-preserving stress changes preserve analysis values**.
    - Assert route, KPI, ranking, and diagnosis values are equal for stress overlays with the same eligible route and component topology while the accepted result carries the current `Stress_Revision`.
    - **Validates:** Requirements 7.7, 13.1
    - _Design: Correctness Property 5; Freshness and result bundle_

- [x] 4. Implement deterministic LCC chokepoint discovery and route-aware probes
  - **Depends on:** 3.1-3.5.
  - **Acceptance criteria:** Discovery is iterative, multigraph-safe, deterministic, complete for the selected LCC, and route-impact labels follow documented precedence without mutating shared state.
  - **Traceability:** Requirements 8.2-8.8, 14.1-14.12, 17.3-17.6; Design—Iterative Tarjan discovery; Route-probing strategy; Performance and resource plan.
  - [x] 4.1 Create `src/analysis/chokepointDiscovery.ts` with iterative multigraph Tarjan analysis over the selected largest weak component.
    - Select the LCC by size and smallest minimum Intersection ID, ignore self-loops, preserve parallel ROAD ordinals as distinct edges, avoid recursion, calculate detached counts and percentages, emit explicit empty reasons, and sort by descending detached count then ascending Intersection ID.
    - Stamp every candidate/result with Scenario_Revision and Stress_Revision and never clone the production graph or mutate overlays.
    - _Requirements: 8.2, 8.4-8.5, 14.1-14.4, 17.4-17.5_
    - _Design: Chokepoint and impact models; Iterative Tarjan discovery_
  - [x] 4.2 Create `src/analysis/routeImpact.ts` and integrate candidate probing with the routing executor.
    - Compute the current flood-safe route once, then build a deduplicated union of (a) emitted LCC articulation candidates from `chokepointDiscovery.ts` and (b) every intermediate intersection along that current flood-safe route. Probe each union member with a temporary blocked-node predicate so loop-corridor detour bottlenecks such as verified fixture `169723693` are ranked alongside global articulation points such as `169596451`.
    - Use stable Intersection IDs for deduplication and deterministic ordering. Do not probe the origin or destination merely because they are route endpoints unless they are emitted as articulation candidates; handle any emitted endpoint candidates normally.
    - Classify `hard_cut`, `detour` at a 500-meter delta, `network_bridge`, and `no-significant-route-impact` in precedence order, preserving route-derived metrics for both candidate sources.
    - Return `unavailable/no-current-flood-safe-route` without blanket hard cuts; reject probe failures as current-key analysis failures.
    - _Requirements: 8.5-8.8, 14.5-14.12, 17.3, 17.6-17.7_
    - _Design: Route-probing strategy; Error Handling—no current route and probe failure_
  - [x] 4.3 Add mandatory unit tests for LCC tie-breaking, iterative Tarjan frames, self-loops, parallel edges, empty results, candidate ordering, deduplicated articulation-plus-route-intermediate union probing, endpoint closures, loop-corridor detours including fixture `169723693` (+1.63 km), global hard cuts including fixture `169596451`, 500-meter threshold boundaries, unavailable routes, and impact precedence.
    - _Requirements: 8.2-8.8, 14.1-14.12, 18.1, 18.4_
    - _Design: Testing Strategy—unit tests; Iterative Tarjan discovery; Route-probing strategy_
  - [x] 4.4 Add the property test for **Property 6: Tarjan discovery is deterministic and reference-equivalent**.
    - Permute graph records, adjacency insertion order, and parallel-edge order; compare LCC, candidate IDs, detached counts, percentages, and sorted rank keys with the bounded reference implementation.
    - **Validates:** Requirements 14.1-14.4, 18.3-18.4
    - _Design: Correctness Property 6; Iterative Tarjan discovery_
  - [x] 4.5 Add the property test for **Property 7: Route-aware classification obeys precedence**.
    - Generate hard-cut, detour, bridge, insignificant, endpoint, and no-current-route outcomes and assert labels, measurements, and precedence, including the prohibition on hard-cut or detour labels when the current route is unavailable.
    - **Validates:** Requirements 14.6-14.12
    - _Design: Correctness Property 7; Route-probing strategy_

- [x] 5. Add reducer state, freshness keys, coordinator, selectors, and bounded latest response
  - **Depends on:** 2.1-4.2.
  - **Acceptance criteria:** FloodLine has one freshness-safe state source for stage, disruptions, candidates, gauges, stale/pending/error status, announcements, grounded data, and the sole nullable `latestResponse` field.
  - **Traceability:** Requirements 1.1-1.6, 2.1-2.6, 6.1-6.8, 8.1-8.8, 10.1-10.10, 12.6-12.10, 13.1-13.6, 15.1-15.6; Design—Freshness and result bundle; Scenario, reducer, and selector design; Stage, disruption, and freshness behavior.
  - [x] 5.1 Extend `src/app/appState.ts` and `src/app/appReducer.ts` with `StateFreshnessKey`, `FloodLineState`, atomic `FloodLineAnalysisResult`, explicit stage/stress/candidate/gauge/intent actions, and stress-aware result invalidation.
    - Define `FloodLineState.latestResponse` exactly as the nullable `LatestResponse` record and do not add a parallel response, history, transcript, or command-log field.
    - Preserve current scenario/endpoints and valid current-key results on stage selection; clear route, diagnosis, chokepoint, and impact presentation after accepted changes; retain scenario-wide KPI/ranking data only with stale markers.
    - Implement restore-all versus reset-demo exactly. Reset-demo must clear disabled IDs, selected candidate, selected gauge detail, and `latestResponse`, apply the documented preset/endpoints or typed fallback, return to `Baseline`, and avoid reload or graph rehydration.
    - _Requirements: 1.2-1.6, 2.3-2.6, 6.1-6.8, 13.1-13.6, 15.1-15.6_
    - _Design: Freshness and result bundle; Actions and transitions; Stage, disruption, and freshness behavior_
  - [x] 5.2 Extend `src/analysis/analysisCoordinator.ts` and its request/result contract with stress overlay, origin/destination identity, request tokens, phase timings, and current-key checks.
    - Cache composite scenario-derived work by overlay identity, reuse immutable graph/index structures, yield and skip superseded requests, and atomically deliver route/KPI/ranking/diagnosis/chokepoint/impact results.
    - Keep route/diagnosis/chokepoint/impact absent for failures while retaining stale scenario-wide KPI/ranking values and safe retry/reload context.
    - _Requirements: 6.4-6.7, 13.1-13.6, 17.3, 17.7-17.9_
    - _Design: Analysis coordinator and algorithm flow; Error Handling—stale completion and analysis failure_
  - [x] 5.3 Add pure selectors and announcements in `src/app/selectors.ts` and `src/app/announcements.ts`.
    - Implement `floodLineView`, disabled options, first-ten/all candidate disclosure, selected-candidate detail, stale-state detection, gauge summaries, and grounded state snapshot selectors.
    - Use existing live-region conventions and expose pending, stale, unavailable, invalid, restore-all, reset-demo, and retry messages, including the explicit announcement that reset clears `latestResponse`.
    - Preserve current-key gauge selection only when its row remains; clear it with an unavailable announcement when the current result removes the selected gauge.
    - _Requirements: 1.3-1.6, 2.3-2.6, 8.1-8.8, 10.1-10.10, 13.2-13.5, 15.3-15.6, 16.1-16.5_
    - _Design: Selectors; Grounded metrics and GaugeRankingPanel actions; Accessibility and viewport verification_
  - [x] 5.4 Add mandatory unit tests for reducer actions, invalid/no-op preservation, stage prerequisites, restore/reset scope, exact `latestResponse` field naming and sole-field invariant, reset clearing behavior, matching/mismatching freshness keys, atomic result replacement, stale markers, analysis errors, selector disclosure, gauge summaries, and announcement priority.
    - _Requirements: 1.3-1.6, 2.3-2.6, 6.1-6.8, 8.1-8.8, 12.6-12.10, 13.1-13.6, 15.1-15.6, 18.1_
    - _Design: Testing Strategy—unit tests; Freshness and result bundle; Stage, disruption, and freshness behavior_
  - [x] 5.5 Add the property test for **Property 8: Freshness prevents superseded state replacement**.
    - Resolve paired requests in both completion orders and assert only matching token/key results replace state, with atomic field replacement and no stale route announcement.
    - **Validates:** Requirements 6.4-6.7, 13.1-13.2, 13.4, 13.6, 17.9
    - _Design: Correctness Property 8; Analysis coordinator and algorithm flow_
  - [x] 5.6 Add the property test for **Property 9: Stage and reset transitions preserve or restore the correct scope**.
    - Assert stage selection preserves scenario, stress, endpoints, and current-key results; restore-all preserves scenario/endpoints while clearing closures; and reset-demo restores the documented preset/endpoints or explicit fallback while clearing closures and transient selection/intent state.
    - **Validates:** Requirements 1.3, 2.5, 4.6, 15.1-15.6
    - _Design: Correctness Property 9; Actions and transitions_

- [x] 6. Add map descriptors, shared detail surfaces, selection parity, and complete layer lifecycle cleanup
  - **Depends on:** 4.1-5.3.
  - **Acceptance criteria:** Map descriptors are deterministic and coordinate-safe; map/list/keyboard/gauge selection shares typed identifiers and detail models; every keyed layer set is cleared on stale/empty/reset/restore/destroy paths; popup values are DOM text only.
  - **Traceability:** Requirements 9.1-9.6, 10.1-10.10, 11.1-11.9, 16.1-16.8, 17.9, 18.1-18.5; Design—Map descriptor, popup, legend, and lifecycle design; Leaflet lifecycle; Grounded metrics and GaugeRankingPanel actions.
  - [x] 6.1 Extend `src/map/mapLayers.ts` with `stressPane` and `discoveryPane`, disabled-intersection, disabled-road, and chokepoint descriptors, deterministic sorting, non-color cues, invalid-coordinate omission counts, and incident-road projection.
    - Keep ordinary flood-road status separate from disabled incident-road exclusion cues.
    - Retain omitted candidates and disabled items in list/keyboard models, expose `coordinates unavailable`, and report omission counts.
    - _Requirements: 9.5, 11.1-11.2, 11.6-11.9, 16.5, 16.7_
    - _Design: Map descriptor, popup, legend, and lifecycle design—descriptors and panes_
  - [x] 6.2 Extend `src/map/leafletController.ts`, `src/map/MapView.tsx`, and `src/map/mapSelection.ts` with keyed disabled-road, disabled-marker, and discovered-candidate layer sets, RAF-coalesced updates, map/list/keyboard selection parity, and legend/omission rendering.
    - Add candidate and disruption panes, stable priority rendering, candidate popup selection, and cleanup for stale replacement, restore-all, reset-demo, empty discovery, listeners, popup nodes, resize observers, and pending RAF.
    - On every clear path, call `KeyedLayerSet.clear()` explicitly for every layer set, including `disabledRoadSet`, `disabledIntersectionSet`, `discoveredChokepointSet`, `popupSet`, and all existing road/intersection/gauge/halo keyed sets. `destroy()` must clear all sets, detach listeners and observers, cancel pending work, release renderer references, remove the map once, and ignore late updates.
    - _Requirements: 9.1-9.6, 10.2-10.10, 11.1-11.9, 17.9, 18.2_
    - _Design: Leaflet lifecycle; Map descriptor, popup, legend, and lifecycle design—selection and cleanup_
  - [x] 6.3 Extend intersection and gauge detail surfaces through the existing `openIntersectionPopup` and `openGaugePopup` paths and add the `Non_Map_Detail_Surface`.
    - Build one typed detail model for each entity. For gauges, both map selection and GaugeRankingPanel selection must expose exactly gauge ID, linked Intersection ID, coordinates or `coordinates unavailable`, rank, simulated impact, scenario status, disabled status, and selected state.
    - For invalid coordinates, omit only the map descriptor, retain list and keyboard selection, show `coordinates unavailable`, and expose the same current facts in the keyboard/list-reachable Non_Map_Detail_Surface.
    - Assign graph-derived identifiers, coordinates, labels, statuses, ranks, impacts, detached counts, route labels, and deltas through `textContent` or equivalent text nodes; never use `innerHTML`, interpolated markup, Cypher, or executable content.
    - _Requirements: 9.1-9.6, 10.1-10.10, 11.6, 16.1, 16.4-16.5_
    - _Design: Map descriptor, popup, legend, and lifecycle design—popup safety; Grounded metrics and GaugeRankingPanel actions_
  - [x] 6.4 Add mandatory unit and component tests for descriptor filtering, popup/detail view models, DOM text safety, invalid-coordinate retention and Non_Map_Detail_Surface parity, keyed layer updates, explicit `clear()` calls for every keyed set, stale marker removal, restore/reset/empty cleanup, destroy cleanup, late-update rejection, keyboard activation, focus/status text, legend cues, and map callback identifiers.
    - _Requirements: 9.1-9.6, 10.1-10.10, 11.1-11.9, 17.9, 18.1-18.2_
    - _Design: Testing Strategy—unit tests; Leaflet lifecycle; Correctness Properties 11-12, 14_
  - [x] 6.5 Add the property test for **Property 11: Coordinate filtering isolates only map rendering**.
    - Assert invalid coordinates omit only affected descriptors while list/keyboard availability, candidate order, shared Non_Map_Detail_Surface facts, and route/KPI/component/diagnosis values remain unchanged.
    - **Validates:** Requirements 9.5, 11.6, 11.8
    - _Design: Correctness Property 11; Map descriptor, popup, legend, and lifecycle design_
  - [x] 6.6 Add the property test for **Property 12: Map, list, and gauge selection use one local contract**.
    - Compare map, quick-list, full-list, GaugeRankingPanel pointer, Enter, Space, and keyboard-navigation callback IDs and assert equivalent selected state, typed detail surface, accessible name, semantic selected state, visible focus, and local-action contract without starting analysis or changing either revision.
    - **Validates:** Requirements 6.8, 8.6, 9.2, 9.5-9.6, 10.1, 10.3-10.5, 10.8-10.9
    - _Design: Correctness Property 12; Grounded metrics and GaugeRankingPanel actions_
  - [x] 6.7 Add the property test for **Property 14: Keyed map layers cannot survive clear or destruction**.
    - Assert a marker set rendered for one current `State_Freshness_Key` cannot remain visible after matching clear, reset, restore-all, stale-result rejection, superseded request, or map destruction, and that late updates are ignored.
    - **Validates:** Requirements 5.7, 11.3-11.5, 11.8, 17.9
    - _Design: Correctness Property 14; Leaflet lifecycle_

- [ ] 7. Implement finite intents, optional NVIDIA NIM resolution, and bounded grounded latest-response formatting
  - **Depends on:** 5.3.
  - **Acceptance criteria:** Supported commands normalize deterministically, exact commands execute without network calls, unknown free-form input may use the isolated NVIDIA NIM adapter with automatic deterministic fallback, visible and command mutations dispatch the same actions, responses use only current typed facts, and the one displayed command/response pair is capped and replaced rather than appended.
  - **Traceability:** Requirements 12.1-12.10, 15.3, 16.1-16.5, 19.1-19.10; Design—Finite intent boundary; Optional NVIDIA NIM intent adapter; FloodLine panel and state-driven rendering; Grounded metrics and GaugeRankingPanel actions.
  - [x] 7.1 Create `src/features/floodline/intentParser.ts` with the documented finite grammar and `src/features/floodline/groundedResponse.ts` with bounded state-only formatting.
    - Normalize case and surrounding whitespace; support only stage navigation, status, route, chokepoint listing, disable/restore by safe integer, restore-all, and reset-demo.
    - Cap responses at 512 Unicode code points, list at most 10 items with an explicit truncation indicator, and name pending/stale/unavailable/missing-coordinate/no-route reasons instead of guessing.
    - Keep `intentParser.ts` and `groundedResponse.ts` pure and deterministic; the optional remote adapter is a separate boundary and must not be imported by either pure module.
    - Do not use Cypher, `eval`, arbitrary dispatch, graph access, or remote calls from the parser or formatter.
    - _Requirements: 12.1-12.10, 19.6-19.8_
    - _Design: Finite intent boundary; Grounded_Response model_
  - [ ] 7.2 Add mandatory unit tests for normalization, supported and unsupported grammar, malformed/unknown IDs, dispatch equivalence, grounding, unavailable reasons, Unicode response caps, ten-item truncation, exact `latestResponse` pair replacement, no-history behavior, and deterministic output.
    - _Requirements: 12.1-12.10, 18.1_
    - _Design: Testing Strategy—unit tests; Finite intent boundary; FloodLinePanel structure and state-driven rendering_
  - [ ] 7.3 Add the property test for **Property 10: Intent parsing and grounded responses are deterministic and bounded**.
    - Assert equal normalized commands and equal state snapshots produce equal typed intents and exact responses containing only graph/state facts or explicit unavailable reasons within both caps; assert `latestResponse` contains only the latest submission.
    - **Validates:** Requirements 12.2-12.3, 12.5-12.10
    - _Design: Correctness Property 10; Grounded_Response model_

  - [x] 7.4 Create `src/features/floodline/nvidiaIntentAdapter.ts` and configure the Vite development/preview proxy for optional NVIDIA NIM resolution.
    - Export `resolveIntentWithNemotron(input: string, snapshot: GroundedStateSnapshot, signal?: AbortSignal): Promise<FloodLineIntent | null>` and POST only to `/api/nvidia/chat/completions` with model `nvidia/nemotron-3.5-super-vl-120b-a12b`, `temperature: 0.1`, `top_p: 0.95`, `max_tokens: 512`, `stream: false`, and `chat_template_kwargs: { enable_thinking: false }`.
    - Require strict JSON `{ intent, intersectionId }` in the system prompt, provide valid IDs from the snapshot, strip markdown fences and `<think>` blocks, validate through the shared typed intent schema, enforce a 4000ms timeout, pass caller cancellation through, and return `null` for 503, missing key, network, timeout, cancellation, invalid JSON, invalid schema, or unsupported intents.
    - In `vite.config.ts`, configure both `server.proxy` and `preview.proxy` for `/api/nvidia` to `https://integrate.api.nvidia.com/v1` with `changeOrigin: true` and prefix rewrite. Inject `Authorization: Bearer ${process.env.NVIDIA_API_KEY}` only when present; otherwise return HTTP 503 `{ "error": "NVIDIA_API_KEY_UNSET" }` before upstream forwarding. Never expose the key to browser code.
    - Add mocked adapter/proxy tests for valid responses, wrappers, invalid schema, 503, network error, timeout, cancellation, and missing-key behavior. Offline, CI, unit, property, and Playwright tests must never require a live NVIDIA key or upstream request.
    - _Requirements: 19.1-19.10_
    - _Design: Optional NVIDIA NIM intent adapter; Finite intent boundary; Panel and application integration_ 

- [ ] 8. Integrate the layout shell, five-section panel, gauge actions, and tokenized responsive styling
  - **Depends on:** 5.3, 6.2-6.3, 7.1, and 7.4.
  - **Acceptance criteria:** The UI is wired through `App.tsx` and the existing shell with stable source/keyboard order, a five-section FloodLine panel, complete pointer and keyboard gauge parity, shared live announcements, the selected standard layout, token-only track sizing, no application-level horizontal overflow, and a wide-layout rule that remains tokenized above 1760px.
  - **Traceability:** Requirements 1.1-3.7, 5.1-5.7, 8.1-8.8, 10.1-10.10, 12.1-12.10, 13.1-13.6, 16.1-16.8, 18.5; Design—EmergencyLayout integration and responsive grid; FloodLinePanel structure and state-driven rendering; Grounded metrics and GaugeRankingPanel actions; Accessibility and viewport verification; review blocker—wide-layout sizing above 1760px.
  - [x] 8.1 Integrate the FloodLine slot into `src/ui/EmergencyLayout.tsx` and implement the exact responsive tracks in `src/styles/emergency.css`.
    - Keep fixed source and keyboard order `workspace__map -> workspace__floodline -> workspace__panels`; CSS may change arrangement but must not reparent or hide controls.
    - Implement Mobile below 768px as one vertical flow; Standard from 768 through 1359px as map-first with FloodLine and existing panels in one stacked panel column; and Wide at 1360px or wider as the existing map/side-column arrangement.
    - Add a later 768–1359px override for the existing 48em two-column `.workspace__panels` rule. Add a later 1024–1359px override for both `.workspace` and `.workspace__panels`, setting each to `grid-template-columns: minmax(0, 1fr)`.
    - Audit the existing `src/styles/emergency.css` large-screen rule around `@media (min-width: 110em)` that uses `clamp(31rem, 26vw, 38rem)`: remove or replace that raw track sizing with the approved `--sidebar-width`/tokenized sizing, or add an authoritative later rule for widths above 1760px that overrides it. The acceptance check must prove that the effective wide layout above 1760px uses the approved tokenized sizing and that no raw `clamp(...)`, rem, pixel, percentage, or other unapproved track sizing remains effective.
    - Use only existing design tokens and `minmax(0, 1fr)`, `--sidebar-width`, `min-width: 0`, and bounded `.scroll-region` behavior for track sizing. Do not introduce raw pixel/rem/percentage track sizes, raw minimum track values, or a second wide-layout grid.
    - Preserve map height/full-height rules, touch reachability, responsive wrapping, and the fallback layout when track minimums cannot fit.
    - _Requirements: 3.1-3.7, 16.6-16.8, 18.5_
    - _Design: EmergencyLayout integration and responsive grid; UI Implementation Addendum—EmergencyLayout integration and responsive grid_
    - _Traceability: Review blocker—existing `110em`/`clamp(31rem, 26vw, 38rem)` rule; Requirements 3.1, 3.5-3.7; Correctness Property 13; viewport verification at widths above 1760px_
  - [x] 8.2 Create `src/features/floodline/FloodLinePanel.tsx` as a presentational component with five stable sections in the same DOM order at every breakpoint.
    - **Header and revision:** render FloodLine identity, descriptor, separately labelled Scenario/Stress revisions, and accessible `Reset demo`.
    - **Stage stepper and actions:** render Baseline, Stress, Discover, Decide with current/complete/pending/unavailable text and semantic state; dispatch stage actions without discarding current-key results.
    - **Stress controls and Disruption_Banner:** render safe-integer input, Disable, Restore, Restore all, disabled count, per-ID restore rows, typed invalid/no-op messages, and live-region status.
    - **Evidence and decision metrics:** render selector-derived KPI/route summaries, stale treatment, top-three chokepoint and gauge summaries, full candidate disclosure in deterministic order, empty reasons, selected candidate details, and the 500-meter policy.
    - **Command and latest response:** render finite command input, examples, submit action, and labelled `latestResponse` command/response pair with `aria-live="polite"`; replace the pair atomically instead of appending history.
    - Keep the component free of coordinator, graph-session, Leaflet, RelateDB/WASM, reload, and direct analysis calls; visible and command mutations dispatch the same reducer actions.
    - _Requirements: 1.1-2.6, 5.1-5.7, 8.1-8.8, 12.1-12.10, 13.2-13.6, 16.1-16.5_
    - _Design: FloodLinePanel structure and state-driven rendering; Stage, disruption, and freshness behavior_
  - [x] 8.3 Wire `src/app/App.tsx`, `src/features/gauges/GaugeRankingPanel.tsx` where needed, and FloodLine styles to selector/reducer/map seams.
    - Pass selector-derived FloodLine view data, candidates, disabled IDs, selected IDs, callbacks, shared typed detail surfaces, and the single `StatusRegion`; keep route, diagnosis, KPI, gauge, graph-status, loader, and recovery panels in place.
    - Preserve every ranked gauge row and stable `Select gauge <hwm_id>` action. Pointer activation, native Enter activation, native Space activation, quick-list activation, and map selection must invoke the same local Gauge_Selection callback and shared `Gauge_Detail_Surface`; none may request analysis or change Scenario_Revision or Stress_Revision.
    - Preserve `aria-pressed`, visible focus, ArrowUp/ArrowDown/Home/End navigation, map pan/focus when coordinates render, selected-row scrolling within the ranking region, stale/empty states, and the Non_Map_Detail_Surface for missing coordinates.
    - Use only existing `--color-*`, `--space-*`, `--radius-*`, `--focus-ring-*`, `--touch-target`, `--font-*`, `--map-min-height`, and existing status/layout tokens. Pair status colors with text, icon, pattern, shape, or semantic state; support `:focus-visible`, high contrast, forced colors, and reduced motion.
    - Keep FloodLine disabled until graph validation succeeds and preserve stage, selection, revisions, and `latestResponse` across viewport changes.
    - For command submission, run the deterministic parser first; execute exact commands immediately without network calls, show a subtle pending state only for unknown free-form input while calling `resolveIntentWithNemotron`, dispatch a valid returned intent through the same reducer action path, and use the deterministic unsupported/help response when the adapter returns `null`.
    - _Requirements: 1.2-1.6, 2.1-2.6, 3.1-3.7, 8.1-8.8, 9.5-9.6, 10.1-10.10, 12.1-12.10, 13.2-13.6, 16.1-16.8, 19.6-19.8_
    - _Design: Grounded metrics and GaugeRankingPanel actions; FloodLinePanel structure and state-driven rendering; Optional NVIDIA NIM intent adapter; Accessibility and viewport verification_
  - [ ] 8.4 Add mandatory component tests for five-section order, header/revision/reset behavior, reset clearing `latestResponse`, stage prerequisites and semantic states, disruption-banner actions, evidence disclosure, selected-candidate decision details, latest-response replacement, tokenized status cues, gauge pointer/Enter/Space/arrow actions, detail-model parity, Non_Map_Detail_Surface behavior, stale/pending/error notices, and responsive panel semantics.
    - _Requirements: 1.1-3.7, 5.1-5.7, 8.1-8.8, 9.5-9.6, 10.1-10.10, 12.1-12.10, 13.2-13.6, 15.3-15.5, 16.1-16.8, 18.1_
    - _Design: Testing Strategy—unit and browser tests; FloodLinePanel structure and state-driven rendering; Grounded metrics and GaugeRankingPanel actions_
  - [ ] 8.5 Add the property test for **Property 13: Responsive layout changes arrangement without changing state**.
    - Render the same injected state at `1440x900`, `1280x800`, and `390x844`; assert arrangement changes only, the 768–1359px flow remains map-first and stacked, the 1024–1359px override remains a single `minmax(0, 1fr)` column, stage/revision/selection/`latestResponse`/analysis values remain equal, and document-level horizontal overflow is absent.
    - **Validates:** Requirements 3.1-3.2, 3.4-3.7, 16.7-16.8
    - _Design: Correctness Property 13; EmergencyLayout integration and responsive grid_ 

- [ ] 9. Implement UI-independent preflight and exact command integration
  - **Depends on:** 1.3, 3.1-4.2, and 5.2.
  - **Acceptance criteria:** The exact preflight command runs a bounded deterministic diagnostic through pure graph/analysis seams without importing React, DOM, Leaflet, MapView, App, or any UI component; package scripts and documentation expose the command when needed.
  - **Traceability:** Requirements 17.7-17.9, 18.7-18.8, 18.12; Design—Deterministic fixture and preflight seams; Performance and resource plan; Release verification.
  - [x] 9.1 Create `src/analysis/preflightAnalysis.ts` as the UI-independent preflight seam.
    - Accept a validated graph session, scenario preset, stress overlay, endpoints, and optional deterministic executor; return a bounded DTO containing graph counts, revisions, active component/LCC summary, complete candidate count, first-ten candidate facts, route-aware labels/deltas, omission counts, phase timings, and explicit no-LCC/no-current-route/probe-failure states.
    - Import only graph/session, scenario, and analysis modules. Add an import-boundary test that fails if React, DOM, Leaflet, `MapView`, `App`, or another UI component is imported.
    - _Requirements: 17.7-17.9, 18.7-18.8, 18.12_
    - _Design: Deterministic fixture and preflight seams; Performance and resource plan_
  - [x] 9.2 Refactor `scripts/preflightChokepoints.ts` into a thin CLI adapter over `preflightAnalysis` and expose the exact command `npm exec -- tsx scripts/preflightChokepoints.ts`.
    - Print only bounded deterministic output with graph counts, scenario/stress revisions, active-network component/LCC summary, candidate count, first-ten facts, route-aware labels/deltas, omission counts, phase/request context, and explicit failure states.
    - Inspect `package.json` and README command/release sections; add a `preflight` package script and document it when that is required for discoverability or release ordering, while retaining the exact command as the acceptance command.
    - _Requirements: 17.7-17.9, 18.7-18.8, 18.12_
    - _Design: Release verification; Deterministic fixture and preflight seams_
  - [ ] 9.3 Add mandatory preflight integration and CLI tests.
    - Assert the exact command runs without UI imports, successful output is bounded and deterministic, fixture injection covers no-LCC/no-current-route/probe-failure states, and failures report phase, revisions, request token, candidate context, and no fabricated result.
    - _Requirements: 18.7-18.8, 18.10-18.12_
    - _Design: Testing Strategy—release verification; Deterministic fixture and preflight seams; Error Handling_

- [ ] 10. Add integration, browser, cleanup, and performance verification
  - **Depends on:** 1.3-1.4, 6.2-6.7, 8.1-8.5, and 9.1-9.3.
  - **Acceptance criteria:** Automated coverage proves the cross-layer state contract, safe marker/popup lifecycle, complete gauge/detail parity, bounded response behavior, deterministic browser edge states, the selected responsive layout, explicit layer cleanup, and measurable performance gates.
  - **Traceability:** Requirements 1.1-3.7, 5.1-5.7, 8.1-12.10, 13.1-13.6, 16.1-16.8, 17.1-17.9, 18.1-18.5, 18.9-18.12; Design—Testing Strategy; Accessibility and viewport verification; Leaflet lifecycle; Performance and resource plan.
  - [ ] 10.1 Add a mandatory integration fixture-session suite proving one disabled intersection affects both route variants, composite connectivity, KPIs, isolation diagnosis, chokepoint discovery, map selection, marker lifecycle, and stale-result rejection without changing the graph snapshot or RelateDB boundary.
    - Include executor failure retention of stale KPI/ranking values with absent route/diagnosis/discovery/impact presentation, restore-all versus reset-demo scope, `latestResponse` reset behavior, current-key atomic replacement, and superseded-result cleanup.
    - Assert every keyed layer set is empty after stale-result rejection, empty discovery, restore-all, reset-demo, and destroy, and that late results cannot repopulate a destroyed controller.
    - _Requirements: 4.1-4.6, 6.4-6.8, 7.1-7.7, 11.3-11.5, 13.1-13.6, 15.1-15.6, 17.9, 18.2_
    - _Design: Testing Strategy—integration tests; Stage, disruption, and freshness behavior; Leaflet lifecycle_
  - [ ] 10.2 Extend `tests/browser` with production-preview Playwright coverage at `1440x900`, `1280x800`, and `390x844`.
    - Assert wide map/side-column behavior, 768–1359px map-first single-column stacking, the 1024–1359px later CSS override for `.workspace` and `.workspace__panels`, token-only track sizing, stable source and keyboard order, and `document.documentElement.scrollWidth <= document.documentElement.clientWidth` at every required viewport.
    - Exercise graph-validation disabled state, all four stages and prerequisites, header/revision badge/reset, disable/individual restore/restore-all, stage chips, top-three quick lists, full candidate disclosure, five-section order, exact `latestResponse` replacement and 512-character/list bounds, pending/stale/error status, 500-meter policy text, gauge pointer/Enter/Space/arrow actions, safe intersection/gauge/candidate popups, invalid-coordinate retention and Non_Map_Detail_Surface, discovered/disrupted layers, legend cues, explicit layer clearing, destroy/stale cleanup, and viewport-change state preservation.
    - Inject every deterministic browser fixture instead of relying on timing or network failure. Fail on uncaught page errors, console errors, and forbidden UI imports in preflight.
    - _Requirements: 1.1-3.7, 5.1-5.7, 8.1-12.10, 13.1-13.6, 16.1-16.8, 18.3-18.5, 18.9-18.12_
    - _Design: Browser tests; Accessibility and viewport verification; Deterministic fixture and preflight seams_
  - [ ] 10.3 Extend `tests/browser/performance.spec.ts` to collect at least 30 warm samples and report p95 for map warm render, scenario-wide KPI paint, route/isolation completion, and complete chokepoint discovery.
    - Record scenario/stress revisions, candidate count, phase, request token, viewport, executor, sample count, measured p95, and failed check name in diagnostics.
    - Enforce map warm-render p95 `<=100ms`, KPI paint p95 `<=500ms`, route/isolation completion p95 `<=2000ms`, and complete chokepoint discovery p95 `<=2000ms`; assert no incomplete result is published as current.
    - _Requirements: 17.1-17.7, 18.9, 18.12_
    - _Design: Performance and resource plan; Testing Strategy—browser and performance tests_
  - [ ] 10.4 Implement and test the measurable performance go/no-go decision with `Analysis_Executor_Contingency`.
    - Mark synchronous execution **GO** only when all four p95 budgets pass and no incomplete result is published. If synchronous route/isolation p95 exceeds 2 seconds, route the same freshness-keyed `AnalysisRequest` and `FloodLineAnalysisResult` through the worker contingency and report executor plus all phase timings.
    - Mark the contingency **GO** only when worker route/isolation p95 is `<=2000ms` and the other thresholds still pass; otherwise mark verification **NO-GO**, report the failing phase and measured p95, and publish no incomplete result.
    - Add mandatory tests for the over-budget branch, same request/result contract, stale-result handling through the worker, and diagnostic completeness.
    - _Requirements: 17.3-17.9, 18.3, 18.9, 18.12_
    - _Design: Route-probing strategy; Performance and resource plan; Deterministic fixture and preflight seams_

- [ ] 11. Complete release scripts and final verification
  - **Depends on:** 1.1-10.4.
  - **Acceptance criteria:** Release verification runs graph verification, typecheck, mandatory tests, exact preflight, build, and production browser checks in a known order; graph assets remain unchanged and failures identify safe context.
  - **Traceability:** Requirements 17.1-17.9, 18.6-18.9, 18.12; Design—Release verification; Performance and resource plan.
  - [ ] 11.1 Update `scripts/verifyProduction.ts` and package scripts only as needed to run graph verification, typecheck, unit/property/integration tests, the exact preflight command, build, performance/browser checks, and production checks in a known order.
    - Preserve the audited graph asset byte-for-byte, report failing command/check name with safe revisions, viewport, phase, request token, executor, fixture state, and candidate context, and do not suppress compiler errors through a blanket bypass.
    - Keep the documented package script and README command aligned with `npm exec -- tsx scripts/preflightChokepoints.ts` if a convenience alias is added.
    - _Requirements: 18.6-18.9, 18.12_
    - _Design: Release verification; Deterministic fixture and preflight seams_
  - [ ] 11.2 Run the final required verification sequence and fix implementation or test failures before completion: `npm run typecheck`, `npm run test -- --run`, `npm exec -- tsx scripts/preflightChokepoints.ts`, `npm run build`, `npm run verify:production`, and the required browser/performance checks.
    - Confirm every property test uses at least 100 cases, every mandatory fixture/cleanup/preflight test runs, the measurable performance go/no-go decision is recorded, production graph assets are unchanged, browser verification has no uncaught errors, required viewports have no horizontal overflow, and FloodLine controls remain disabled during graph validation.
    - _Requirements: 16.8, 17.1-17.9, 18.3-18.12_
    - _Design: Testing Strategy—release verification; Performance and resource plan; Accessibility and viewport verification_

- [ ] 12. Final checkpoint - Ensure all tests pass
  - Ensure all mandatory tests pass, all required typecheck/build/release gates are green, the five-section panel and exact responsive shell are wired, `latestResponse` is bounded and reset correctly, gauge/detail and invalid-coordinate parity is covered, every keyed layer set clears on all lifecycle paths, preflight remains UI-independent, the performance executor has a measured GO/NO-GO result, and no application code outside the approved FloodLine seams was changed.

## Notes

- All test and regression-coverage tasks are mandatory acceptance tasks. No task is optional.
- `FloodLinePanel` must keep exactly five stable sections in DOM/source order: header/revision, stage stepper/actions, stress controls/disruption banner, evidence/decision metrics, and command/latest response.
- `FloodLineState.latestResponse` is the only response state field. A command replaces the single latest command/response pair atomically; reset-demo clears it and announces that scope.
- `GaugeRankingPanel` remains the complete ranked gauge table. Pointer, native Enter, native Space, quick-list, map, and existing arrow/Home/End actions reuse the same local Gauge_Selection callback and typed `Gauge_Detail_Surface`; selection never starts analysis.
- Invalid coordinates omit only map descriptors. List, keyboard, and the keyboard/list-reachable `Non_Map_Detail_Surface` retain the item and expose `coordinates unavailable` with the same typed facts.
- Standard layout is map-first and stacked from 768 through 1359 CSS pixels. The 1024–1359px later CSS override must set both `.workspace` and `.workspace__panels` to `grid-template-columns: minmax(0, 1fr)`. Wide layout begins at 1360px. Track sizing uses only existing tokens, `minmax(0, 1fr)`, `--sidebar-width`, and existing bounded-layout rules.
- Deterministic fixture injection is required for browser, integration, and preflight edge states. Tests must not manufacture those states through production timing, network failure, or live graph mutation.
- `npm exec -- tsx scripts/preflightChokepoints.ts` is the exact UI-independent preflight command. A package alias and README entry may be added only to make that command discoverable and keep release ordering explicit.
- Keyed-layer cleanup is explicit. Stale/empty/reset/restore paths and `destroy()` call `KeyedLayerSet.clear()` for every existing and new set, including disabled roads, disabled intersections, discovered chokepoints, popups, roads, intersections, gauges, and halos; destroy tests also assert late updates are ignored.
- The performance gate uses at least 30 warm samples and reports all p95 budgets. Synchronous execution is preferred; the worker contingency uses the same freshness-keyed request/result contract and is accepted only if its route/isolation budget and all other thresholds pass.
- Styling uses existing design tokens and focus/status conventions only. The optional NIM path is limited to the isolated `nvidiaIntentAdapter.ts` and Vite proxy contract; there is no new graph session, direct browser API-key exposure, persisted stress overlay, application reload, or unrelated refactor.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "1.3"] },
    { "id": 1, "tasks": ["1.4", "1.5"] },
    { "id": 2, "tasks": ["2.1"] },
    { "id": 3, "tasks": ["2.2", "2.3", "2.4", "2.5"] },
    { "id": 4, "tasks": ["3.1", "3.2"] },
    { "id": 5, "tasks": ["3.3", "3.4", "3.5"] },
    { "id": 6, "tasks": ["4.1", "4.2"] },
    { "id": 7, "tasks": ["4.3", "4.4", "4.5"] },
    { "id": 8, "tasks": ["5.1", "5.2", "5.3"] },
    { "id": 9, "tasks": ["5.4", "5.5", "5.6"] },
    { "id": 10, "tasks": ["6.1"] },
    { "id": 11, "tasks": ["6.2", "6.3"] },
    { "id": 12, "tasks": ["6.4", "6.5", "6.6", "6.7"] },
    { "id": 13, "tasks": ["7.1"] },
    { "id": 14, "tasks": ["7.2", "7.3"] },
    { "id": 15, "tasks": ["7.4"] },
    { "id": 16, "tasks": ["8.1"] },
    { "id": 17, "tasks": ["8.2"] },
    { "id": 18, "tasks": ["8.3"] },
    { "id": 19, "tasks": ["8.4"] },
    { "id": 20, "tasks": ["8.5"] },
    { "id": 21, "tasks": ["9.1"] },
    { "id": 22, "tasks": ["9.2"] },
    { "id": 23, "tasks": ["9.3"] },
    { "id": 24, "tasks": ["10.1"] },
    { "id": 25, "tasks": ["10.2"] },
    { "id": 26, "tasks": ["10.3"] },
    { "id": 27, "tasks": ["10.4"] },
    { "id": 28, "tasks": ["11.1"] },
    { "id": 29, "tasks": ["11.2"] },
    { "id": 30, "tasks": ["12"] }
  ]
}
```
