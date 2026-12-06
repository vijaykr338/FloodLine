# Requirements Document

## Introduction

FloodLine Stress Testing adds a guided, route-aware what-if workflow to the existing Flood Resilience & Disaster Response Routing application. Emergency coordinators can review the current flood scenario, apply temporary intersection disruptions, discover chokepoints, inspect route consequences, and restore or reset the demonstration state.

This update defines the operator-facing FloodLine experience as well as the existing immutable graph, stress-overlay, analysis, freshness, accessibility, and verification contracts. The UI requirements reuse the current `EmergencyLayout`, panel, map, status-region, gauge-ranking, and design-token conventions. The feature remains client-side and in-memory. This document does not authorize application-code changes outside the implementation tasks traced below.

The existing bounded latest-response model resolves a transcript-history conflict conservatively. FloodLine stores the latest operator command and latest grounded response only in the `latestResponse` state field and presents that pair in a compact response/log region. A new command replaces the prior displayed pair instead of appending an unbounded transcript. The presentation preserves operator and response context without creating persistent conversation history.

## Glossary

- **FloodLine**: The guided stress-testing feature described by this document.
- **Browser_Application**: The existing client-side React, TypeScript, and Vite application.
- **Verified_Graph**: The audited read-only graph asset and validated in-memory graph snapshot used by the application.
- **Graph_Session**: The validated graph session exposed by the existing loader after contract validation and index construction.
- **Scenario_Overlay**: The immutable flood classification containing scenario revision, intersection states, and ROAD statuses.
- **Stress_Overlay**: The immutable in-memory set of user-disabled Intersection identifiers plus its monotonic stress revision.
- **Disabled_Intersection**: An audited Intersection identifier present in the Stress_Overlay; the identifier and every incident ROAD are unavailable to route and connectivity analysis.
- **Composite_Active_Network**: Intersections active in the Scenario_Overlay and not disabled in the Stress_Overlay, together with non-submerged ROAD relationships whose endpoints are composite-active.
- **Guided_Stage**: One of `Baseline`, `Stress`, `Discover`, or `Decide` in the FloodLine flow.
- **FloodLine_Header**: The FloodLine title area containing the feature name, revision badge, and reset action.
- **Revision_Badge**: The visible status element that identifies the current Scenario_Revision and Stress_Revision.
- **Stage_Stepper**: The four-stage navigation control whose steps remain revisitable.
- **Stage_Chip**: A compact stage status/navigation control showing stage name and current, complete, pending, or unavailable state.
- **Disruption_Banner**: The active-stress status region showing disabled intersections and restoration controls.
- **Top_Three_Quick_List**: The bounded top-3 summary list of the first three ordered chokepoint candidates or gauge rows exposed for rapid operator review.
- **Latest_Response_Log**: The bounded UI region containing the latest operator command and latest grounded response, with no appended transcript history.
- **latestResponse**: The sole FloodLine response-state field; a nullable typed record containing the latest command and response pair, with no parallel response, history, or transcript field.
- **Command_Input**: The text input for the documented finite intent vocabulary.
- **GaugeRankingPanel**: The existing gauge-ranking panel showing every ranked gauge row and its selection action.
- **Safe_Popup**: A map detail surface that presents typed graph facts as text and does not execute or interpret graph-derived content as markup or code.
- **Discovered_Overlay**: A map layer showing Chokepoint_Candidates and their Route_Aware_Impact labels.
- **Disabled_Overlay**: A map layer showing Disabled_Intersection markers and incident ROAD exclusion cues.
- **Marker_Lifecycle**: The add, update, stale-removal, clear, and destroy behavior for map markers and overlay layers.
- **Grounded_Response**: Deterministic text composed only from supported intent data and current graph, scenario, stress, route, KPI, diagnosis, or chokepoint state.
- **Intent**: One member of the finite command vocabulary recognized by the intent parser.
- **Design_Token**: A named CSS custom property from the existing token system for color, typography, spacing, shape, focus, shadow, or layout.
- **Gauge_Selection**: The local selected-gauge state identified by a gauge identifier; selection changes do not constitute an analysis mutation.
- **Gauge_Detail_Surface**: The shared typed detail model presented by map selection and GaugeRankingPanel row activation for the same gauge.
- **Non_Map_Detail_Surface**: The keyboard- and list-reachable FloodLine detail surface used when a selected graph item cannot render on the map.
- **Deterministic_Fixture**: A test-only injected graph, scenario, endpoint, analysis, or UI state with fixed identifiers, revisions, timing-independent status, and expected output.
- **Preflight_Diagnostic**: The read-only command-line diagnostic that exercises pure graph and analysis seams without importing or rendering UI code.
- **Analysis_Executor_Contingency**: The existing executor seam that can run the same freshness-keyed analysis contract in a worker when the synchronous performance budget is exceeded.
- **Wide_Layout**: The layout used at viewport widths of at least 1360 CSS pixels.
- **Standard_Layout**: The layout used at viewport widths from 768 through 1359 CSS pixels, including a single-column panel flow from 1024 through 1359 CSS pixels.
- **Mobile_Layout**: The layout used at viewport widths below 768 CSS pixels.
- **Reference_Device**: Desktop Chromium with four logical CPU cores, 8 GB RAM, and a 1440x900 viewport.
- **Production_Verification**: The existing graph verification, typecheck, unit/property test, production build, browser verification, and exact preflight command requirements.

## Assumptions and Constraints

- FloodLine operates on one Graph_Session and one active Scenario_Overlay at a time.
- The authoritative graph remains the existing audited graph with 20,896 Intersections, 477 FloodGauges, 46,401 directed ROAD relationships, and 477 FLOODS relationships.
- Intersection identifiers and ROAD ordinals are safe integers; ROAD lengths are non-negative finite meters.
- Existing scenario classifications, directed routing semantics, weak-component semantics, KPI definitions, isolation diagnosis fields, gauge-ranking semantics, map coordinate validation, and layout source order remain the source conventions unless this document explicitly adds a FloodLine dimension.
- The feature does not persist disabled intersections across page reloads, edit graph properties, mutate RelateDB/WASM state, add remote graph services, expose an unproxied model service to browser code, or infer unsupported graph attributes. Optional NIM intent resolution is allowed only through the isolated adapter and Vite proxy defined in Requirement 19.
- Scenario-wide KPI and gauge-ranking values may remain visible while analysis is pending, but the UI marks retained values stale. Old route, diagnosis, chokepoint, and route-impact values are removed from current presentation.
- A 500-meter detour threshold is application policy and is visible in the route-impact explanation.
- The latest-response model is bounded to `latestResponse`, which is the only response state field. The model does not retain or render an unbounded transcript or a parallel response field.
- FloodLine uses existing design tokens for UI styling. New ad hoc color, spacing, typography, radius, shadow, focus, or layout values are outside scope.
- Wide_Layout uses the existing outer map/sidebar track contract with `minmax(0, 1fr)` for the map and the existing `--sidebar-width` Design_Token for the side column. FloodLine does not introduce raw minimum track values or a second wide-layout grid.
- Standard_Layout uses a map-first, single-column panel flow from 768 through 1359 CSS pixels. The 1024–1359 CSS pixel range explicitly overrides the existing 48em two-column `.workspace__panels` rule and the existing wide workspace rule so FloodLine and support panels stack below the map.
- The preflight diagnostic is decoupled from UI code and imports no React, DOM, Leaflet, or browser-only module. It consumes the same typed graph and analysis seams as the Browser_Application.
- All values shown in a Safe_Popup, Non_Map_Detail_Surface, or Grounded_Response are escaped/rendered as text and originate from typed current state or verified graph data.
- The UI is disabled until graph validation completes successfully. Invalid graph coordinates can remove a map descriptor but cannot remove the corresponding list, keyboard, or Non_Map_Detail_Surface item.
- FloodLine verification uses Deterministic_Fixture injection for unavailable, pending, stale, current-key error, no-route, and no-LCC/no-articulation states; verification does not depend on production timing or network failure to produce those states.

