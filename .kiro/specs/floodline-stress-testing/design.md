# Design Document: FloodLine Stress Testing

## Overview

FloodLine is an in-memory, route-aware what-if layer over the existing Asheville Flood Response Router. It adds a four-stage guided workflow without changing the verified graph, the RelateDB/WASM session, the existing flood `ScenarioOverlay`, or the meanings of directed routing, weak connectivity, KPIs, gauge ranking, and isolation diagnosis.

The feature has four boundaries:

1. **Scenario and stress state**: the existing flood scenario remains an immutable `ScenarioOverlay`; FloodLine adds a small immutable `StressOverlay` containing disabled intersection IDs and a monotonic stress revision.
2. **Pure analysis**: a composite active-network view combines the scenario overlay and stress overlay at calculation time. It is not a cloned graph and is never written back to RelateDB/WASM.
3. **Application freshness**: the existing request-token and revision guards gain `stressRevision` and endpoint fields. Results are replaced atomically only for the latest `StateFreshnessKey`.
4. **Emergency UI and map projection**: a guided panel, command input, accessible candidate list, and new imperative Leaflet descriptors expose the same reducer actions. The map remains one Leaflet instance with RAF-coalesced rendering.

```mermaid
flowchart LR
  G[ValidatedGraphSession\nimmutable snapshot + indexes] --> S[ScenarioOverlay]
  G --> T[StressOverlay\nimmutable disabled IDs]
  S --> C[Composite active-network predicates]
  T --> C
  C --> R[Baseline + flood-safe routes]
  C --> K[Stress-adjusted components + KPIs]
  C --> D[Isolation diagnosis]
  C --> H[Iterative LCC/Tarjan discovery]
  R --> P[Candidate route probes]
  H --> P
  P --> A[Deterministic impact labels]
  R --> U[AppState + FloodLine panel]
  K --> U
  D --> U
  A --> U
  U --> M[RAF-batched Leaflet overlays]
```

The feature does not add a graph server, an unproxied browser model service, persistent stress state, or new graph properties. Optional free-form intent resolution is isolated to the NVIDIA NIM adapter and Vite proxy contract; core analysis remains deterministic. It uses the existing `GraphSnapshot`, `GraphIndexes`, and typed analysis APIs after graph validation. Feature code never receives a RelateDB handle.

## Architecture

The implementation should extend the following existing files rather than duplicate their behavior:

| Area | Existing seam | Minimal change |
|---|---|---|
| Scenario | `src/scenario/scenarioTypes.ts`, `scenarioController.ts`, `classifyScenario.ts` | Add immutable stress types and pure stress mutations; add composite active predicates without changing flood classification. |
| App state | `src/app/appState.ts`, `appReducer.ts`, `selectors.ts` | Add `floodLine` state, stress-aware freshness keys/actions, and selectors while retaining existing route/KPI panels. |
| Analysis | `analysisTypes.ts`, `connectedComponents.ts`, `routingEngine.ts`, `isolationDiagnosis.ts`, `fragmentationKpis.ts` | Thread an optional stress overlay through existing algorithms; preserve old no-stress behavior. |
| Coordinator | `analysisCoordinator.ts` | Include stress revision and endpoints in request identity; cache scenario-derived values by `(scenarioOverlay, stressOverlay)`. |
| Chokepoints | new `src/analysis/chokepointDiscovery.ts`, `routeImpact.ts` | Add iterative multigraph Tarjan discovery and candidate route probes over the same dense graph/indexes. |
| Map | `mapLayers.ts`, `leafletController.ts`, `MapView.tsx`, `mapSelection.ts` | Add disabled and discovered descriptors, panes, popups, keyboard selection, and layer-set lifecycle handling. |
| FloodLine UI | new `src/features/floodline/FloodLinePanel.tsx`, `intentParser.ts`, `groundedResponse.ts` | Render stages, stress actions, candidate list, impact details, finite command input, and bounded responses. |
| Layout | `src/ui/EmergencyLayout.tsx` and `src/styles/emergency.css` | Add one `floodLine` slot in existing source/keyboard order and responsive panel styling. |
| Tests | `tests/unit`, `tests/property`, `tests/integration`, `tests/browser` | Add pure, cross-layer, property, and browser coverage without changing the RelateDB boundary. |

All new pure analysis modules import only typed data, scenario types, and existing analysis helpers. They do not import React, Leaflet, `@relate/relate-wasm`, or scripts.

## Components and Interfaces

FloodLine is composed of a pure stress controller, a composite analysis adapter, an extended analysis coordinator, a reducer-owned state slice, pure intent/response functions, a presentational panel, and imperative map layer sets. The public interfaces in this document are the seams between those components: graph data enters through `ValidatedGraphSession`, user actions enter through `AppAction`, analysis enters through `AnalysisRequest`, and map data leaves React as plain descriptors. No component crosses the RelateDB/WASM boundary or owns mutable graph data.

## Data models

### Stress overlay and composite activity

`src/scenario/scenarioTypes.ts` gains these immutable models:

```ts
export interface StressOverlay {
  readonly revision: number;
  /** Sorted, deduplicated, frozen audited Intersection IDs. */
  readonly disabledIntersectionIds: readonly IntersectionId[];
  readonly disabledIntersectionSet: ReadonlySet<IntersectionId>;
}

export interface CompositeOverlay {
  readonly scenario: ScenarioOverlay;
  readonly stress: StressOverlay;
}

export type StressMutationErrorCode =
  | "UNKNOWN_INTERSECTION"
  | "INVALID_INTERSECTION_ID"
  | "ALREADY_DISABLED"
  | "NOT_DISABLED";

export interface StressMutationError {
  readonly code: StressMutationErrorCode;
  readonly intersectionId: unknown;
  readonly message: string;
}
```

The array is the serializable/display form. The set is a frozen read-only lookup created once per accepted mutation. Neither is exposed as a mutable `Set`; callers cannot mutate the previous overlay. A fresh graph session starts with revision `0` and an empty overlay. A valid set change increments the revision exactly once. Invalid and no-op transitions return the identical prior state.

`src/scenario/stressController.ts` should contain the small pure controller and be re-exported from `scenarioController.ts` for the scenario subsystem's public boundary:

```ts
export interface StressTransition {
  readonly status: "applied" | "unchanged" | "rejected";
  readonly overlay: StressOverlay;
  readonly error: StressMutationError | null;
}

export interface StressController {
  createInitialOverlay(): StressOverlay;
  disable(overlay: StressOverlay, id: unknown): StressTransition;
  restore(overlay: StressOverlay, id: unknown): StressTransition;
  restoreAll(overlay: StressOverlay): StressTransition;
}
```

`classifyScenario.ts` remains responsible for flood state. It adds pure predicates that read both dimensions without materializing a full overlay:

```ts
export interface CompositeActivity {
  readonly scenario: ScenarioOverlay;
  readonly stress: StressOverlay;
}

export function isCompositeIntersectionActive(activity: CompositeActivity, id: IntersectionId): boolean;
export function isCompositeRoadActive(activity: CompositeActivity, road: RoadRecord): boolean;
export function incidentRoadOrdinals(activity: CompositeActivity, indexes: Pick<GraphIndexes, "incidentRoadsByIntersection">): readonly number[];
```

A node is composite-active only when its scenario state is `active` and it is not disabled. A road is composite-active only when its scenario status is not `submerged`, both endpoints are composite-active, and neither endpoint is disabled. `ScenarioOverlay.nodeState` and `roadState` remain untouched. The audited source `component_id` is never used as a replacement for composite component IDs.

### Freshness and result bundle

`src/app/appState.ts` extends the current `AnalysisKey`:

```ts
export interface StateFreshnessKey {
  readonly scenarioRevision: number;
  readonly stressRevision: number;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
}

export type AnalysisKey = StateFreshnessKey;

export interface LatestResponse {
  readonly commandText: string;
  readonly responseText: string;
  readonly intentKind: Intent["kind"] | "unsupported";
  readonly responseId: string;
}

export interface GaugeDetailSurface {
  readonly gaugeId: GaugeId;
  readonly linkedIntersectionId: IntersectionId;
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly rank: number;
  readonly simulatedImpact: number;
  readonly scenarioStatus: string;
  readonly disabled: boolean;
  readonly selected: boolean;
  readonly coordinatesAvailable: boolean;
}

export interface FloodLineState {
  readonly stage: GuidedStage;
  readonly stress: StressOverlay;
  readonly selectedCandidateId: IntersectionId | null;
  readonly selectedGaugeId: GaugeId | null;
  readonly selectedGaugeDetail: GaugeDetailSurface | null;
  readonly candidates: ChokepointResult | null;
  readonly impacts: RouteAwareImpactResult | null;
  readonly pending: boolean;
  readonly error: FloodLineError | null;
  readonly intentText: string;
  /** The only response field; a new command atomically replaces the prior pair. */
  readonly latestResponse: LatestResponse | null;
}
```

The existing `scenario`, `kpis`, `ranking`, `baselineRoute`, `floodSafeRoute`, and `diagnosis` fields remain available to existing panels. They are accepted and displayed only under the shared `analysisKey`; FloodLine results carry the same key. This avoids a second result cache and keeps the current route/KPI components reusable.

`FloodLineAnalysisResult` is the atomic coordinator payload. Gauge ranking is the existing result contract, and gauge selection remains a local action rather than an analysis request:

```ts
export interface FloodLineAnalysisResult {
  readonly key: StateFreshnessKey;
  readonly kpis: KpiResult<LiveKpis>;
  readonly ranking: GaugeRankingResult;
  readonly baselineRoute: RouteOutcome | null;
  readonly floodSafeRoute: RouteOutcome | null;
  readonly diagnosis: IsolationDiagnosis | null;
  readonly chokepoints: ChokepointResult;
  readonly impacts: RouteAwareImpactResult;
  readonly durationMs: number;
  readonly timings: FloodLineAnalysisTimings;
}

export interface GaugeSelectionState {
  readonly gaugeId: GaugeId | null;
  readonly detail: GaugeDetailSurface | null;
}
```

The existing `RouteResult`, `NoRouteResult`, and `IsolationDiagnosis` gain `stressRevision`. `LiveKpis`, `GaugeRankingResult`, `ChokepointResult`, and `RouteAwareImpactResult` each carry a `StateFreshnessKey` or its scenario/stress subset. Existing `GaugeRankingRow` fields stay unchanged; the wrapper carries the revision stamp. Every accepted result therefore has an explicit freshness identity even if its numerical content is unchanged by a closure. The selected gauge is not part of `FloodLineAnalysisResult` and never changes its key.

`LiveKpis` adds `disabledIntersections` and `disabledFloodedIntersections`. `activeIntersections`, component count, largest component, fragmentation, and flooded-road metrics are calculated over the composite network. `floodedIntersections` continues to mean scenario-flooded intersections, so the conservation relation is explicit:

```text
active + floodedScenario + disabledOnly = total
where disabledOnly = disabledIntersections - disabledFloodedIntersections
```

### Chokepoint and impact models

`src/analysis/chokepointDiscovery.ts` exports:

```ts
export interface ChokepointCandidate {
  readonly intersectionId: IntersectionId;
  readonly lccSize: number;
  readonly detachedCount: number;
  /** Percentage of other LCC members detached, in [0, 100]. */
  readonly detachedPercentage: number;
  /** `[-detachedCount, intersectionId]`; used only for deterministic sorting. */
  readonly rankKey: readonly [number, number];
  readonly scenarioRevision: number;
  readonly stressRevision: number;
}

export interface ChokepointResult {
  readonly key: StateFreshnessKey;
  readonly lccId: string | null;
  readonly lccSize: number;
  readonly candidates: readonly ChokepointCandidate[];
  readonly status: "available" | "empty";
  readonly reason: "no-active-lcc" | "no-articulation-candidates" | null;
}
```

The percentage denominator is `max(1, lccSize - 1)`, because the candidate itself is removed and the remaining LCC members are the population that can be detached. A singleton LCC consequently has zero detached percentage and no candidate.

`src/analysis/routeImpact.ts` exports:

```ts
export type RouteAwareImpactLabel =
  | "hard_cut"
  | "detour"
  | "network_bridge"
  | "no-significant-route-impact"
  | "unavailable";

export interface RouteAwareImpact {
  readonly candidateId: IntersectionId;
  readonly label: RouteAwareImpactLabel;
  readonly currentDistanceM: number | null;
  readonly replacementDistanceM: number | null;
  readonly distanceDeltaM: number | null;
  readonly detachedCount: number;
  readonly detachedPercentage: number;
  readonly reason: "no-current-flood-safe-route" | "candidate-closure" | "analysis-failed" | null;
  readonly key: StateFreshnessKey;
}

export interface RouteAwareImpactResult {
  readonly key: StateFreshnessKey;
  readonly impacts: readonly RouteAwareImpact[];
  readonly complete: boolean;
}
```

The list is in candidate order. Impact labels never reorder the discovery ranking.

## Scenario, reducer, and selector design

### Actions and transitions

`AppAction` gains explicit FloodLine actions:

```ts
| { type: "FLOODLINE_SELECT_STAGE"; stage: GuidedStage }
| { type: "FLOODLINE_DISABLE_INTERSECTION"; intersectionId: unknown }
| { type: "FLOODLINE_RESTORE_INTERSECTION"; intersectionId: unknown }
| { type: "FLOODLINE_RESTORE_ALL" }
| { type: "FLOODLINE_RESET_DEMO" }
| { type: "FLOODLINE_SELECT_CANDIDATE"; intersectionId: IntersectionId | null }
| { type: "FLOODLINE_SELECT_GAUGE"; gaugeId: GaugeId | null; source: "map" | "ranking" | "keyboard" }
| { type: "FLOODLINE_SET_INTENT_TEXT"; text: string }
| { type: "FLOODLINE_APPLY_INTENT" }
| { type: "ANALYSIS_COMPLETED"; token: number; result: FloodLineAnalysisResult }
| { type: "ANALYSIS_FAILED"; token: number; key: StateFreshnessKey; error: AnalysisError }
```

The existing scenario and endpoint actions continue to dispatch through their current paths. `FLOODLINE_SELECT_GAUGE` is the existing local Gauge_Selection seam: it updates only `selectedGaugeId` and `selectedGaugeDetail`, and never starts analysis.

`GRAPH_READY` creates the empty stress overlay, stage `baseline`, and the existing Helene demo scenario/endpoints. Stage selection changes only `floodLine.stage`. A valid disable/restore transition changes only the stress overlay plus invalidated derived fields. A failed or no-op stress mutation preserves all prior analysis references. `FLOODLINE_SELECT_CANDIDATE` never triggers analysis; it changes selection only when the ID is in the accepted candidate result. `FLOODLINE_SELECT_GAUGE` delegates to the existing local `selectGauge`/Gauge_Selection seam. It resolves the row from the current ranking, builds `Gauge_Detail_Surface` once, updates only `selectedGaugeId` and `selectedGaugeDetail`, and preserves `Scenario_Revision`, `Stress_Revision`, pending state, and current-key analysis results. If a current result replaces ranked rows and the selected gauge ID is absent, the reducer clears the selection and issues an explicit unavailable announcement.

A valid scenario, endpoint, or stress change performs this reducer transition:

1. update the scenario/stress/endpoints and freshness key;
2. clear `baselineRoute`, `floodSafeRoute`, `diagnosis`, chokepoints, and route-aware impacts from current presentation;
3. retain `kpis` and ranking with the existing stale marker, now keyed by both revisions;
4. clear `pendingAnalysis` and `failedAnalysisKey` for the old key;
5. announce that analysis for the new scenario/stress revision is pending.

`FLOODLINE_RESTORE_ALL` increments stress revision once only when the disabled set is non-empty. It preserves the current scenario and endpoints. An empty restore-all is an identity state transition with a polite announcement that no closures were present.

`FLOODLINE_RESET_DEMO` is a single deterministic reducer transition. It applies `DEFAULT_PRESET_ID` through the cached `ScenarioController`, clears the stress set, resolves `resolveDemoEndpoints`, sets stage `baseline`, clears selected candidate, selected gauge detail, and `latestResponse`, and invalidates current analysis. It does not call `location.reload`, recreate the graph session, or call RelateDB. If either documented endpoint is absent, it leaves that endpoint null and stores a typed fallback message while keeping phase `ready`/`analysis`.