## Requirements

### Requirement 1: Present the four-stage guided flow

**User Story:** As an emergency coordinator, I want a guided sequence for stress testing, so that I can move from a known route to an actionable resilience decision without losing context.

#### Acceptance Criteria

1. THE FloodLine SHALL present the Stage_Stepper in the ordered sequence `Baseline`, `Stress`, `Discover`, and `Decide`.
2. WHEN the Browser_Application enters the graph-ready state, THE FloodLine SHALL start at `Baseline` with the active scenario, selected endpoints, and current revision state visible.
3. WHEN a coordinator selects a Guided_Stage, THE FloodLine SHALL preserve the Scenario_Overlay, Stress_Overlay, selected endpoints, and every result whose State_Freshness_Key remains current.
4. WHILE a Guided_Stage prerequisite is unmet, THE FloodLine SHALL keep the selected stage visible, identify the missing prerequisite, and disable only the unavailable stage actions.
5. WHEN a scenario, endpoint, or disabled-intersection change is accepted, THE FloodLine SHALL mark analysis-dependent stages pending until results for the current State_Freshness_Key arrive.
6. THE Stage_Stepper SHALL expose the current Guided_Stage, completed stages, pending stages, and unavailable stages through text and accessible state attributes rather than color alone.

### Requirement 2: Render the FloodLine header, revision badge, and reset action

**User Story:** As an emergency coordinator, I want a clear FloodLine identity and recovery action, so that I can confirm the active analysis revision and restart the demonstration safely.

#### Acceptance Criteria

1. THE FloodLine_Header SHALL display the text `FloodLine`, a stress-testing descriptor, the Revision_Badge, and a reset action in the same source and keyboard order at every layout.
2. THE Revision_Badge SHALL display the current Scenario_Revision and Stress_Revision with labels that distinguish the two revisions.
3. WHEN an accepted scenario or stress mutation changes a revision, THE Revision_Badge SHALL update to the matching revision before the corresponding analysis result is displayed as current.
4. WHEN a scenario or stress action is invalid or a no-op, THE Revision_Badge SHALL preserve both revision values.
5. WHEN a coordinator activates the FloodLine reset action, THE FloodLine SHALL perform the documented `reset-demo` transition, restore the demo preset and endpoints, clear disabled intersections and `latestResponse`, and return to `Baseline`.
6. THE FloodLine reset action SHALL expose an accessible name that includes `Reset demo` and SHALL announce the reset scope through the existing live status region.

### Requirement 3: Support wide, standard, and mobile layout behavior

**User Story:** As an emergency coordinator, I want the FloodLine workflow to remain usable at desktop and mobile widths, so that the same operational controls remain available without horizontal scrolling.

#### Acceptance Criteria

1. WHILE the Browser_Application uses Wide_Layout at 1360 CSS pixels or wider, THE Emergency_UI SHALL place the map in the primary workspace track and FloodLine plus existing panels in the secondary side-column track while preserving the shared source and keyboard order; the map track SHALL use `minmax(0, 1fr)` and the side column SHALL use the existing `--sidebar-width` Design_Token.
2. WHILE the Browser_Application uses Standard_Layout from 768 through 1359 CSS pixels, THE Emergency_UI SHALL place the map first and SHALL stack FloodLine and existing panels in one readable panel column without hiding FloodLine controls, map selection alternatives, or recovery actions. In the 1024–1359 CSS pixel range, the FloodLine stylesheet SHALL include a later media-query override for the existing `@media (min-width: 48em) .workspace__panels { grid-template-columns: repeat(2, minmax(0, 1fr)); }` rule and the existing wide workspace rule, setting both `.workspace` and `.workspace__panels` to `grid-template-columns: minmax(0, 1fr)`.
3. WHILE the Browser_Application uses Mobile_Layout, THE Emergency_UI SHALL use one vertical reading and interaction flow, keep the FloodLine_Header visible before the stepper, and place the map, FloodLine panels, and existing panels in a scrollable vertical sequence.
4. WHEN the viewport changes between Wide_Layout, Standard_Layout, and Mobile_Layout, THE Emergency_UI SHALL preserve selected stage, selected candidate, selected gauge, `latestResponse`, and current revision values.
5. THE Emergency_UI SHALL use shrinking grid children, bounded internal scroll regions, and responsive text wrapping so that no page-level horizontal overflow occurs from 320 through 2,560 CSS pixels.
6. THE FloodLine layout SHALL keep controls and map/list alternatives reachable when a panel becomes narrower than its preferred width.
7. THE Browser_Application SHALL verify FloodLine at viewports 1440x900, 1280x800, and 390x844, including stage navigation, reset, disruption restoration, popups, gauge actions, response presentation, and horizontal-overflow checks.

### Requirement 4: Preserve graph immutability and model disruptions in memory

**User Story:** As a data steward, I want stress tests isolated from the audited graph, so that what-if disruptions cannot corrupt emergency routing data.

#### Acceptance Criteria