### Selectors

`src/app/selectors.ts` adds pure selectors:

- `floodLineView(state)`: stage, prerequisites, stress count, current revisions, pending/error status, and available actions;
- `disabledIntersectionOptions(state, graph)`: ascending audited IDs with disabled status and coordinate text;
- `visibleChokepoints(state)`: first ten candidates plus `hasMore` and the complete ordered list for disclosure;
- `selectedChokepointView(state, graph)`: candidate facts, scenario status, disabled status, coordinate text, and impact details;
- `floodLineIsStale(state)`: compares both scenario and stress revisions, endpoint IDs, and analysis token state;
- `groundedStateSnapshot(state, graph)`: the read-only facts permitted to the intent response generator.

The existing `isStale`, `routesView`, `diagnosisView`, and `needsAnalysis` selectors compare `stressRevision` in addition to scenario revision. `routesView` continues to withhold old route data during pending analysis. KPI/ranking panels retain the current stale-value behavior and add the stress revision label and disabled-intersection metric.

## Analysis coordinator and algorithm flow

### Request identity and caching

`AnalysisRequest` becomes:

```ts
export interface AnalysisRequest {
  readonly overlay: ScenarioOverlay;
  readonly stress: StressOverlay;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
}
```

`AnalysisCoordinator` tracks `latestRequestToken`, `latestScenarioRevision`, and `latestStressRevision`. `isCurrent` compares all three, while the reducer also checks origin and destination. The coordinator still yields before work, skips superseded requests before execution, catches executor errors, and returns `fresh`, `stale`, or `error` rather than rejecting.

The synchronous executor caches `ScenarioDerived` by object identity of both overlay dimensions. Changing only endpoints reuses composite components, KPIs, ranking, and discovery. Changing stress recomputes composite components and discovery but reuses the immutable snapshot and dense routing graph. The route engine cache key becomes `(scenarioRevision, stressRevision, originId, destinationId, routeKind)` and is invalidated when either overlay object changes.

### Composite routing, components, KPIs, and diagnosis

`connectedComponents.ts` accepts a `CompositeActivity` or an optional `stress` parameter. Its union-find and BFS stay iterative. Existing callers without stress use an empty overlay and produce the same values as before. `isRoadActive` checks disabled endpoints before scenario road status.

`shortestPath.ts` and `routingEngine.ts` retain directed Dijkstra, `ROAD.length_m` costs, stable ordinal tie-breaking, and frontier-road behavior:

- Baseline considers dry, frontier, and submerged roads, but skips a disabled endpoint and every road incident to a disabled endpoint.
- Flood-safe considers dry and frontier roads, skips submerged roads, and also skips all disabled incident roads.
- Route metrics still read status from the flood `ScenarioOverlay`, so a baseline route can report submerged roads while never traversing a disabled node.

`isolationDiagnosis.ts` receives the composite activity and stamps both revisions. It keeps directed origin reachability, reverse destination reachability, weak component IDs, blocking-road ordering, and verified source component count unchanged. `fragmentationKpis.ts` derives stress-adjusted component metrics and the new disabled counts. `gaugeRanking.ts` retains its existing flood one-hop calculation and deterministic order; its wrapper is stamped with the current stress revision even when closure topology does not change the ranking values.

### Iterative Tarjan discovery

The discovery input is the composite active network. First compute weak components with the existing union-find. Choose the LCC by descending component size, then by the smallest member intersection ID. If no active node exists, return `empty/no-active-lcc`.

Build an undirected multigraph view of only the selected LCC. Each directed ROAD becomes one undirected edge keyed by its stable `ordinal`; self-loops are ignored for articulation purposes, and parallel roads remain separate edge identities. Do not clone `RoadRecord` objects.

Use an explicit stack of DFS frames rather than recursion:

```ts
interface TarjanFrame {
  readonly node: IntersectionId;
  readonly parent: IntersectionId | null;
  readonly parentEdgeOrdinal: number | null;
  nextEdgeIndex: number;
  childCount: number;
}
```

Maintain `discoveryTime`, `lowLink`, `parent`, `parentEdge`, and subtree sizes. On a tree-edge completion, update the parent low-link and calculate the child subtree contribution when `lowLink[child] >= discoveryTime[parent]`. For a non-root candidate, the detached count is the sum of those separated child subtrees. For a root, the removal separates all child subtrees when it has at least two children; the detached count is the LCC size minus one. Emit only candidates with detached count greater than zero. Sort by descending detached count then ascending candidate ID. This is deterministic even when record, adjacency, or parallel-edge input order changes.

### Route-probing strategy

Route-aware impact is evaluated over the deduplicated union of emitted LCC articulation candidates and every intermediate intersection along the current flood-safe route. The executor performs one current flood-safe route search first, extracts intermediate Intersection IDs, unions them with emitted articulation candidate IDs, and probes each unique ID in deterministic Intersection-ID order. If it is unavailable, it skips candidate route probes and emits `unavailable/no-current-flood-safe-route` route-aware fields while retaining Tarjan detached counts and `network_bridge` data where applicable.

When a current flood-safe route exists, each union-member probe calls the routing engine with a temporary `blockedIntersectionId` predicate. The predicate rejects the candidate node and any incident road; it does not clone `GraphSnapshot`, `ScenarioOverlay`, `StressOverlay`, adjacency, or dense arrays. The current route distance is retained as the baseline for the 500-meter policy. A replacement route is complete or an explicit no-route result; a probe never returns a partial path. This route-intermediate probing is required for loop corridor bottlenecks such as verified fixture `169723693`, which may be a detour candidate without being a global articulation point, while global cut vertices such as `169596451` remain in the same ranked result set.

Probe classification is deterministic and has this precedence:

1. no replacement flood-safe route: `hard_cut`, with current distance and no replacement distance;
2. replacement distance minus current distance is at least `500`: `detour`, with both distances and delta;
3. the candidate is an emitted articulation point with positive detached count: `network_bridge`, with detached count and percentage;
4. otherwise: `no-significant-route-impact`.

A candidate equal to either endpoint goes through the same blocked-node predicate and therefore becomes `hard_cut` when endpoint reachability disappears. If route-aware probing throws, the coordinator returns an analysis error for the current key rather than assigning a guessed label. Phase timings record map warm render, KPI paint, components, discovery, base routing, union construction, probes, total analysis, executor, and cleanup. The release go/no-go check runs at least 30 warm samples on the Reference_Device: map warm-render p95 must be `<=100ms`, KPI paint p95 `<=500ms`, route/isolation completion p95 `<=2000ms`, and complete chokepoint discovery p95 `<=2000ms`. A synchronous executor is **GO** only when all four thresholds pass and no sample publishes an incomplete result. If the route/isolation p95 exceeds 2000ms, the same freshness-keyed `AnalysisRequest` and `FloodLineAnalysisResult` contract is routed through `Analysis_Executor_Contingency` (a Web Worker) and the executor plus phase timings are reported. The contingency is **GO** only if the worker route/isolation p95 is `<=2000ms` and all other thresholds still pass; otherwise verification is **NO-GO**, reports the failing phase and measured p95, and never publishes incomplete results.

### Deterministic fixture and preflight seams

The test harness injects a `DeterministicFixture` at the state boundary, not through timing or browser failure:

```ts
export type DeterministicFixtureKind =
  | "graph-unavailable"
  | "graph-ready"
  | "analysis-pending"
  | "stale-retained-values"
  | "current-key-error"
  | "no-current-flood-safe-route"
  | "no-active-lcc"
  | "no-articulation-candidate";

export interface DeterministicFixture {
  readonly kind: DeterministicFixtureKind;
  readonly scenarioRevision: number;
  readonly stressRevision: number;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
  readonly expectedAnnouncement: string;
  readonly expectedReason: string | null;
  readonly expectedRecovery: readonly ("retry" | "reload" | "restore-all" | "reset-demo")[];
  readonly graphSession: ValidatedGraphSession | null;
  readonly analysis: FloodLineAnalysisResult | null;
}

export interface FloodLineHarnessOptions {
  readonly fixture?: DeterministicFixture;
  readonly analysisExecutor?: AnalysisExecutor;
  readonly mapControllerFactory?: MapControllerFactory;
}
```