1. THE FloodLine SHALL treat the Verified_Graph, Graph_Session, graph snapshot records, graph indexes, and Scenario_Overlay as immutable inputs.
2. WHEN a coordinator disables or restores an intersection, THE FloodLine SHALL update only the Stress_Overlay and derived analysis state in memory.
3. WHEN the Stress_Overlay contains a Disabled_Intersection, THE Composite_Active_Network SHALL exclude that intersection and every incident ROAD relationship.
4. WHEN a coordinator attempts to disable an unknown, non-safe-integer, or already disabled intersection, THE FloodLine SHALL preserve the prior Stress_Overlay and SHALL return a typed validation message.
5. WHEN a coordinator restores an intersection that is not disabled, THE FloodLine SHALL preserve the prior Stress_Overlay and SHALL not increment Stress_Revision.
6. WHEN the Browser_Application reloads or creates a fresh Graph_Session, THE FloodLine SHALL initialize an empty Stress_Overlay and SHALL not restore disabled intersections from a prior session.

### Requirement 5: Show active disruptions and reversible restoration

**User Story:** As an incident commander, I want visible, reversible disruption controls, so that I can understand and undo temporary closures without losing the current flood scenario.

#### Acceptance Criteria

1. WHEN at least one Disabled_Intersection exists, THE FloodLine SHALL display an active Disruption_Banner containing the disabled count, each disabled Intersection identifier, the disabled state, and an individual restore action for each listed identifier.
2. WHEN a coordinator activates an individual restore action, THE FloodLine SHALL remove only the named Disabled_Intersection, preserve all other disabled intersections, preserve the current scenario and endpoints, and schedule fresh analysis.
3. WHEN at least one Disabled_Intersection exists, THE Disruption_Banner SHALL provide an `undo-all` or `Restore all` action that removes every user-created disabled intersection in one reducer transition.
4. WHEN a coordinator activates restore-all, THE FloodLine SHALL preserve the current Scenario_Overlay, selected endpoints, and Graph_Session while clearing the Stress_Overlay as defined by Requirement 15.
5. WHEN the Stress_Overlay is empty, THE FloodLine SHALL omit the active disruption list and SHALL show no false disruption count.
6. THE Disruption_Banner SHALL remain understandable without color alone and SHALL expose focusable restoration controls with accessible names tied to their Intersection identifiers.
7. WHEN a Disabled_Intersection is removed or a new analysis result makes the prior disruption set stale, THE Disruption_Banner and Disabled_Overlay SHALL update together so no removed disruption remains presented as current.

### Requirement 6: Define reducer actions and revision-safe state transitions

**User Story:** As a product maintainer, I want explicit reducer transitions, so that every stress mutation and asynchronous result has a verifiable state contract.

#### Acceptance Criteria

1. THE FloodLine reducer SHALL expose explicit actions for stage selection, disabling an intersection, restoring one intersection, restoring all intersections, resetting the demo, selecting a discovered candidate, selecting a gauge, setting command text, applying a command, and applying an analysis result.
2. WHEN a valid disabled-set mutation changes the Stress_Overlay, THE FloodLine reducer SHALL increment Stress_Revision by exactly one and SHALL produce a new immutable disabled-set value.
3. WHEN a disabled-set mutation is a no-op or invalid, THE FloodLine reducer SHALL preserve Stress_Revision, the prior overlay, and all current analysis results.
4. WHEN FloodLine requests analysis, THE Analysis_Request_Token and State_Freshness_Key SHALL include Scenario_Revision, Stress_Revision, origin identifier, and destination identifier.
5. WHEN an analysis result arrives, THE FloodLine reducer SHALL accept the result only when the Analysis_Request_Token and every State_Freshness_Key field match current state.
6. IF an analysis result fails a State_Freshness_Key comparison, THEN THE FloodLine reducer SHALL discard the result, SHALL not replace current results, and SHALL permit the latest request to complete.
7. WHEN a valid scenario, endpoint, or disabled-set change occurs, THE FloodLine SHALL clear route and isolation results immediately, retain scenario-wide values only with an explicit stale marker, and announce that current analysis is pending.
8. WHEN a coordinator selects a gauge, THE FloodLine SHALL dispatch the existing local Gauge_Selection action, update only the selected gauge identifier and its detail state, SHALL not increment Scenario_Revision or Stress_Revision, SHALL not request analysis, and SHALL preserve current-key analysis results.

### Requirement 7: Integrate classification, routing, KPIs, and isolation diagnosis

**User Story:** As an emergency coordinator, I want one disruption reflected across every analysis panel, so that route and network decisions do not disagree.

#### Acceptance Criteria

1. WHEN FloodLine computes a Composite_Active_Network, THE FloodLine SHALL use Scenario_Overlay node state, Scenario_Overlay ROAD state, and Stress_Overlay disabled identifiers without modifying either overlay.
2. WHEN FloodLine computes a Baseline_Route, THE Routing_Engine SHALL allow dry, frontier, and submerged ROAD relationships subject to disabled-intersection exclusion.
3. WHEN FloodLine computes a Flood_Safe_Route, THE Routing_Engine SHALL exclude every submerged ROAD relationship and every ROAD incident to a Disabled_Intersection while retaining frontier ROAD relationships as exposed risk.
4. WHEN FloodLine computes active components, THE connectivity analysis SHALL use weak connectivity over the Composite_Active_Network and SHALL keep audited `Intersection.component_id` source metadata separate from scenario-derived component identifiers.
5. WHEN a Disabled_Intersection changes the Composite_Active_Network, THE KPI_Panel SHALL expose disabled-intersection count and stress-adjusted active-network component values alongside the existing scenario KPIs.
6. WHEN a Flood_Safe_Route is unavailable, THE Isolation_Diagnoser SHALL report the current revisions, endpoint reachability, active component identifiers, reachable-from-origin count, and ordered blocking ROAD records using the Composite_Active_Network.
7. WHEN a stress action leaves route and component topology unchanged, THE FloodLine SHALL preserve equal route, KPI, ranking, and diagnosis values while reporting the current Stress_Revision.

### Requirement 8: Show stage chips, chokepoint summaries, and decision details

**User Story:** As an emergency coordinator, I want each stage to summarize the current evidence, so that the workflow supports rapid review before detailed inspection.

#### Acceptance Criteria

1. THE FloodLine SHALL render one Stage_Chip for each Guided_Stage, and each Stage_Chip SHALL show the stage name and one of current, complete, pending, or unavailable states.
2. WHEN chokepoint results are current, THE FloodLine SHALL show a Top_Three_Quick_List containing the top-3 ordered chokepoint candidates and SHALL provide access to the complete ordered candidate list without reordering candidates.
3. WHEN gauge-ranking results are current, THE FloodLine SHALL expose the top-3 ranked gauge rows through the same Top_Three_Quick_List pattern or an equivalent ranked summary while retaining access to every GaugeRankingPanel row.
4. WHEN fewer than three chokepoint candidates exist, THE Top_Three_Quick_List SHALL show every available candidate and SHALL state the result count.
5. WHEN no active LCC or no articulation candidate exists, THE FloodLine SHALL show the explicit empty reason in the Discover stage and SHALL not fabricate a quick-list item.
6. WHEN a coordinator selects a quick-list or full-list candidate, THE FloodLine SHALL select the same candidate in map, list, and Decide presentations.
7. WHEN the Decide stage is current, THE FloodLine SHALL show selected candidate identifier, scenario status, disabled status, detached count, detached percentage, Route_Aware_Impact label, and route distance delta when available.
8. THE FloodLine SHALL state the 500-meter detour policy beside route-aware impact details.