`createFloodLineHarness(options)` injects the fixture into reducer initialization and the analysis executor seam. Browser, integration, and preflight tests use fixed IDs, revisions, endpoint values, typed errors, empty reasons, and announcements from the fixture. A fixture never waits for production scheduling, network failure, a live graph mutation, or a real map render; the reducer still applies the same freshness and cleanup rules. The harness exposes the selected executor and phase timings so tests can assert both synchronous and contingency behavior.

`src/analysis/preflightAnalysis.ts` is the UI-independent preflight seam. It accepts a validated graph session, scenario preset, stress overlay, endpoints, and an optional deterministic analysis executor, then returns a bounded diagnostic DTO containing graph counts, revisions, active component/LCC summary, candidate count, first-ten candidate facts, route-aware labels/deltas, omitted-coordinate counts, and explicit no-LCC, no-current-route, and probe-failure states. It imports only graph/session, scenario, and analysis modules; it must not import React, DOM, Leaflet, `MapView`, `App`, or any UI component. The exact command is:

```text
npm exec -- tsx scripts/preflightChokepoints.ts
```

`scripts/preflightChokepoints.ts` is a thin CLI adapter that calls `preflightAnalysis` and prints the bounded DTO. The command is the required preflight check and is also injected into the test harness as a process-level smoke test; no alternate UI-driven preflight is permitted.

## Map controller and layer design

### Descriptors and panes

`mapLayers.ts` adds two panes above flood roads and below selection markers:

- `stressPane`: disabled intersections and incident-road exclusion cues;
- `discoveryPane`: discovered chokepoint markers.

Each descriptor includes a textual label and non-color cue:

```ts
export interface DisabledIntersectionDescriptor {
  readonly kind: "disabled-intersection";
  readonly intersectionId: IntersectionId;
  readonly lat: number;
  readonly lon: number;
  readonly shape: "square-cross";
  readonly label: string;
}

export interface ChokepointDescriptor {
  readonly kind: "chokepoint";
  readonly intersectionId: IntersectionId;
  readonly lat: number;
  readonly lon: number;
  readonly label: RouteAwareImpactLabel | "unavailable";
  readonly rank: number;
  readonly detachedCount: number;
  readonly dashArray: string;
}
```

`buildDisabledIntersectionDescriptors` and `buildChokepointDescriptors` sort IDs before projection, skip only invalid coordinates, and return skipped counts. Disabled incident roads are projected as a separate dashed/crosshatched `DisabledRoadDescriptor` in `stressPane`; their underlying scenario status remains available in the ordinary road descriptor. The map legend adds text for the square-cross disabled marker, excluded-road hatch, and candidate marker shapes. No meaning relies on color alone.

The normal viewport query remains the source of visible graph candidates. Disabled incident ordinals and the selected candidate are added to the existing priority sets so a relevant overlay remains visible when the graph mesh is thinned. Invalid-coordinate candidates remain in list and keyboard models, with omission counts reported beside the map.

### Leaflet lifecycle

`LeafletController` adds keyed layer sets for disabled roads, disabled markers, and chokepoints. The constructor creates their groups and renderers once. `destroy()` clears all sets, removes listeners, cancels the pending RAF, and removes the Leaflet map exactly as it does for current layers.

`MapControllerInputs` gains `disabledIntersectionIds`, `chokepoints`, and `selectedChokepointId`. `MapControllerCallbacks` gains `onSelectChokepoint`. `update()` increments selection version for candidate/disabled selection changes and requests a scenario render when the stress overlay or candidate set changes. `runRender()` continues to choose one frame, query the padded viewport, build descriptors, diff keyed layers, publish counts, and record the existing warm-render timing. Viewport changes can alter visible descriptors only; they cannot reorder candidate data or mutate analysis state.

The map click handler first checks whether the nearest audited intersection is a discovered candidate. If so, it dispatches `onSelectChokepoint` and opens a candidate popup. Otherwise it preserves current gauge/intersection selection behavior. The candidate popup is built with DOM nodes and `textContent`, not interpolated HTML, and includes ID, coordinates or `coordinates unavailable`, scenario status, disabled status, detached count, label, and route delta when available.

`MapView.tsx` passes the new plain props, renders the new legend entries and omission summary, and adds keyboard controls for selecting the first/next candidate and the selected candidate's detail. The list control uses the same callback and identifier as map selection. No React element is created per road or per graph intersection.

## FloodLine panel, intent parsing, and layout

### Finite intent boundary

`src/features/floodline/intentParser.ts` is a pure parser with no dispatch, graph access, Cypher, `eval`, or remote call. It normalizes surrounding whitespace and case and accepts only documented patterns:

- `baseline`, `stress`, `discover`, `decide`, or `go to <stage>`;
- `status`, `show status`;
- `route`, `route status`, `show route`;
- `chokepoints`, `list chokepoints`, `show chokepoints`;
- `disable intersection <safe integer>`;
- `restore intersection <safe integer>`;
- `restore all`;
- `reset demo`.

The typed result is either a finite `Intent` union or `{ kind: "unsupported"; reason; examples }`. Numeric parsing requires a decimal safe integer and does not coerce arbitrary text. Unknown IDs are left for the reducer's typed validation path, so visible and command actions share exactly the same rules.

`src/features/floodline/groundedResponse.ts` accepts only a `GroundedStateSnapshot` built by selectors. It formats facts from current graph records, current scenario/stress state, current routes, current diagnosis, current KPIs, and current chokepoints. Pending, stale, unavailable, missing-coordinate, and no-route values are named explicitly. It does not infer roads, statuses, distances, or candidates absent from that snapshot.

Responses are capped by Unicode code points at 512 characters. Candidate/status lists include at most 10 entries and append an explicit `... more available` indicator when truncated. Identical normalized input and equal snapshots produce equal typed intents and exact response text.

### Optional NVIDIA NIM intent adapter

`src/features/floodline/nvidiaIntentAdapter.ts` is the only module allowed to perform remote intent resolution. It exports:

```ts
resolveIntentWithNemotron(
  input: string,
  snapshot: GroundedStateSnapshot,
  signal?: AbortSignal,
): Promise<FloodLineIntent | null>
```

The adapter posts to `/api/nvidia/chat/completions` with model `nvidia/nemotron-3.5-super-vl-120b-a12b`, `temperature: 0.1`, `top_p: 0.95`, `max_tokens: 512`, `stream: false`, and `chat_template_kwargs: { enable_thinking: false }`. Its system prompt supplies the valid Intersection IDs from `snapshot` and requires exactly `{ "intent": <supported FloodLineIntent>, "intersectionId": <number | null> }`; it prohibits invented identifiers, metrics, or graph facts. The adapter removes optional markdown fences and `<think>` blocks before parsing, then validates the result through the same typed schema used by `intentParser.ts`. A 4000ms timeout is composed with the caller's `AbortSignal`.

Any HTTP 503, missing-key response, network error, timeout, cancellation, malformed wrapper, invalid JSON, or schema failure returns `null`. The adapter never dispatches, formats a response, or changes application state. `intentParser.ts` and `groundedResponse.ts` remain pure and deterministic and contain no fetch, model, proxy, API-key, DOM, graph-session, or RelateDB imports.

`vite.config.ts` configures both `server.proxy` and `preview.proxy` for `/api/nvidia` to target `https://integrate.api.nvidia.com/v1`, with `changeOrigin: true` and a rewrite removing the `/api/nvidia` prefix. The proxy `configure` hook injects `Authorization: Bearer ${process.env.NVIDIA_API_KEY}` only when the key exists. When it does not, a local middleware returns HTTP 503 and `{ "error": "NVIDIA_API_KEY_UNSET" }` before proxy forwarding. The key is read only by the Vite process and is never exposed through client environment variables or response data.

FloodLine submission first calls `parseFloodLineCommand(input)`. Supported exact commands execute immediately with no network request. Only an `unknown` result enters a subtle pending state and calls the adapter. A valid NIM intent goes through the same reducer action and `groundedResponse` path as a deterministic command. A `null` adapter result produces the deterministic unsupported/help response without changing state. Tests mock `fetch` and proxy outcomes, so offline and CI runs never require a live NVIDIA key or upstream connection.

### Panel and application integration

`FloodLinePanel.tsx` is a plain-props component built with `Panel` from `EmergencyLayout`. It contains:

- a four-step stage navigation group with the active step, prerequisites, and disabled unavailable actions;
- a stress control for a typed intersection ID, disable/restore actions, a disabled-count summary, restore-all, and reset-demo;
- a Discover list showing ten candidates by default, a disclosure for all candidates in unchanged order, and keyboard-focusable candidate buttons;
- a Decide detail section with scenario/disabled status, detached metrics, route-aware label, route distances, and the 500-meter policy;
- a command input, exact-command fast path, optional NIM pending indicator, and grounded response region with supported-command examples;
- pending, stale, empty, unavailable, and error notices with retry/reload actions where applicable.

Every mutation callback dispatches the corresponding reducer action. The parser callback dispatches the same action as the visible control. The panel never invokes analysis functions directly.

`EmergencyLayout.tsx` gains an optional `floodLine` slot rendered first in the right-side panel source order after the scenario controls, or immediately before controls if the final product order places the guided flow first. The chosen order must be identical at all breakpoints. The existing `Slot` helper, `min-width: 0`, `.scroll-region`, focus ring, and narrow-screen grid rules are reused. `emergency.css` adds only FloodLine-specific panel/list styles and a non-overflowing candidate list; it does not introduce fixed page widths.

`App.tsx` derives FloodLine view models, wires dispatch callbacks, passes candidates and disabled IDs into `MapView`, and leaves the existing route, diagnosis, KPI, gauge, graph status, and loader panels in place. `StatusRegion` remains the single live announcement mechanism. Restore-all, reset-demo, invalid ID, pending analysis, stale result, and analysis failure messages use the existing polite/assertive priority conventions.

## Error Handling

- **Graph unavailable or invalid**: FloodLine is not rendered as enabled. Existing graph status controls remain disabled until validation succeeds; no stress overlay is created against a partial graph.
- **Invalid stress ID**: return `INVALID_INTERSECTION_ID` for non-safe integers and `UNKNOWN_INTERSECTION` for safe IDs absent from `intersectionById`. Preserve the previous overlay and results and announce the typed message.
- **Duplicate disable or restore of an enabled node**: return `ALREADY_DISABLED` or `NOT_DISABLED` as a no-op, with no revision bump.
- **No LCC/articulation**: return a complete empty `ChokepointResult` with `reason`; do not fabricate a candidate or display a route-aware label.
- **No current flood-safe route**: keep global detached counts and bridge classification; set route-aware label to `unavailable` with `no-current-flood-safe-route`. Do not label every candidate `hard_cut`.
- **Candidate probe failure/current analysis failure**: reject the whole result for the current freshness key. Retain previous scenario-wide KPI/ranking values with an out-of-date marker, keep route/diagnosis/chokepoint/impact presentation absent, and expose retry/reload recovery through the existing analysis error panel.
- **Missing demo endpoints**: reset-demo stays graph-ready, leaves the missing endpoint unset, and announces the documented fallback reason.
- **Invalid map coordinates**: omit only the affected map descriptor. Keep the candidate/disabled item in list and keyboard selection and show `coordinates unavailable` plus the omission count.
- **Stale completion**: the coordinator returns `stale`; the reducer ignores it without changing current results or announcing route availability.

No fallback substitutes a guessed graph value, changes a scenario status, or writes to RelateDB/WASM.

## Performance and resource plan

The implementation preserves one immutable snapshot, one `GraphIndexes` object, one dense routing graph per index object, and bounded overlay/index references. A stress mutation copies only the sorted disabled-ID list and lookup set. Candidate evaluation holds one temporary blocked-node predicate and one result object at a time.

Hot-path rules:

- compute composite components once per `(scenarioOverlay, stressOverlay)` and share them with KPIs, diagnosis, and Tarjan;
- use existing sorted adjacency and stable ordinals; never sort the 46,401 roads inside every candidate probe;
- use iterative union-find, BFS, Dijkstra, and Tarjan; no production call stack grows with graph size;
- route-probe the deduplicated union of emitted articulation candidates and intermediate intersections on the current flood-safe route, reuse the dense graph and route cache, and discard the temporary predicate after each probe;
- keep map updates in the current `requestAnimationFrame` batch and keyed layer sets;
- record phase timings for KPI paint, base routing, isolation, Tarjan, candidate probes, total analysis, executor, cleanup, and map warm render; the release check uses at least 30 warm samples and the p95 thresholds defined above;
- make a measurable executor go/no-go decision: synchronous is preferred when route/isolation and discovery p95 are each `<=2000ms`; otherwise use `Analysis_Executor_Contingency`, report selected executor and all p95 phase timings, and fail verification if the worker does not meet the same route/isolation budget;
- retain the current analysis executor seam so the Worker can run the same request/result contract without changing reducer freshness or latest-response semantics.

A performance failure is reported with the current scenario/stress revisions, candidate count, completed phase, and request token. It never publishes an incomplete candidate list as current.

## Testing Strategy

### Unit tests

Add focused tests for:

- stress controller validation, immutable set identity, revision increments, duplicate/no-op operations, restore-all, and reset-demo;
- composite activity and route filters, including disabled endpoints, submerged baseline roads, frontier safe roads, self-loops, and parallel roads;
- KPI disabled/flooded conservation and unchanged-value behavior;
- iterative Tarjan LCC selection, detached counts, rank order, empty reasons, and route-aware precedence;
- intent grammar, normalization, unknown IDs, deterministic response grounding, 512-character/list caps, NIM adapter schema validation and wrapper stripping, 4000ms timeout/cancellation, 503/network/invalid-response fallback, mocked proxy behavior, and popup/list view models;
- reducer actions, matching/mismatching freshness keys, atomic result replacement, stale markers, and announcement scope.

### Property tests

Add `fast-check` suites under `tests/property` with `numRuns: 100` or greater for every property. Use bounded graph generators from `src/testFixtures/graphGenerators.ts`, add multigraph/self-loop generators, and compare Tarjan output with a brute-force reference articulation implementation. Each property test includes a comment in the required form, for example:

```text
Feature: floodline-stress-testing, Property 6: Tarjan determinism
```

Generated cases include record-order permutations, disconnected graphs, isolated nodes, equal-cost routes, invalid coordinates, overlapping flooded/disabled nodes, and superseded requests.

### Integration tests

Add a fixture-session suite that proves one disabled node changes baseline and flood-safe routes, composite weak components, stress KPIs, isolation diagnosis, candidate discovery, map selection state, and stale-result rejection. Add an executor-failure case proving KPI/ranking retention and route/discovery clearing. Keep the RelateDB integration limited to the existing validated-session boundary; no new query or WASM handle is introduced.

### Browser tests

Add Playwright coverage for the four stages, exact-command fast path, optional NIM pending and deterministic fallback, prerequisites, keyboard candidate selection, disabled/discovered map overlays, candidate popup content, coordinate omissions, restore-all versus reset-demo, pending/stale/error status, finite intent commands, and horizontal overflow at 320, 768, 1440, and 2560 CSS pixels. Extend the existing performance suite for KPI paint, route/isolation completion, Tarjan completion, and warm viewport p95.

### Release verification

Run, without compiler bypasses:

```text
npm run typecheck
npm run test -- --run
npm exec -- tsx scripts/preflightChokepoints.ts
npm run build
npm run verify:production
```

The production checks must preserve the audited graph asset, load the RelateDB/WASM bundle without uncaught errors, keep FloodLine disabled until graph validation, and report failing check name, request token, revisions, and candidate context without claiming verification succeeded.

## UI Implementation Addendum (authoritative)

This section resolves the UI integration choices that were intentionally left open above. It is the implementation contract for the existing React shell; it does not authorize application-code changes outside the FloodLine seams named here.