### Requirement 9: Render safe intersection and gauge popups

**User Story:** As an emergency coordinator, I want trustworthy location details, so that map and list selections provide the same evidence without unsafe content handling.

#### Acceptance Criteria

1. WHEN a coordinator selects an intersection by map, list, keyboard, or command-supported action, THE Map_View SHALL present a Safe_Popup or equivalent detail surface containing Intersection identifier, renderable coordinates or `coordinates unavailable`, current scenario status, disabled status, and available disruption or chokepoint facts.
2. WHEN a coordinator selects a gauge by map or GaugeRankingPanel, THE Map_View SHALL present a Gauge_Detail_Surface containing gauge identifier, linked Intersection identifier, renderable coordinates or `coordinates unavailable`, rank, simulated impact, scenario status, disabled status, and selected state; map selection and row activation SHALL use the same typed detail model and selection callback.
3. WHEN a Safe_Popup displays a discovered candidate, THE Safe_Popup SHALL include detached count, Route_Aware_Impact label, and route distance delta when present.
4. THE Safe_Popup SHALL render graph identifiers, coordinates, labels, and response values as text and SHALL not interpret graph-derived values as executable markup, code, or Cypher.
5. WHEN selected content lacks renderable coordinates, THE FloodLine SHALL retain the selection in list and keyboard controls, SHALL omit only the map descriptor, SHALL state `coordinates unavailable`, and SHALL open the corresponding facts in a Non_Map_Detail_Surface with the same typed detail model available to the map path.
6. WHEN the same Intersection or gauge is selected from the map and a keyboard/list control, THE FloodLine SHALL use the same identifier, selection callback, detail model, and selected state.

### Requirement 10: Preserve GaugeRankingPanel actions and selection parity

**User Story:** As an emergency coordinator, I want the gauge ranking to act as a map navigation and inspection tool, so that ranked evidence can be inspected without pointer precision.

#### Acceptance Criteria

1. THE GaugeRankingPanel SHALL retain every ranked gauge row in deterministic rank order and SHALL expose a selection button for each gauge identifier.
2. WHEN a coordinator activates a gauge row, THE GaugeRankingPanel SHALL select the gauge, pan or focus the map on the linked gauge when coordinates are renderable, and open or expose the corresponding gauge detail.
3. WHEN a coordinator activates a gauge row with Enter or Space, THE GaugeRankingPanel SHALL perform the same action as a pointer activation.
4. WHEN a gauge is selected from the map, THE GaugeRankingPanel SHALL mark the matching row selected and SHALL scroll the row into the internal ranking region without scrolling the page horizontally.
5. THE GaugeRankingPanel SHALL expose selected state through `aria-pressed` or an equivalent semantic state, a stable accessible name, visible focus, and a non-color selection cue.
6. WHILE gauge-ranking values are stale, THE GaugeRankingPanel SHALL retain the values only with an out-of-date status and SHALL not present stale ranking values as current.
7. WHEN the current scenario or stress result has no gauge rows, THE GaugeRankingPanel SHALL show an explicit unavailable or empty state instead of an invented ranking.
8. WHEN a coordinator activates a gauge row with pointer, Enter, or Space, THE GaugeRankingPanel SHALL invoke the same local Gauge_Selection action and Gauge_Detail_Surface callback, and the action SHALL not request analysis or change either revision.
9. WHEN a gauge detail is opened from any source, THE GaugeRankingPanel and Map_View SHALL expose identical gauge identifier, linked Intersection identifier, coordinates or `coordinates unavailable`, rank, simulated impact, scenario status, disabled status, and selected-state facts.
10. WHEN a current analysis result replaces the ranked rows, THE FloodLine SHALL preserve Gauge_Selection only when the selected gauge identifier remains in the current rows and SHALL clear that selection with an explicit unavailable announcement when the identifier is absent.

### Requirement 11: Render map overlays, markers, and legend entries

**User Story:** As an emergency coordinator, I want map evidence to distinguish flood state, disruptions, and discoveries, so that a decision does not depend on color alone.

#### Acceptance Criteria

1. WHEN a coordinator disables an intersection, THE Map_View SHALL render a Disabled_Overlay marker with a distinct square-cross or equivalent non-color cue and SHALL render an incident-ROAD exclusion cue.
2. WHEN current Chokepoint_Discovery returns candidates, THE Map_View SHALL render a Discovered_Overlay marker for every candidate with renderable coordinates and SHALL expose rank and Route_Aware_Impact information.
3. WHEN current analysis replaces a prior candidate result, THE Marker_Lifecycle SHALL remove stale discovered markers before or during installation of the matching result.
4. WHEN restore-all, reset-demo, or a matching empty result clears disruptions or candidates, THE Marker_Lifecycle SHALL remove the corresponding disabled or discovered markers and incident-road cues.
5. WHEN a map controller is destroyed, THE Marker_Lifecycle SHALL clear disabled, discovered, incident-road, popup, listener, and pending-render resources.
6. WHEN a candidate or disabled item lacks renderable coordinates, THE Map_View SHALL omit only the map descriptor, retain the item in list and keyboard views, and report the omitted-coordinate count.
7. THE map legend SHALL include text and non-color cues for dry, frontier, submerged, selected, gauge, Disabled_Intersection, incident-ROAD exclusion, and discovered chokepoint states.
8. WHEN a viewport changes, THE Map_View SHALL update visible graph and overlay candidates without mutating analysis state, changing candidate order, or changing the selected identifiers.
9. THE Map_View SHALL keep ordinary flood ROAD status visible independently from the disabled incident-ROAD exclusion cue.

### Requirement 12: Parse finite commands and present bounded grounded responses

**User Story:** As an emergency coordinator, I want concise command-style assistance, so that I can query or perform supported stress actions without relying on ambiguous free-form interpretation.

#### Acceptance Criteria

1. THE Command_Input SHALL accept the documented finite vocabulary for stage navigation, current status, route status, chokepoint listing, disabling an audited Intersection by identifier, restoring one identifier, restore-all, and reset-demo.
2. WHEN the Intent_Parser receives text, THE Intent_Parser SHALL normalize case and surrounding whitespace, SHALL parse only supported finite patterns, and SHALL return a typed Intent or an unsupported result without executing arbitrary code or Cypher.
3. WHEN a supported read intent is parsed, THE Grounded_Response SHALL contain only values present in current FloodLine state or the Verified_Graph and SHALL identify unavailable, stale, or pending values explicitly.
4. WHEN a supported mutation intent is parsed, THE FloodLine SHALL dispatch the same reducer action as the equivalent visible control and SHALL apply the same validation, revision, freshness, and announcement rules.
5. WHEN the Intent_Parser receives unsupported, ambiguous, malformed, or unknown-identifier text, THE FloodLine SHALL preserve state and SHALL return a fallback response naming supported examples.
6. WHEN a command is submitted, THE FloodLine SHALL store the latest operator command and latest response as one typed `latestResponse` value and SHALL present that pair in a labeled, accessible region.
7. WHEN a subsequent command is submitted, THE FloodLine SHALL replace `latestResponse` atomically with the new command/response pair rather than append an unbounded transcript, history, or parallel response field.
8. THE Grounded_Response generator SHALL cap one response at 512 Unicode characters and SHALL limit list output to 10 items followed by an explicit truncation indicator when more items exist.
9. IF a response value is unavailable because graph, analysis, route, or coordinates are not current, THEN THE Grounded_Response generator SHALL state the unavailable reason and SHALL not substitute a guessed value.
10. WHEN identical input text is applied to equal FloodLine state, THE Intent_Parser and Grounded_Response generator SHALL return equal typed results and equal response text.

### Requirement 13: Maintain state freshness and visible stale behavior

**User Story:** As an emergency coordinator, I want displayed evidence tied to the current stress state, so that old route or chokepoint results cannot be mistaken for current advice.

#### Acceptance Criteria

1. THE FloodLine SHALL associate every route, KPI, isolation, ranking, chokepoint, and Route_Aware_Impact result with Scenario_Revision and Stress_Revision.
2. WHEN a new scenario, endpoint, or disabled-set action is accepted, THE FloodLine SHALL clear route, isolation, chokepoint, and Route_Aware_Impact results from current presentation until the matching analysis result arrives.
3. WHEN scenario-wide KPI or gauge-ranking values from a prior state remain visible during analysis, THE Emergency_UI SHALL mark those values stale and SHALL display current Scenario_Revision and Stress_Revision status.
4. IF a stale result arrives after a newer Analysis_Request_Token is issued, THEN THE FloodLine SHALL discard the stale result and SHALL not announce stale route availability as current.
5. WHEN analysis fails for the current State_Freshness_Key, THE FloodLine SHALL preserve the last valid scenario-wide KPI and ranking values with an out-of-date marker, SHALL keep route and diagnosis results absent, and SHALL expose retry and reload recovery actions.
6. WHEN an analysis result is accepted, THE FloodLine SHALL update KPIs, ranking, routes, isolation diagnosis, chokepoint candidates, and route-aware impact atomically for the matching State_Freshness_Key.

### Requirement 14: Apply disruption, chokepoint, and route-impact semantics

**User Story:** As an incident commander, I want discovered chokepoints classified by both global and route consequences, so that a network articulation point is not confused with a route-ending closure.

#### Acceptance Criteria

1. WHEN the current Composite_Active_Network is available, THE Chokepoint_Discovery SHALL identify the largest weakly connected component and SHALL use the smallest minimum Intersection identifier as the deterministic tie-breaker.
2. WHEN Chokepoint_Discovery runs, THE Chokepoint_Discovery SHALL use iterative traversal over the undirected projection, ignore self-loops, preserve parallel ROAD relationships as distinct edges, and avoid production call-stack growth proportional to graph size.
3. WHEN an LCC Intersection removal detaches one or more other LCC Intersections, THE Chokepoint_Discovery SHALL emit one candidate with identifier, LCC size, detached count, detached percentage, and deterministic rank key.
4. WHEN Chokepoint_Discovery emits candidates, THE Chokepoint_Discovery SHALL sort candidates by descending detached count and then ascending Intersection identifier.
5. WHEN route-aware impact is evaluated, THE Route_Aware_Impact analyzer SHALL build a deduplicated union keyed by Intersection identifier from emitted LCC articulation candidates and every intermediate Intersection along the current Flood_Safe_Route, then apply a temporary single-intersection closure to each union member without mutating the current Stress_Overlay.
6. WHEN the current Flood_Safe_Route exists and a candidate closure leaves no Flood_Safe_Route, THE Route_Aware_Impact analyzer SHALL assign `hard_cut`.
7. WHEN the current Flood_Safe_Route exists and a candidate closure leaves a route whose distance increases by at least 500 meters, THE Route_Aware_Impact analyzer SHALL assign `detour` and SHALL report both distances and the delta.
8. WHEN a candidate closure detaches an LCC Intersection and is neither `hard_cut` nor `detour`, THE Route_Aware_Impact analyzer SHALL assign `network_bridge`.
9. WHEN multiple route-aware conditions apply, THE Route_Aware_Impact analyzer SHALL apply precedence `hard_cut`, then `detour`, then `network_bridge`.
10. IF no current Flood_Safe_Route exists, THEN THE Route_Aware_Impact analyzer SHALL mark route-aware status unavailable with reason `no-current-flood-safe-route` and SHALL retain global bridge data when available.
11. WHEN a candidate closure leaves a route with a distance increase below 500 meters and does not detach an LCC Intersection, THE Route_Aware_Impact analyzer SHALL return `no-significant-route-impact`.
12. WHEN a candidate equals the selected origin or destination, THE Route_Aware_Impact analyzer SHALL evaluate the candidate using normal route rules and SHALL return `hard_cut` when endpoint reachability disappears.

### Requirement 15: Distinguish restore-all from reset-demo

**User Story:** As an incident commander, I want reversible recovery controls with different scopes, so that I can remove test disruptions without losing the current scenario or restart the demonstration intentionally.

#### Acceptance Criteria

1. WHEN a coordinator selects restore-all, THE FloodLine SHALL remove every Disabled_Intersection, increment Stress_Revision exactly once when at least one closure existed, preserve the current Scenario_Overlay, preserve selected endpoints, and schedule fresh analysis.
2. WHEN restore-all is selected with an empty Stress_Overlay, THE FloodLine SHALL preserve state and Stress_Revision and SHALL announce that no disabled intersections were present.
3. WHEN a coordinator selects reset-demo, THE FloodLine SHALL restore the documented demo preset and demo endpoints, clear every Disabled_Intersection, clear discovered selection and `latestResponse`, return to `Baseline`, and schedule fresh analysis.
4. WHEN reset-demo is selected, THE FloodLine SHALL use a fresh deterministic state transition rather than browser reload or graph rehydration.
5. WHEN restore-all or reset-demo completes, THE FloodLine SHALL display the action scope in an accessible announcement so a coordinator can distinguish the two outcomes.
6. IF reset-demo cannot resolve a documented demo endpoint in the current Verified_Graph, THEN THE FloodLine SHALL keep graph-ready operation, leave the endpoint unset, and report the endpoint fallback reason.