### Existing repository seams to preserve

The implementation is anchored to the current components rather than creating a parallel shell:

- `src/ui/EmergencyLayout.tsx` remains the page shell and `Panel` remains the titled panel primitive. Its existing header, banner, `#main-content` skip target, `Slot`, `min-width: 0`, `.scroll-region`, and `data-slot` conventions remain intact.
- `src/app/App.tsx` remains the composition boundary. It already derives `graphView`, `summary`, `routes`, `diagnosis`, KPI view data, gauge rows, map props, and the single `StatusRegion`; FloodLine receives selector-derived view data and dispatch callbacks here rather than reading the graph or invoking analysis.
- `src/app/appState.ts`, `src/app/appReducer.ts`, and `src/app/selectors.ts` remain the state boundary. FloodLine extends `AnalysisKey`, `PendingAnalysis`, `AppAction`, `analysisIsOutdated`, `stateAfterInvalidation`, `needsAnalysis`, `analysisRequest`, `isStale`, `routesView`, and `statusMessage` instead of introducing local state that can diverge from the existing route/KPI lifecycle.
- `src/features/kpis/KpiPanel.tsx` remains the metric presentation convention: `kpiViewModel(state)` supplies typed rows, `MetricCard` formats values, and `stale` marks retained values. FloodLine uses the same values and stale semantics for its compact evidence summary; it does not calculate a second KPI vocabulary.
- `src/features/gauges/GaugeRankingPanel.tsx` remains the complete gauge list. Its `rows`, `selectedHwmId`, `onSelectGauge`, and `stale` props, `aria-pressed` row buttons, `.scroll-region` keyboard handling, and selected-row scrolling are the actions and conventions FloodLine and the map reuse.
- `src/map/MapView.tsx` remains a React host for one imperative `LeafletController`. New map data crosses the boundary as plain props and descriptors; React must not render one element per graph entity.
- `src/map/mapLayers.ts` remains the Leaflet-free descriptor/legend module. `MapPaneName`, `MAP_PANES`, `MAP_PANE_Z_INDEX`, `MAP_LEGEND`, and the existing road/route/marker descriptor builders are extended rather than duplicated.
- `src/map/leafletController.ts` remains the DOM/Leaflet boundary. Its `MapControllerInputs`, `MapControllerCallbacks`, `KeyedLayerSet`, `update`, `requestRender`, `runRender`, `openIntersectionPopup`, `openGaugePopup`, and `destroy` lifecycle are extended in place.

### EmergencyLayout integration and responsive grid

`EmergencyLayoutProps` gains one optional `floodLine?: ReactNode`. The shell renders it as a sibling in this fixed source and keyboard order:

```text
workspace__map -> workspace__floodline -> workspace__panels
  workspace__panels: controls -> routes -> diagnosis -> kpis -> gauges -> graphDetails
```

The new wrapper uses the same `Slot` helper and `data-slot="floodLine"`; existing slot names and their order do not change. FloodLine is absent or disabled until `controlsEnabled(state)` is true, but the slot is not moved by CSS or conditionally reparented between breakpoints. This is the smallest safe change because the current map-first shell, existing selectors, and all existing side-panel selectors remain valid.

The layout contract is:

- **Mobile, `< 768px`:** `.workspace` is one column. The map is first, FloodLine follows, and the existing panel stack follows. The map retains the current `--map-min-height` and phone height rules. FloodLine and every existing panel use `min-width: 0`; internal lists use `.scroll-region`; no control is hidden behind hover-only interaction.
- **Standard, `768px` through `1359px`:** preserve the map-first DOM and keyboard order, then place FloodLine and all existing panels in one stacked panel column below the map. The implementation must include this later override after the existing `@media (min-width: 48em) .workspace__panels` two-column rule and after the existing wide workspace rule:

```css
@media (min-width: 768px) and (max-width: 1359px) {
  .workspace__panels {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (min-width: 1024px) and (max-width: 1359px) {
  .workspace,
  .workspace__panels {
    grid-template-columns: minmax(0, 1fr);
  }
}
```

  The 768–1023px range uses the same single-column map-first flow. This override keeps FloodLine controls, map/list alternatives, recovery actions, and bounded scroll regions reachable without page-level horizontal overflow.
- **Wide, `>= 1360px`:** use the existing two-track workspace contract, with `minmax(0, 1fr)` for the map and the existing `--sidebar-width` token for the side column. FloodLine and the existing panels remain in the secondary side-column source order; no second wide-layout grid or raw minimum track value is introduced.

At every breakpoint, the DOM order remains `workspace__map -> workspace__floodline -> workspace__panels`; CSS changes arrangement only. The existing desktop full-height shell, panel scrolling, scrollbar gutter, and `min-width: 0` rules remain the base. Track sizing uses only `minmax(0, 1fr)`, `--sidebar-width`, and existing layout tokens. No `rem`, percentage ratio, fixed pixel track, or new minimum track value is introduced.

### FloodLinePanel structure and state-driven rendering

`src/features/floodline/FloodLinePanel.tsx` is presentational. It accepts a selector-built `FloodLineView`, typed candidate/gauge summaries, and callbacks that dispatch `AppAction`; it never imports the coordinator, graph session, Leaflet, RelateDB/WASM, or `window.location`. Its five sections are stable in DOM order at every breakpoint:

1. **Header and revision section** (`data-section="header"`): `FloodLine`, a stress-testing descriptor, a badge with separately labelled `Scenario revision N` and `Stress revision N`, and `Reset demo`. The reset control dispatches `FLOODLINE_RESET_DEMO`, is disabled only when graph controls are unavailable, and uses the shared `StatusRegion` for the reset announcement.
2. **Stage stepper and actions** (`data-section="stepper"`): a `nav`/`ol` with `Baseline`, `Stress`, `Discover`, and `Decide` in that order. Each step is a button or link-like button with `aria-current="step"` for the selected stage, explicit text for `complete`, `current`, `pending`, or `unavailable`, and a disabled action only when that stage's prerequisite is unavailable. Selecting a stage dispatches `FLOODLINE_SELECT_STAGE` and does not discard current-key results. Stage actions are: review current route/metrics, enter a valid audited intersection ID, inspect the bounded chokepoint list, and inspect the selected candidate's route-aware decision details.
3. **Stress controls and Disruption_Banner** (`data-section="stress"`): a labelled safe-integer intersection input with `Disable`, `Restore`, and `Restore all` actions. When the disabled set is non-empty, the banner names the count and renders one row per disabled ID with a disabled-state text label and an individual `Restore intersection <id>` button. `Restore all` dispatches one `FLOODLINE_RESTORE_ALL`; it preserves scenario and endpoints. The single `Reset demo` action remains in the header section. Empty, invalid, duplicate, and not-disabled operations retain the previous overlay and revision and announce the typed reason through the existing live region.
4. **Evidence and decision metrics** (`data-section="evidence"`): compact, selector-derived metrics for active intersections, disabled intersections, active weak components, largest-component size, fragmentation index, flooded ROAD count/length, and current route distances. It includes the top-three chokepoint quick list, the top-three gauge summary, the disclosure for all candidates in deterministic order, and the Decide detail for the selected candidate. Every number carries current Scenario/Stress revision context; retained KPI/ranking values show the same `Out of date` treatment as `KpiPanel` and never appear current while analysis is pending. Empty LCC/articulation and no-route states use explicit reasons rather than zero or invented candidates.
5. **Command and latest response section** (`data-section="assistant"`): the finite `Command_Input`, supported-command examples, submit action, and a labelled `Latest_Response_Log` with `aria-live="polite"` only for the latest pair. The state model is bounded: `latestResponse: { commandText, responseText, intentKind, responseId } | null`. Applying a command replaces this object atomically; it never appends transcript entries, stores prior commands, or renders an unbounded history. The visible log always labels both `Latest command` and `Latest response`, and identical input plus equal grounded state produces the same response text.

The stage stepper, visible stress controls, and command parser all dispatch the same reducer actions. A mutation accepted from the command input follows the same revision, invalidation, pending, stale, and announcement path as its button equivalent. A read command reads only `groundedStateSnapshot(state, graph)` and names pending, stale, unavailable, no-route, and missing-coordinate facts explicitly.

### Grounded metrics and GaugeRankingPanel actions

FloodLine's compact evidence is a projection, not a second analysis. `floodLineView`, `groundedStateSnapshot`, `selectedChokepointView`, `gaugeRankingRows`, and `isStale` supply values. The metric rows use the current `KpiViewModel` units and formatting conventions, add disabled and disabled-flooded counts, and display the current revision badge next to stale/current status. Route cards use `routesView` so old routes are cleared immediately after a scenario, endpoint, or stress change. A metric is shown as `Unavailable: <reason>` when its source is absent; no fallback number is derived in the component.

`GaugeRankingPanel` is not duplicated inside FloodLine. `App.tsx` continues to pass every ranked row, `selectedHwmId`, the existing local `selectGauge` callback, and stale state to the panel. That callback is the sole Gauge_Selection seam: map selection, row pointer activation, row Enter/Space activation, quick-list activation, and keyboard navigation resolve a `GaugeId`, call the same callback, update `selectedGaugeId` and `selectedGaugeDetail`, pan/focus only when coordinates are renderable, and expose the same detail surface. It never dispatches an analysis request and never changes Scenario_Revision or Stress_Revision.

`buildGaugeDetailSurface` is the shared typed contract. Both the map detail and ranking-row detail must contain exactly: gauge identifier, linked Intersection identifier, renderable latitude/longitude or `coordinates unavailable`, rank, simulated impact, scenario status, disabled status, and selected state. The row button keeps its stable `Select gauge <hwm_id>` accessible name and `aria-pressed`; native Enter/Space activation performs the pointer action, while the existing ArrowUp/ArrowDown/Home/End handler moves focus within the ranking `.scroll-region`. A map selection marks the same row selected and scrolls only that internal region into view. All 477 ranked rows remain available; the design adds no page-horizontal scroll and does not page or window the ranking.

### Stage, disruption, and freshness behavior

`FLOODLINE_SELECT_STAGE` changes presentation only. Accepted disable/restore transitions change the stress overlay exactly once, update the revision badge first, clear route/diagnosis/chokepoint/impact presentation, retain scenario-wide KPI/ranking references only with stale markers, and schedule the current-key analysis through the existing `needsAnalysis`/`analysisRequest` effect. `FLOODLINE_RESTORE_ALL` is an identity transition for an already empty overlay; otherwise it makes one stress revision change. `FLOODLINE_RESET_DEMO` clears disabled IDs, selected candidate, and latest response, applies the documented preset/endpoints through the existing scenario controller, returns to Baseline, and does not reload the page or recreate the graph session.

The reducer comparison is extended consistently: `AnalysisKey` and `PendingAnalysis` include `stressRevision`; `analysisIsOutdated`, `routesView`, `isStale`, `needsAnalysis`, and the result handlers compare scenario revision, stress revision, origin, destination, and request token. The accepted result reducer replaces KPIs, ranking, routes, diagnosis, chokepoints, and impacts atomically. A stale completion changes none of those fields and produces no current-route announcement. This preserves the current `App.tsx` panel wiring and the existing `StatusRegion` as the only live announcement mechanism.

### Map descriptor, popup, legend, and lifecycle design

`src/map/mapLayers.ts` adds `stressPane` and `discoveryPane` to `MapPaneName`, `MAP_PANES`, and `MAP_PANE_Z_INDEX`, between the flood/intersection content and selection content. Descriptor builders remain pure and deterministic:

- `buildDisabledIntersectionDescriptors(ids, index)` returns sorted `DisabledIntersectionDescriptor` values with `intersectionId`, renderable coordinates, `shape: "square-cross"`, text label, and a skipped-coordinate count. `buildDisabledRoadDescriptors(incidentOrdinals, index, overlay)` returns sorted `DisabledRoadDescriptor` values with stable ROAD ordinal, endpoint geometry, `shape: "cross-hatch"`, and a label that says the road is excluded because an endpoint is disabled. The ordinary road descriptor remains present separately, so flood status and disruption exclusion are not conflated.
- `buildChokepointDescriptors(candidates, index)` returns sorted-in-input-order `ChokepointDescriptor` values with candidate ID, rank, detached count/percentage, route-aware label, marker shape, dash pattern, and label text. Invalid coordinates affect only the descriptor output; the candidate remains available in selector/list/keyboard models with `coordinates unavailable`.
- The existing `MAP_LEGEND`, `STATUS_LEGEND`, `ROUTE_LEGEND`, and `MARKER_LEGEND` gain text and non-color cues for Disabled intersection (square-cross), excluded incident ROAD (cross-hatched/dashed), and discovered chokepoint (ranked diamond or ring with a distinct dash pattern). `LegendEntry.ariaLabel` states the meaning in words. `MapView` renders these entries through its existing `LegendGroup`/`LegendSwatch` path, not a second legend.

`MapControllerInputs` gains disabled IDs, disabled-road descriptors/ordinals, chokepoint descriptors, and selected chokepoint ID. `MapControllerCallbacks` gains `onSelectChokepoint`. The controller creates keyed layer sets once, alongside the existing `roadSets`, `intersectionSet`, `gaugeSet`, and `haloSet`. `update()` treats stress/candidate changes as a scenario render and candidate/gauge/endpoint changes as selection changes; `requestRender()` continues to coalesce them into one RAF. `runRender()` queries the padded viewport through the existing `ViewportIndex`, adds disabled and selected candidate IDs to priority sets so relevant markers survive mesh thinning, syncs keyed sets, publishes omission/count diagnostics, and never mutates analysis state or candidate order on pan/zoom.

The layer lifecycle is explicit and keyed. The controller owns separate keyed sets named `disabledRoadSet`, `disabledIntersectionSet`, `discoveredChokepointSet`, `popupSet`, and the existing road/intersection/gauge/halo sets. A matching current result synchronizes each set by stable ordinal or entity identifier; synchronization removes keys absent from the incoming descriptor set before adding or updating current keys. Restore-all and reset-demo call `clear()` on `disabledRoadSet` and `disabledIntersectionSet`; an empty discovery result, stale-result rejection, or superseded request calls `clear()` on `discoveredChokepointSet`. `destroy()` cancels RAF and pending probes, disconnects the resize observer, removes map listeners, closes and clears popups, calls `clear()` on every keyed set, releases renderer references, and calls `map.remove()` exactly once. Cleanup is idempotent and late updates are ignored after destruction. This follows the current `KeyedLayerSet.sync/clear`, `LeafletController.update`, `flush`, and `destroy` conventions.

Intersection and gauge detail surfaces extend the existing `openIntersectionPopup` and `openGaugePopup` methods. Both map paths and list paths consume typed detail builders: `buildIntersectionDetailSurface(id, state, graph)` and `buildGaugeDetailSurface(gaugeId, state, graph)`. The gauge builder always returns the same fields for map selection and `GaugeRankingPanel` row activation: gauge identifier, linked Intersection identifier, coordinates or `coordinates unavailable`, rank, simulated impact, scenario status, disabled status, and selected state. The controller creates DOM nodes and assigns every graph-derived value through `textContent`, as it already does for `Intersection <id>`, coordinates, scenario state, gauge impact, and rank. Coordinate absence never removes list or keyboard selection; it opens the typed `Non_Map_Detail_Surface` and omits only the map descriptor. Map, list, keyboard, quick-list, full-list, and GaugeRankingPanel selections call the same typed ID callback. Native buttons provide pointer, Enter, and Space activation; gauge arrow/Home/End behavior remains the existing local ranking seam. No popup or non-map surface uses interpolated HTML, `innerHTML`, Cypher, or executable content.

### Accessibility and viewport verification

The UI uses existing tokens only: `--color-*`, `--space-*`, `--radius-*`, `--focus-ring-*`, `--touch-target`, `--font-*`, `--map-min-height`, and existing status patterns. No new hard-coded spacing, color, shadow, radius, or fixed width is introduced. Status and selection are conveyed by text, borders, shapes, dash/pattern cues, `aria-current`, `aria-pressed`, and `data-selected`, never color alone. All buttons meet the existing `--touch-target`; focus remains visible under `:focus-visible`, `prefers-contrast: more`, and `forced-colors: active`. Reduced-motion users retain the current Leaflet and CSS reduced-motion behavior.