### Requirement 16: Meet accessibility, token, and overflow discipline

**User Story:** As an emergency coordinator using keyboard, assistive technology, or high-contrast settings, I want every FloodLine action and status to remain understandable, so that operational decisions do not depend on color, pointer precision, or a particular viewport.

#### Acceptance Criteria

1. THE FloodLine SHALL expose a labeled navigation region for the Stage_Stepper, a labeled live region for the Disruption_Banner, a labeled response region for the Latest_Response_Log, and labeled controls for Command_Input, reset, restoration, stage selection, candidate selection, gauge selection, and popup dismissal.
2. THE current Guided_Stage control SHALL expose `aria-current="step"` or an equivalent semantic current-state attribute, and unavailable controls SHALL expose a disabled semantic state.
3. WHEN a coordinator focuses a FloodLine control, THE Emergency_UI SHALL expose a visible focus indicator meeting the existing focus-ring convention.
4. THE FloodLine SHALL provide keyboard activation with Enter or Space for every action button and SHALL provide the existing arrow/Home/End navigation behavior for ranked gauge rows where applicable.
5. THE FloodLine SHALL pair status color with text, icon, pattern, shape, or accessible status text for every scenario, disruption, selection, candidate, gauge, and stale state.
6. THE FloodLine SHALL use only existing Design_Token values for colors, typography, spacing, borders, radii, shadows, focus rings, touch-target sizing, and responsive layout values.
7. THE FloodLine SHALL keep long identifiers, response text, table content, and list content inside bounded regions that wrap or scroll internally without creating page-level horizontal overflow.
8. WHEN the Browser_Application is rendered at 1440x900, 1280x800, or 390x844, THE FloodLine SHALL preserve the accessible source order, usable touch targets, visible status text, and no-horizontal-overflow condition.

### Requirement 17: Meet performance and bounded-resource budgets

**User Story:** As a release owner, I want stress testing to remain responsive on the existing reference profile, so that the guided flow is usable during an incident.

#### Acceptance Criteria

1. WHEN a warm viewport is panned or zoomed on the Reference_Device, THE Map_View SHALL render the updated visible graph and overlay layers within a p95 of 100 milliseconds.
2. WHEN a coordinator applies a valid scenario or disabled-intersection mutation on the Reference_Device, THE FloodLine SHALL paint the matching scenario-wide KPI state within 500 milliseconds at p95.
3. WHEN a coordinator changes endpoints, applies a preset, applies severity, or selects a disabled intersection on the Reference_Device, THE FloodLine SHALL display matching route or isolation results and matching revision labels within 2 seconds at p95.
4. WHEN Chokepoint_Discovery runs on the audited production graph, THE FloodLine SHALL return the complete candidate result within 2 seconds on the Reference_Device.
5. THE FloodLine SHALL retain one immutable graph snapshot and bounded overlay/index references rather than cloning the full graph for each candidate closure.
6. WHEN a single candidate impact is evaluated, THE FloodLine SHALL not mutate the shared graph snapshot, Scenario_Overlay, or Stress_Overlay and SHALL release temporary candidate state after evaluation.
7. WHEN a performance check fails, THE Production_Verification SHALL report the failing phase, current revisions, candidate count, and request token without publishing an incomplete result as current.
8. WHEN the synchronous analysis executor exceeds the 2-second p95 route/isolation budget on the Reference_Device, THE FloodLine SHALL route the same freshness-keyed request and result contract through the Analysis_Executor_Contingency, and THE Production_Verification SHALL report the selected executor and measured phase timings.
9. WHEN a request is superseded, a map controller is destroyed, or FloodLine unmounts, THE FloodLine SHALL cancel pending animation work, detach listeners and observers, clear temporary candidate-probe state and obsolete overlay layers/popups, release bounded request resources, and ignore late results that do not match the current State_Freshness_Key.

### Requirement 18: Verify behavior with unit, property, integration, and browser tests

**User Story:** As a maintainer, I want automated evidence for stress semantics and the operator UI, so that a what-if tool cannot silently change routing behavior or lose accessibility at a target viewport.

#### Acceptance Criteria

1. THE FloodLine test suite SHALL include mandatory unit tests for reducer actions, invalid and no-op mutations, revision increments, restore-all, reset-demo, intent parsing, `latestResponse` replacement, response grounding, route-aware labels, popup and Non_Map_Detail_Surface view models, stage-chip states, disruption-banner actions, full gauge detail parity, local gauge-selection behavior, and gauge row activation.
2. THE FloodLine test suite SHALL include mandatory integration tests proving disabled intersections affect both route variants, composite connectivity, KPIs, isolation diagnosis, map selection state, marker lifecycle, stale-result rejection, superseded-result cleanup, and restore/reset scope.
3. THE FloodLine property suite SHALL execute at least 100 bounded generated cases for each required property covering overlay immutability, mutation idempotence, revision monotonicity, stale-result rejection, route exclusion, component conservation, Tarjan determinism, route-aware precedence, grounded response determinism, coordinate isolation, selection parity, responsive layout invariance, and marker lifecycle safety.
4. THE FloodLine property suite SHALL compare Tarjan results against a bounded reference articulation implementation that preserves parallel-edge behavior and SHALL include self-loops, cycles, disconnected graphs, isolated nodes, equal-cost routes, invalid coordinates, and every required unavailable/pending/stale/error/no-route/no-LCC fixture state.
5. THE FloodLine browser suite SHALL verify the four-stage flow, header and revision badge, reset-demo, active disruption banner, individual and restore-all actions, stage chips, top-three quick list, full candidate disclosure, `latestResponse` replacement, 512-character/list bounds, safe intersection and gauge popups, Non_Map_Detail_Surface behavior for invalid coordinates, full GaugeRankingPanel row activation parity, disabled and discovered overlays, legend entries, keyboard semantics, the 1024–1359 CSS override, target viewport behavior, and no horizontal overflow at 1440x900, 1280x800, and 390x844.
6. WHEN `npm run typecheck` is executed, THE Project SHALL complete with exit code 0 without suppressing application errors through a blanket compiler bypass.
7. WHEN `npm run test -- --run` is executed, THE Project SHALL complete with exit code 0 and SHALL report all mandatory FloodLine property, unit, integration, fixture, cleanup, and preflight regression coverage.
8. WHEN `npm exec -- tsx scripts/preflightChokepoints.ts` is executed, THE Preflight_Diagnostic SHALL run without importing React, DOM, Leaflet, or UI components and SHALL report bounded deterministic graph counts, scenario/stress revisions, active-network component/LCC summary, candidate count, first-ten candidate facts, route-aware labels and distance deltas, omitted-coordinate counts, and explicit no-LCC, no-current-route, and probe-failure states.
9. WHEN `npm run build` and production browser verification are executed, THE Project SHALL preserve the audited graph asset, load without uncaught browser errors, and reach a fresh graph-ready state with FloodLine controls disabled until validation completes.
10. THE FloodLine test harness SHALL provide mandatory deterministic fixture injection for graph-unavailable, graph-ready, analysis-pending, stale-retained-values, current-key-error, no-current-flood-safe-route, no-active-LCC, and no-articulation-candidate states, with fixed revisions, endpoints, identifiers, and expected announcements.
11. WHEN a browser, integration, or preflight test injects a Deterministic_Fixture, THE FloodLine SHALL render the injected state without waiting for production timing, network failure, or a live graph mutation, and SHALL preserve the fixture's revisions and typed error or empty reason.
12. IF any mandatory FloodLine verification check fails, THEN THE Production_Verification SHALL report the failing check name, exact command, relevant revisions, candidate context, fixture state, viewport when applicable, and a safe diagnostic without claiming the feature is verified or publishing an incomplete result as current.

### Requirement 19: Resolve free-form intent through optional NVIDIA NIM with deterministic fallback

**User Story:** As an emergency coordinator, I want to phrase an operational request naturally when finite command syntax is inconvenient, while retaining reliable offline behavior for tests and field use.

#### Acceptance Criteria

1. THE NIM_Intent_Adapter SHALL send free-form resolution requests only to the same-origin `/api/nvidia/chat/completions` path, using model `nvidia/nemotron-3.5-super-vl-120b-a12b`, `temperature: 0.1`, `top_p: 0.95`, `max_tokens: 512`, `stream: false`, and `chat_template_kwargs: { enable_thinking: false }`.
2. THE NIM_Intent_Adapter system instruction SHALL restrict output to a JSON object containing a supported `FloodLineIntent` and `intersectionId` as a safe integer or `null`, SHALL provide valid intersection identifiers from the current `GroundedStateSnapshot`, and SHALL prohibit invented metrics, identifiers, actions, or graph facts.
3. WHEN a NIM response contains markdown fences, `<think>` blocks, surrounding whitespace, or an otherwise valid JSON payload, THE NIM_Intent_Adapter SHALL remove only those transport wrappers, parse the JSON, and validate it through the same typed intent schema used by `intentParser.ts` before returning it.
4. THE NIM_Intent_Adapter SHALL enforce a 4000-millisecond request timeout using `AbortSignal` composition or an equivalent cancellation path, and SHALL pass caller cancellation through to the request.
5. WHEN the proxy returns HTTP 503, the network fails, the request times out, JSON parsing fails, schema validation fails, or the model returns an unsupported intent, THE NIM_Intent_Adapter SHALL return `null` without dispatching state changes or fabricating a response.
6. WHEN the operator submits text, THE FloodLine SHALL run `parseFloodLineCommand` first. Exact supported commands SHALL execute immediately without a network request; only an `unknown` result MAY enter a pending NIM resolution state.
7. WHEN NIM returns a valid intent, THE FloodLine SHALL dispatch it through the exact same reducer action path as an equivalent deterministic command and SHALL format the result with the pure `groundedResponse.ts` formatter, preserving the 512-character cap and sole `latestResponse` field. When NIM returns `null`, THE FloodLine SHALL immediately use the deterministic parser fallback response.
8. THE `intentParser.ts` and `groundedResponse.ts` modules SHALL remain pure, deterministic, and free of fetch, model, proxy, API-key, DOM, graph-session, and RelateDB dependencies. Offline, CI, unit, property, and Playwright tests SHALL never require a live NVIDIA key or network request.
9. THE Vite development and preview proxies SHALL expose `/api/nvidia` to `https://integrate.api.nvidia.com/v1` with `changeOrigin: true` and the `/api/nvidia` prefix removed. WHEN `NVIDIA_API_KEY` is set, the proxy SHALL inject `Authorization: Bearer <key>` server-side. WHEN it is unset, the proxy SHALL return HTTP 503 with `{ "error": "NVIDIA_API_KEY_UNSET" }` without contacting the upstream service, and the browser SHALL never receive or leak the key.
10. THE NIM_Intent_Adapter test suite SHALL mock fetch/proxy outcomes for valid JSON, wrappers, invalid schema, 503, timeout, cancellation, network failure, and missing-key fallback, and SHALL assert that all offline tests execute without a live key or upstream request.

## Correctness Properties for Property-Based Testing

1. **Overlay immutability:** For every valid graph, Scenario_Overlay, and valid disabled-set mutation, graph snapshot and Scenario_Overlay values remain unchanged after mutation and candidate evaluation.
2. **Mutation idempotence:** Applying the same valid disable or restore operation twice changes Stress_Revision once and leaves the second operation as a no-op.
3. **Revision monotonicity:** Every applied disabled-set mutation increases Stress_Revision by exactly one; invalid and no-op actions do not change Stress_Revision.
4. **Disabled route exclusion:** Every returned route excludes every Disabled_Intersection and every incident ROAD; Baseline_Route may contain submerged ROAD only when that ROAD is not disabled.
5. **Composite component conservation:** Composite active component sizes sum to composite-active intersections, and active/flooded/disabled accounting equals the total without double-counting intersections disabled and flooded.
6. **Tarjan determinism:** Permuting graph record order, adjacency insertion order, or parallel-edge input order yields the same sorted candidate identifiers and detached counts.
7. **Route-aware precedence:** For every candidate outcome, `hard_cut` outranks `detour`, `detour` outranks `network_bridge`, and no candidate with an unavailable current Flood_Safe_Route receives a route-aware hard-cut label.
8. **Freshness safety:** For every pair of analysis requests with different State_Freshness_Key values, completion of the older request cannot change the state produced by the newer request.
9. **Restore/reset separation:** Restore-all preserves the current scenario and endpoints while clearing disabled intersections; reset-demo restores the documented demo state regardless of prior stress state.
10. **Intent grounding and bounded latest response:** For every supported Intent and equal current state, parsing and response generation are deterministic; every identifier and metric occurs in current state or Verified_Graph; `latestResponse` contains only the latest submission and remains within the response and list bounds.
11. **Coordinate isolation:** Invalid coordinates omit only the affected map item, preserve the item in keyboard/list selection, expose the same facts through the Non_Map_Detail_Surface, and do not change route, KPI, component, or chokepoint results.
12. **Selection parity:** Map, keyboard, quick-list, full-list, and GaugeRankingPanel selection callbacks identify the same typed entity and produce the same selected state, Gauge_Detail_Surface, and local action contract without starting analysis.
13. **Responsive layout invariance:** Rendering at 1440x900, 1280x800, and 390x844 changes arrangement only; stage, revision, selection, `latestResponse`, and analysis values remain equal, the 1024–1359 layout override remains stacked, and document-level horizontal overflow remains absent.
14. **Marker lifecycle safety:** A marker set rendered for one current State_Freshness_Key cannot remain visible after a matching clear, reset, restore-all, stale-result rejection, superseded request, or map destruction transition.
15. **Deterministic fixture behavior:** Injecting each required graph-unavailable, pending, stale, current-key-error, no-route, no-LCC, and no-articulation Deterministic_Fixture produces the fixed revisions, typed status, empty reason, announcement, and recovery action declared by that fixture without relying on timing or network behavior.