The stepper is a named navigation group; the disruption banner is a named status region with restore controls; the evidence list uses real headings and lists; the latest response log labels both values and replaces its contents without moving focus; and errors/pending/stale transitions use the existing `StatusRegion` priority conventions. Keyboard tests cover Tab order, Enter/Space, arrow navigation in gauge/candidate regions, Escape/close for popups, and recovery actions. Screen-reader text names IDs, revision dimensions, unavailable reasons, and selected state.

Playwright viewport coverage uses the production preview and fails on uncaught page/console errors. It verifies the source/keyboard order and horizontal overflow at `320x844`, `390x844`, `768x900`, `1280x800`, `1440x900`, and `2560x1440`; the required reference checks include `1440x900`, `1280x800`, and `390x844`. At wide widths it asserts the existing map/side-column track contract using `minmax(0, 1fr)` and `--sidebar-width`; it does not assert a new ratio. At standard/mobile widths it asserts one map-first stacked flow, reachable map/list alternatives, no hidden recovery controls, and preserved stage, candidate, gauge, latest response, and revision state after viewport changes. It exercises graph validation disabled state, every stage action, disable/restore/restore-all/reset-demo, stale and pending notices, grounded response replacement, gauge row activation, intersection/gauge popups, invalid-coordinate retention, descriptor cleanup, legend additions, and page `scrollWidth <= clientWidth`.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system. Properties bridge the requirements and executable tests. Each property below is non-redundant; overlapping freshness and mutation rules are consolidated where one invariant subsumes another.*

### Property 1: Stress mutations preserve immutable inputs

For any valid graph snapshot, scenario overlay, stress overlay, and candidate closure, applying the closure or evaluating its route impact leaves the graph snapshot, scenario overlay, and original stress overlay values and identities unchanged.

**Validates: Requirements 4.1, 4.2, 7.1, 14.5, 17.5, 17.6**

### Property 2: Stress mutation idempotence and revision discipline

For any valid stress overlay and audited intersection ID, applying the same disable or restore operation twice changes the disabled set and increments `Stress_Revision` exactly once; invalid and no-op operations preserve the prior overlay and revision.

**Validates: Requirements 4.4, 4.5, 6.2, 6.3, 15.1, 15.2**

### Property 3: Composite network excludes disabled intersections and incident roads

For any bounded graph, scenario overlay, and disabled set, every composite-active intersection is neither flooded nor disabled, and every composite-active ROAD has two composite-active endpoints and is not submerged; every disabled intersection and every incident ROAD is absent from both route variants and weak-component edges.

**Validates: Requirements 4.3, 7.2, 7.3, 7.4**

### Property 4: Composite component and KPI conservation

For any valid graph, scenario overlay, and stress overlay, composite component sizes sum to composite active intersections, and active intersections plus scenario-flooded intersections minus disabled-and-flooded overlap plus disabled-only intersections equals the total intersection count; derived stress KPIs report the same counts and component values.

**Validates: Requirements 7.4, 7.5**

### Property 5: Topology-preserving stress changes preserve analysis values

For any valid graph and two stress overlays whose disabled closures produce the same eligible route and component topology, route, KPI, ranking, and diagnosis values are equal while the accepted result stamps the current `Stress_Revision`.

**Validates: Requirements 7.7, 13.1**

### Property 6: Tarjan discovery is deterministic and reference-equivalent

For any bounded undirected projection with self-loops, parallel ROAD ordinals, cycles, disconnected components, or isolated nodes, permuting graph records, adjacency insertion order, or parallel-edge order produces the same LCC, candidate IDs, detached counts, percentages, and sorted rank keys as the bounded reference articulation implementation.

**Validates: Requirements 14.1, 14.2, 14.3, 14.4, 18.3, 18.4**

### Property 7: Route-aware classification obeys precedence

For any candidate outcome, `hard_cut` outranks `detour`, `detour` outranks `network_bridge`, a detour requires a current and replacement flood-safe route with distance delta at least 500 meters, and an unavailable current flood-safe route never receives a route-aware `hard_cut` or `detour` label.

**Validates: Requirements 14.6, 14.7, 14.8, 14.9, 14.10, 14.11, 14.12**

### Property 8: Freshness prevents superseded state replacement

For any pair of analysis requests with different request tokens or freshness keys, completion of the older request cannot change the state produced by the newer request; only a result matching token, scenario revision, stress revision, origin, and destination is accepted, and matching results replace all analysis fields atomically.

**Validates: Requirements 6.4, 6.5, 6.6, 6.7, 13.1, 13.2, 13.4, 13.6**

### Property 9: Stage and reset transitions preserve or restore the correct scope

For any current FloodLine state, selecting a stage preserves scenario, stress, endpoints, and current-key results; restore-all preserves scenario/endpoints while clearing closures; reset-demo deterministically restores the documented preset, resolvable demo endpoints or explicit fallback, empty closures, Baseline stage, and cleared transient selection/intent state.

**Validates: Requirements 1.3, 2.5, 4.6, 15.1, 15.2, 15.3, 15.4, 15.5, 15.6**

### Property 10: Intent parsing and grounded responses are deterministic and bounded

For any supported command, case/whitespace normalization yields the same typed intent, and for any equal current FloodLine state the grounded response is identical, contains only graph/state facts or explicit unavailable reasons, is at most 512 Unicode characters, and lists no more than ten items without an explicit truncation indicator.

**Validates: Requirements 12.2, 12.3, 12.5, 12.6, 12.7, 12.8, 12.9, 12.10**

### Property 11: Coordinate filtering isolates only map rendering

For any candidate and disabled-item set with arbitrary valid or invalid coordinates, invalid coordinates omit only those map descriptors, retain the items in list and keyboard-selection models with `coordinates unavailable`, and leave route, KPI, component, diagnosis, and candidate order unchanged.

**Validates: Requirements 9.5, 11.6, 11.8**

### Property 12: Map, list, and gauge selection use one local contract

For any renderable or non-renderable candidate or gauge, map selection, keyboard selection, quick-list selection, full-list selection, and GaugeRankingPanel activation use the same typed identifier and callback; they produce the same selected state and detail surface, and gauge selection does not start analysis or change either revision. Focusable controls expose a stable accessible name, semantic selected state, visible focus, and Enter/Space activation.

**Validates: Requirements 6.8, 8.6, 9.2, 9.5, 9.6, 10.1, 10.3, 10.4, 10.5, 10.8, 10.9**

### Property 13: Responsive layout changes arrangement without changing state

For any deterministic FloodLine state, rendering at 1440x900, 1280x800, and 390x844 changes only arrangement; stage, revisions, candidate selection, gauge selection, `latestResponse`, and current analysis values remain equal, the 1024–1359px override remains a single `minmax(0, 1fr)` column, and document-level horizontal overflow remains absent.

**Validates: Requirements 3.1, 3.2, 3.4, 3.5, 3.6, 3.7, 16.7, 16.8**

### Property 14: Keyed map layers cannot survive clear or destruction

For any current freshness key and keyed overlay set, a matching clear, empty result, restore-all, reset-demo, stale-result rejection, superseded request, or controller destruction removes every obsolete disabled-road, disabled-intersection, discovered-chokepoint, popup, listener, and pending-render resource; late updates after destruction cannot reinsert a layer.

**Validates: Requirements 5.7, 11.3, 11.4, 11.5, 11.8, 17.9**

### Property 15: Deterministic fixtures reproduce declared states

For any declared `DeterministicFixture`, injecting it through the harness produces its fixed revisions, endpoints, typed status, empty reason, announcement, recovery action, and bounded presentation without waiting for timing, network failure, or live graph mutation.

**Validates: Requirements 8.5, 12.9, 13.3, 13.5, 14.10, 18.10, 18.11**

The remaining acceptance criteria are covered by the named example, edge-case, integration, and smoke tests in the verification strategy. Each property test must run at least 100 bounded generated cases; unit and browser tests provide the concrete interaction and accessibility evidence that universal pure properties cannot supply.