## Traceability Matrix

| User request area | Acceptance criteria | Existing design / implementation seam | Verification task coverage |
|---|---|---|---|
| Wide, standard, and mobile layout behavior, including 1024–1359 override | 3.1-3.7, 16.7-16.8, 18.5, 18.12 | `EmergencyLayout`, later responsive CSS override, stable source order, `min-width: 0`, `.scroll-region`, existing `--sidebar-width` token | 8.1, 8.3, 8.4, 10.2, 11.2 |
| FloodLine header, revision badge, and reset | 2.1-2.6, 15.3-15.6 | Panel/header integration, reducer reset transition, status region, deterministic reset fixture | 5.1, 5.3, 8.1, 8.2, 10.1-10.2 |
| Four-stage stepper semantics | 1.1-1.6, 8.1-8.8 | Stage state, selectors, FloodLine panel, injected prerequisite fixtures | 5.1, 5.3, 8.1, 8.3, 10.2 |
| Active disruption banner and individual/restore-all restoration | 5.1-5.7, 15.1-15.5 | Stress reducer actions, announcement model, Disabled_Overlay, cleanup lifecycle | 2.1, 5.1, 5.3, 6.1-6.2, 8.1, 10.1-10.2 |
| Gauge selection, full detail parity, and row activation | 6.1, 6.8, 9.2, 9.6, 10.1-10.10 | Existing local gauge-selection seam, shared Gauge_Detail_Surface, map/list callbacks, row keyboard activation | 3.2-3.3, 6.2-6.4, 8.3-8.4, 10.1-10.2 |
| Stage chips and top-three quick list | 8.1-8.8 | FloodLine selectors and candidate disclosure model | 5.3, 8.1, 8.3, 10.2 |
| Grounded latest response and command input | 12.1-12.10, 15.3, 16.1-16.5 | Finite intent parser, grounded response, sole `latestResponse` state field, status region | 7.1-7.3, 8.1, 8.3, 10.2 |
| Safe intersection and gauge popups, invalid-coordinate detail | 9.1-9.6, 11.6, 18.1, 18.5 | Map selection, shared detail models, Non_Map_Detail_Surface, DOM text rendering | 6.2-6.4, 8.1, 10.2 |
| Discovered chokepoint and disrupted marker styling/lifecycle | 11.1-11.9, 14.1-14.12, 17.9 | `mapLayers`, keyed Leaflet layer sets, chokepoint discovery, route impact, explicit destroy cleanup | 4.1-4.5, 6.1-6.5, 9.1-9.2, 10.1-10.3 |
| Legend entries and non-color meaning | 11.1, 11.7, 16.5 | `StatusSwatch`, map legend, disabled/discovered descriptors | 6.1-6.3, 8.2, 10.2 |
| Accessibility attributes and keyboard parity | 9.5-9.6, 10.3-10.9, 16.1-16.5 | Existing focus ring, live region, labeled controls, keyboard row navigation, local selection action | 6.2-6.5, 8.1-8.4, 10.2 |
| No horizontal overflow and token discipline | 3.5-3.6, 16.6-16.8 | `EmergencyLayout`, bounded scroll regions, `--sidebar-width` and existing design tokens | 8.1-8.4, 10.2 |
| Deterministic unavailable, pending, stale, error, no-route, and no-LCC states | 13.4-13.6, 17.7-17.9, 18.1-18.5, 18.10-18.11 | Deterministic_Fixture injection, reducer freshness guards, executor failure seam, cleanup contract | 1.1-1.2, 5.4-5.5, 9.2, 10.1-10.3 |
| Preflight separation and exact command | 17.7-17.9, 18.7-18.8, 18.12 | `scripts/preflightChokepoints.ts`, pure analysis imports, bounded diagnostic output | 9.1-9.2, 11.1-11.2 |
| Performance budgets and contingency | 17.1-17.9 | phase timings, bounded overlay/index references, Analysis_Executor_Contingency, cleanup hooks | 3.1-3.5, 4.1-4.2, 5.2, 10.3, 11.1-11.2 |
| Optional NVIDIA NIM free-form resolution with deterministic fallback | 19.1-19.10, 18.1, 18.5, 18.7, 18.12 | `nvidiaIntentAdapter.ts`, same-origin Vite dev/preview proxy, pure `intentParser`, pure `groundedResponse`, typed intent schema, pending status | 7.1-7.4, 8.2-8.4, 10.2, 11.1-11.2 |
| Mandatory automated verification and failure reporting | 18.1-18.12, 19.10 | unit, property, integration, browser, fixture, preflight, release verification seams; mocked NIM transport | 1.2, 2.2-2.5, 3.3-3.5, 4.3-4.5, 5.4-5.6, 6.4-6.6, 7.2-7.4, 8.4, 9.2, 10.1-10.3, 11.1-11.2 |

## Verification Scope

The implementation phase shall add or update FloodLine modules behind existing pure analysis, reducer, map, and presentation boundaries. The implementation phase shall not modify `graph-compact.rl`, persist stress overlays, add a graph server, or introduce unrelated application refactors. Optional remote intent resolution is permitted only through the isolated NVIDIA NIM adapter and same-origin Vite proxy defined in Requirement 19; the parser and formatter remain pure and all offline tests use mocked transport or deterministic fallback. The preflight implementation shall remain UI-independent and shall be runnable with the exact command `npm exec -- tsx scripts/preflightChokepoints.ts`.

All unit, property, integration, browser, fixture, cleanup, preflight, and performance checks named in Requirement 18 are mandatory acceptance gates. No test listed in the acceptance criteria is optional or advisory. Browser verification shall exercise all three requested viewports and shall assert current-value semantics, marker cleanup, accessible names and states, bounded `latestResponse` presentation, invalid-coordinate Non_Map_Detail_Surface behavior, full gauge row/detail parity, deterministic injected states, and absence of document-level horizontal overflow. No application code is modified by this requirements-document update.
