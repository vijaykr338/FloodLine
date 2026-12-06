# Design Document: Flood Resilience & Disaster Response Routing

## Overview

Flood Resilience & Disaster Response Routing is a static, client-side React/TypeScript/Vite application. It loads a verified browser bundle derived from `graph-compact.rl`, hydrates an in-memory `@relate/relate-wasm@1.5.0` database, validates the audited graph contract, builds typed application indexes, and performs scenario simulation and routing without a graph server or remote query endpoint.

The application separates four concerns:

1. **Graph ingestion and validation**: prepare the audited `.rl` source at build time, initialize RelateDB/WASM in the browser, hydrate the browser database, and verify exact labels, relationship types, property names/types, and entity counts.
2. **Deterministic analysis**: convert a validated graph snapshot and scenario input into an immutable scenario overlay, routes, isolation diagnosis, KPIs, and gauge rankings.
3. **Map projection**: project the graph and overlay onto Leaflet layers with viewport virtualization and imperative updates rather than React-rendering 46,401 individual paths.
4. **Emergency operations UI**: expose scenario, preset, endpoint, diagnosis, KPI, and ranking state through a responsive, keyboard-accessible interface.

The graph remains read-only. A scenario is an in-memory overlay; it never mutates `graph-compact.rl` or the hydrated RelateDB database. Application code must never invent road names, speed limits, elevation, travel time, or other properties absent from the audited schema.

### Research findings that shape this design

- The installed package is `@relate/relate-wasm@1.5.0`. Its documented browser API exposes `init`, `RelateDb`, JSON wire envelopes from `execute`, an in-memory constructor, and OPFS-backed `RelateDb.open`. It documents passing a Vite `?url` import for the `.wasm` asset and classifying unusable WebAssembly instances with `isWasmTrap`. The runtime types are in `node_modules/@relate/relate-wasm/relate.d.ts` and the package README.
- The package API does not document opening an arbitrary same-origin `.rl` file in a page-thread `RelateDb`. The design therefore uses a build-time export from the audited source and runtime hydration into `new RelateDb()`. This preserves the source-of-truth relationship while using only documented WASM APIs.
- Vite supports URL imports for static assets and produces deployable static output through its production build. The graph export and `.wasm` file are treated as same-origin build assets. See [Vite static asset handling](https://vite.dev/guide/assets) and [Vite production builds](https://vite.dev/guide/build).
- Leaflet supports custom panes and Canvas rendering for vector paths. This design uses those capabilities with a small viewport index so all roads are not attached to the DOM at once. See the [Leaflet reference](https://leafletjs.com/reference) and [map panes example](https://leafletjs.com/examples/map-panes/).
- `fast-check` is appropriate for the pure scenario, routing, ranking, and invariant layers because it generates many inputs and reports reproducible failures. The browser smoke test uses Playwright, which provides browser launching, assertions, and multi-browser execution. See [fast-check properties](https://fast-check.dev/docs/core-blocks/properties/), [fast-check configuration](https://fast-check.dev/docs/configuration/), and [Playwright Test](https://playwright.dev/docs/intro).

### Primary data flow

```mermaid
flowchart LR
  A[graph-compact.rl] --> B[Build-time Relate export]
  B --> C[Verified graph asset + manifest]
  C --> D[Graph loader]
  D --> E[RelateDb WASM hydration]
  E --> F[Contract validator]
  F --> G[Typed graph snapshot and indexes]
  G --> H[Scenario controller]
  H --> I[Scenario overlay]
  I --> J[Routing and diagnosis]
  I --> K[KPI and gauge ranking]
  G --> L[Leaflet map projection]
  I --> L
  J --> M[React emergency UI]
  K --> M
  L --> M
```

### Scope and non-goals

The first release supports one verified graph session, one active scenario, one selected origin, and one selected destination. It does not edit the source graph, persist simulation mutations, provide a graph server, infer road names, estimate travel time, or use unsupported geographic attributes. A basemap is optional; the audited vector graph is the authoritative map content.

## Architecture

### Runtime layers

```mermaid
flowchart TB
  subgraph Browser[Browser runtime]
    UI[React UI and reducer]
    Map[Imperative Leaflet adapter]
    Analysis[Pure analysis services]
    Index[Typed graph indexes]
    Loader[Graph loader and query adapter]
    Wasm[RelateDb/WASM]
    Asset[Same-origin verified graph asset]
  end
  Asset --> Loader
  Loader --> Wasm
  Wasm --> Loader
  Loader --> Index
  Index --> Analysis
  Analysis --> UI
  Index --> Map
  Analysis --> Map
  UI --> Analysis
  UI --> Map
```

#### React application shell

`App` owns the application state machine and renders stable feature panels. React state contains small, serializable view state and immutable analysis results. It does not contain the Leaflet map instance, 46,401 edge objects, or the RelateDb handle.

A reducer handles explicit actions such as `GRAPH_READY`, `GRAPH_FAILED`, `SET_SCENARIO`, `SELECT_PRESET`, `SELECT_ORIGIN`, `SELECT_DESTINATION`, `ROUTES_UPDATED`, `DIAGNOSIS_UPDATED`, and `ANNOUNCE_ERROR`. Derived data is computed by memoized selectors or by an analysis coordinator after a scenario revision changes.

The UI has these state phases:

- `booting`: initialize WASM and load the verified asset.
- `hydrating`: create the database and load nodes and relationships in batches.
- `validating`: run contract queries and build typed indexes.
- `ready`: enable map, controls, KPIs, ranking, and endpoint selection.
- `analysis`: scenario or endpoint work is in progress while the previous valid result remains visible with a stale indicator.
- `error`: show a recovery message and diagnostic details; routing and simulation remain disabled.

The phase is monotonic for a session except `analysis` returning to `ready`. A failed graph load cannot transition to `ready` without a fresh loader attempt or page reload.

#### Build-time graph preparation

`graph-compact.rl` remains the authoritative source. A release preparation script runs Relate CLI v1.5.0 against a copy or read-only source and exports four typed record streams:

- all `Intersection` nodes with exactly `id`, `lat`, `lon`, `component_id`, `is_flooded`, `is_lcc`, and `hwm_count`;
- all `FloodGauge` nodes with exactly `hwm_id` and `affected_count`;
- all directed `ROAD` relationships with endpoint IDs, `length_m`, and `status`;
- all directed `FLOODS` links with gauge `hwm_id` and intersection `id`.

The exporter also writes a manifest containing the source SHA-256, Relate version, package version, schema version, audited counts, coordinate bounds, and record counts. It fails if the source query returns anything other than the audited contract. The generated asset is a build input, not hand-authored application data.

At runtime, the loader fetches this same-origin asset and checks the manifest before hydrating. The graph asset can be split into compressed chunks for transfer and memory control, but the manifest and record schema remain stable. A future Relate WASM import API may replace hydration internally; the `GraphSource` interface prevents that change from leaking into analysis or UI code.

#### Browser database initialization

The `RelateDbAdapter` performs these steps:

1. Import the WASM module and the Vite URL for `relate_bg.wasm`.
2. Call `await init(wasmUrl)` once per loader lifecycle.
3. Construct `new RelateDb()` for an in-memory database. Hydration requires a writable in-memory handle because the package does not document a way to open a shipped `.rl` asset directly or to switch an empty read-only handle after loading.
4. Create indexes used by hydration and validation where supported, then execute parameterized `UNWIND` batches for nodes and relationships.
5. Run bounded validation queries and parse each JSON wire envelope.
6. Keep the handle private behind a read-only application adapter. No feature code receives `execute`, `reset`, or `free` directly.
7. Build the typed snapshot and indexes from the verified records. Only then dispatch `GRAPH_READY`.

The app-level read-only boundary is intentional. The source file is never modified, and all scenario state lives outside the database. On teardown, the adapter calls `free()` once and clears its reference.

A call into RelateDb can return an envelope with `error`; it can also throw a WebAssembly trap. A trap is classified with `isWasmTrap`. After a trap the adapter discards the instance, marks the session unusable, and offers a page reload or a fresh worker-backed retry. It never reuses a trapped handle.

#### Analysis execution model

Graph loading and one-time index construction are asynchronous. The deterministic analysis functions are synchronous over typed in-memory data for predictable results and low overhead. On the full graph, scenario recomputation can run in a dedicated Web Worker if measured reference-device latency exceeds the 500 ms KPI budget. The first implementation should keep the same `AnalysisCoordinator` interface for either main-thread or worker execution.

Each analysis request carries a `scenarioRevision` and a request token. Results are accepted only when both match current application state. This prevents a slow previous scenario from overwriting a newer scenario result.

### Proposed module and file boundaries

```text
index.html
public/
  graph-compact.manifest.json       # generated, audited metadata
  graph-compact.records.json        # generated, same-origin browser bundle or chunks
src/
  main.tsx
  app/
    App.tsx
    appReducer.ts
    appState.ts
    selectors.ts
    announcements.ts
  data/
    graphContract.ts
    graphTypes.ts
    graphAssetTypes.ts
    graphAssetSource.ts
    graphLoader.ts
    relateDbAdapter.ts
    wireEnvelope.ts
    contractValidator.ts
    graphSnapshot.ts
    graphIndexes.ts
  scenario/
    scenarioTypes.ts
    presetCatalog.ts
    classifyScenario.ts
    scenarioController.ts
  analysis/
    priorityQueue.ts
    shortestPath.ts
    routeMetrics.ts
    isolationDiagnosis.ts
    connectedComponents.ts
    fragmentationKpis.ts
    gaugeRanking.ts
    analysisCoordinator.ts
  map/
    MapView.tsx
    leafletController.ts
    mapLayers.ts
    viewportIndex.ts
    mapSelection.ts
  features/
    scenario/ScenarioControls.tsx
    routes/RouteComparison.tsx
    diagnosis/IsolationDiagnosisPanel.tsx
    kpis/KpiPanel.tsx
    gauges/GaugeRankingPanel.tsx
    graph/GraphStatusPanel.tsx
  ui/
    EmergencyLayout.tsx
    AccessibleSelect.tsx
    StatusRegion.tsx
    MetricCard.tsx
  styles/
    tokens.css
    emergency.css
  testFixtures/
    graphGenerators.ts
    scenarioGenerators.ts
scripts/
  exportVerifiedGraph.ts
  verifyGraphAsset.ts
  verifyProduction.ts
tests/
  unit/
  property/
  browser/
```

Boundaries are enforced by imports: `data` does not import React or Leaflet; `analysis` does not import RelateDb, React, or Leaflet; `map` does not run Cypher; feature panels use selectors and dispatch actions rather than calling the database.

## Components and Interfaces

### Graph loading and validation interfaces

```ts
export interface GraphSource {
  load(signal?: AbortSignal): Promise<GraphAsset>;
}

export interface RelateDbAdapter {
  hydrate(asset: GraphAsset, signal?: AbortSignal): Promise<void>;
  validateContract(): Promise<ContractValidationResult>;
  dispose(): void;
}

export interface GraphDataLoader {
  loadAndValidate(signal?: AbortSignal): Promise<ValidatedGraphSession>;
}

export interface ContractValidationResult {
  ok: boolean;
  expected: GraphContract;
  actual: Partial<GraphInventory>;
  mismatches: ContractMismatch[];
}

export interface ContractMismatch {
  path: string;
  expected: string | number | boolean;
  actual: string | number | boolean | null;
  message: string;
}
```

The loader validates:

- exactly the audited labels `Intersection` and `FloodGauge`;
- exactly the audited relationship types `ROAD` and `FLOODS` for the required graph records;
- all seven `Intersection` property names and scalar types;
- both `FloodGauge` property names and scalar types;
- both `ROAD` property names and scalar types;
- `FLOODS` having no relationship properties;
- audited counts: 20,896 intersections, 477 gauges, 46,401 roads, and 477 flood links;
- audited coordinate range and known `ROAD.status` values `dry`, `frontier`, and `submerged`.

The validator reports individual mismatches, not only a boolean. Controls remain disabled whenever `ok` is false.

### Query and wire interfaces

```ts
export interface CypherExecutor {
  execute<T>(query: string, params?: Record<string, unknown>): Promise<T[]>;
}

export interface WireEnvelope<T = Record<string, unknown>> {
  columns: string[];
  rows: T[];
  stats?: Record<string, number>;
  error?: string | null;
}
```

`RelateDbAdapter` serializes parameter objects with `JSON.stringify`, passes them to `db.execute(query, paramsJson)`, parses the returned JSON, and converts `error` into a typed `GraphQueryError`. It never interpolates data values into Cypher. Queries use bounded `LIMIT` values for diagnostics and batch parameters for hydration.

Representative validation and export queries are:

```cypher
MATCH (n:Intersection)
RETURN count(n) AS intersectionCount;

MATCH (g:FloodGauge)
RETURN count(g) AS gaugeCount;

MATCH ()-[r:ROAD]->()
RETURN count(r) AS roadCount;

MATCH ()-[r:FLOODS]->()
RETURN count(r) AS floodsCount;

MATCH (n:Intersection)
WHERE n.id IS NULL OR n.lat IS NULL OR n.lon IS NULL
   OR n.component_id IS NULL OR n.is_flooded IS NULL
   OR n.is_lcc IS NULL OR n.hwm_count IS NULL
RETURN count(n) AS invalidIntersections;

MATCH (g:FloodGauge)-[:FLOODS]->(n:Intersection)
RETURN g.hwm_id AS hwm_id, n.id AS intersectionId;
```

The exporter uses endpoint-bound queries for relationships, for example `MATCH (a:Intersection)-[r:ROAD]->(b:Intersection) RETURN a.id AS fromId, b.id AS toId, r.length_m AS length_m, r.status AS status`. This avoids depending on a browser-only graph entity representation.

After hydration, application analysis does not issue a Cypher query per route or map event. Cypher is used for loading, contract validation, and optional diagnostics; typed indexes serve hot-path computation.

### Typed graph models

The model mirrors the audited graph and deliberately excludes unsupported fields.

```ts
type IntersectionId = number;
type HwmId = number;
type ComponentId = number;
type RoadStatus = "dry" | "frontier" | "submerged";

type IntersectionRecord = {
  kind: "Intersection";
  id: IntersectionId;
  lat: number;
  lon: number;
  component_id: ComponentId;
  is_flooded: boolean;
  is_lcc: boolean;
  hwm_count: number;
};

type FloodGaugeRecord = {
  kind: "FloodGauge";
  hwm_id: HwmId;
  affected_count: number;
};

type RoadRecord = {
  kind: "ROAD";
  ordinal: number;
  fromId: IntersectionId;
  toId: IntersectionId;
  length_m: number;
  status: RoadStatus;
};

type FloodLinkRecord = {
  kind: "FLOODS";
  hwm_id: HwmId;
  intersectionId: IntersectionId;
};
```

`ordinal` is assigned during export and is used as the stable identity for parallel road relationships. All IDs and counts are checked as safe integers. Coordinates and lengths must be finite; `length_m` must be non-negative.

```ts
export interface GraphSnapshot {
  intersections: readonly IntersectionRecord[];
  gauges: readonly FloodGaugeRecord[];
  roads: readonly RoadRecord[];
  floods: readonly FloodLinkRecord[];
  inventory: GraphInventory;
}

export interface GraphInventory {
  intersections: number;
  gauges: number;
  roads: number;
  floods: number;
  coordinateBounds: { minLat: number; maxLat: number; minLon: number; maxLon: number };
  componentCount: number;
}

export interface GraphIndexes {
  intersectionById: ReadonlyMap<IntersectionId, IntersectionRecord>;
  gaugeByHwmId: ReadonlyMap<HwmId, FloodGaugeRecord>;
  roadsByFrom: ReadonlyMap<IntersectionId, readonly RoadRecord[]>;
  roadsByTo: ReadonlyMap<IntersectionId, readonly RoadRecord[]>;
  floodIntersectionByHwmId: ReadonlyMap<HwmId, IntersectionId>;
  incidentRoadsByIntersection: ReadonlyMap<IntersectionId, readonly RoadRecord[]>;
  spatialGrid: SpatialGrid;
}
```

The spatial grid is a deterministic latitude/longitude bucket index for nearest-intersection selection and viewport candidate lookup. It is not a replacement for geographic geometry; every road is rendered as the straight endpoint approximation allowed by the requirements.

### Scenario models and presets

```ts
export interface ScenarioInput {
  severity: number;              // integer or finite number in [0, 100]
  presetId: PresetId | "custom";
  nodeIntensity: number;          // positive preset parameter
  roadIntensity: number;          // positive preset parameter
}

export interface PresetDefinition {
  id: PresetId;
  name: "Clear Conditions" | "Flash Flood" | "Major Flood" | "Hurricane Evacuation";
  severity: number;
  nodeIntensity: number;
  roadIntensity: number;
}

export interface ScenarioOverlay {
  revision: number;
  input: Readonly<ScenarioInput>;
  nodeState: ReadonlyMap<IntersectionId, "active" | "flooded">;
  roadState: ReadonlyMap<number, RoadStatus>;
  floodedIntersectionIds: readonly IntersectionId[];
  submergedRoadOrdinals: readonly number[];
}
```

The four required presets are catalog data, not hidden behavior. The initial catalog documents these values and displays all three classification-changing parameters:

| ID | Severity | Node intensity | Road intensity |
|---|---:|---:|---:|
| `clear-conditions` | 0 | 1.00 | 1.00 |
| `flash-flood` | 35 | 1.15 | 1.20 |
| `major-flood` | 65 | 1.35 | 1.40 |
| `hurricane-evacuation` | 85 | 1.55 | 1.65 |

The catalog values are versioned application policy, not graph properties. A preset is marked `Custom` whenever a user changes severity or another parameter. Clear Conditions always uses severity `0`.

The baseline severity mapping is deterministic and monotone. Let `maxHwmCount` be the maximum audited `hwm_count` in the validated graph. For an intersection, calculate `rawNodeExposure = max(is_flooded ? 1 : 0, hwm_count / maxHwmCount)` and `nodeExposure = clamp(rawNodeExposure * nodeIntensity, 0, 1)`. The node flood threshold is `100 * (1 - nodeExposure)`; severity `0` is handled as a special all-active boundary, and positive severity at or above that threshold marks the node flooded.

For a road, assign audited status risk `dry = 0`, `frontier = 0.5`, and `submerged = 1`. Let `rawRoadExposure` be the maximum of the status risk and the two endpoint node exposures, then let `roadExposure = clamp(rawRoadExposure * roadIntensity, 0, 1)`. For a road with non-zero exposure, `frontierAt = 100 * (1 - roadExposure)` and `submergedAt = 100 * (1 - roadExposure / 2)`. Positive severity at or above `frontierAt` makes the road `frontier`; positive severity at or above `submergedAt` makes it `submerged`. A zero-exposure road stays `dry`. At severity `0`, all roads are `dry` regardless of thresholds. This gives dry-to-frontier-to-submerged transitions, preserves monotonicity, and uses no random seed, wall-clock time, or unsupported graph property.

This preserves the requirement that, for one preset and increasing severity, flooded nodes and submerged roads can only grow. It also makes Clear Conditions an exact zero-severity reset.

### Route models and algorithms

```ts
export interface RouteResult {
  kind: "baseline" | "flood-safe";
  originId: IntersectionId;
  destinationId: IntersectionId;
  roadOrdinals: readonly number[];
  intersectionIds: readonly IntersectionId[];
  totalDistanceM: number;
  roadCount: number;
  statusCounts: Record<RoadStatus, number>;
  frontierRoadOrdinals: readonly number[];
  scenarioRevision: number;
}

export interface RouteQuery {
  originId: IntersectionId;
  destinationId: IntersectionId;
  scenario: ScenarioOverlay;
}
```

Both route searches use a deterministic Dijkstra implementation over directed `ROAD` edges and `length_m` as the only weight. A custom binary heap stores `(distance, edgeCount, lexicographicPathKey, nodeId)` so zero-length edges and equal-cost alternatives resolve consistently. The path key uses stable road ordinals; no graph traversal order is used as a hidden tie-breaker.

- **Baseline route**: all directed roads are candidates, regardless of scenario status.
- **Flood-safe route**: roads with scenario status `submerged` are excluded. `frontier` roads are allowed and recorded as exposed risk.
- A route result is valid only if its endpoint IDs exist and the search reaches the destination. The result reports meters, road count, counts for all three statuses, and the exact selected endpoint IDs.
- If the safe route is unavailable, the route panel shows an explicit no-route state and requests an `IsolationDiagnosis`; it never shows a partial path.
- The route cache key is `(scenarioRevision, originId, destinationId, routeKind)`. Any scenario change invalidates all prior route results.

### Isolation diagnosis and connectivity

```ts
export interface IsolationDiagnosis {
  scenarioRevision: number;
  originId: IntersectionId;
  destinationId: IntersectionId;
  originReachable: boolean;
  destinationReachable: boolean;
  originActiveComponentId: string | null;
  destinationActiveComponentId: string | null;
  activeIntersectionCount: number;
  reachableFromOriginCount: number;
  blockingRoads: readonly BlockingRoad[];
  floodedIsolatedIntersectionCount: number;
  verifiedComponentCount: number;
}

export interface BlockingRoad {
  roadOrdinal: number;
  fromId: IntersectionId;
  toId: IntersectionId;
  status: RoadStatus;
  distanceFromOriginM: number | null;
}
```

The active network contains active intersections and non-submerged roads. Weak connected components are computed over active roads for fragmentation and component display; directed reachability is computed separately for route diagnosis. This distinction is important because the audited `ROAD` relationships are directed, while a network fragmentation KPI describes physical connectedness.

Active component IDs are stable strings formed from the minimum active intersection ID in each component. The original audited `Intersection.component_id` remains source metadata and is reported as the verified component summary; it is not overwritten by scenario-derived component IDs. At zero severity, the active component calculation must reproduce the verified 150-component summary.

Origin reachability uses directed BFS over active roads. Destination reachability uses reverse directed BFS from the destination. Blocking roads are incident to the origin-side reachable frontier, include their scenario status, and are ordered by distance from origin, road length, and ordinal. This explains the nearest available crossings without implying a road name or travel time.

### KPI and gauge ranking models

```ts
export interface LiveKpis {
  totalIntersections: number;
  floodedIntersections: number;
  activeIntersections: number;
  activeComponentCount: number;
  largestActiveComponentSize: number;
  fragmentationIndex: number;
  floodedRoadCount: number;
  floodedRoadLengthM: number;
}

export interface GaugeRankingRow {
  rank: number;
  hwm_id: HwmId;
  intersectionId: IntersectionId;
  affected_count: number;
  floodedRoadLengthM: number;
  floodedRoadCount: number;
  linkedIntersectionHwmCount: number;
  impactKey: readonly [number, number, number, number];
}
```

The KPI service derives all values from the snapshot and overlay. `Fragmentation_Index` is `0` when there are no active intersections; otherwise it is `1 - largestActiveComponentSize / activeIntersections`, clamped to `[0, 1]` after floating-point calculation.

The ranking service creates one row for every audited gauge. For the gauge's single `FLOODS`-linked intersection, it considers incident `ROAD` relationships within one hop, counting only scenario `submerged` roads. It sums their `length_m`, counts them, reads the linked intersection's audited `hwm_count`, and sorts descending by those three values, then ascending by `hwm_id`. The source `affected_count` is displayed separately and is never substituted for simulated impact.

### Leaflet map components and layer strategy

`MapView` mounts one Leaflet map instance in an effect and keeps it in a ref. React sends immutable snapshots of map inputs to an imperative `LeafletController`; it does not render one React component per road.

Layers and panes:

- `basePane`: optional configured basemap or dark neutral background;
- `roadsPane`: Canvas-rendered endpoint polylines;
- `frontierPane`: warning styling for exposed roads;
- `floodPane`: submerged styling and non-color pattern/icon cue;
- `intersectionPane`: small Canvas circle markers, only for selected or relevant visible nodes;
- `gaugePane`: 477 gauge markers with accessible mirrored list controls;
- `selectionPane`: origin/destination highlights and route polylines.

A viewport grid indexes road bounding boxes and node coordinates. On `moveend` and `zoomend`, an animation-frame scheduler calculates visible candidates, clears and repopulates only the relevant layer groups, and records an interaction-to-render performance mark. Scenario updates restyle or replace visible paths in a single scheduled batch. `preferCanvas` and pane-specific renderers avoid thousands of SVG DOM nodes. Gauge markers are rendered separately because their count is small and selection needs distinct hit targets.

Leaflet map events select the nearest indexed intersection or gauge. Every pointer action has a keyboard-equivalent control: origin and destination comboboxes list audited intersection IDs and coordinates; gauge rows select a gauge and pan the map; route results provide text summaries for users who cannot or do not want to use the map.

The map initializes to the audited bounds `35.38776..35.77269` latitude and `-82.70202..-82.20822` longitude. Invalid coordinates are excluded from the affected layer and counted in `MapDataWarnings`; valid entities still render. Roads with valid endpoints use a two-point straight polyline and do not claim a source road geometry that the graph does not contain.

## Data Models

### Graph contract constants

The contract is a versioned constant in `graphContract.ts` and is generated from the approved requirements audit, not inferred from whatever data happens to load.

```ts
export const GRAPH_CONTRACT = {
  labels: ["Intersection", "FloodGauge"],
  relationshipTypes: ["ROAD", "FLOODS"],
  counts: { intersections: 20896, gauges: 477, roads: 46401, floods: 477 },
  intersectionProperties: {
    id: "Integer", lat: "Float", lon: "Float", component_id: "Integer",
    is_flooded: "Boolean", is_lcc: "Boolean", hwm_count: "Integer",
  },
  gaugeProperties: { hwm_id: "Integer", affected_count: "Integer" },
  roadProperties: { length_m: "Float", status: "String" },
  floodProperties: {},
  roadStatuses: ["dry", "frontier", "submerged"],
  coordinateBounds: {
    minLat: 35.38776, maxLat: 35.77269,
    minLon: -82.70202, maxLon: -82.20822,
  },
} as const;
```

The loader compares the asset manifest, hydrated query counts, property-presence checks, scalar values, relationship endpoint validity, and known status values against this contract. A mismatch is an error, even if the graph could otherwise be queried.

### Scenario state and UI state

```ts
export interface AppState {
  phase: "booting" | "hydrating" | "validating" | "ready" | "analysis" | "error";
  graph: ValidatedGraphSession | null;
  scenario: ScenarioOverlay | null;
  previousKpis: LiveKpis | null;
  kpis: LiveKpis | null;
  ranking: readonly GaugeRankingRow[];
  originId: IntersectionId | null;
  destinationId: IntersectionId | null;
  baselineRoute: RouteResult | null;
  floodSafeRoute: RouteResult | null;
  diagnosis: IsolationDiagnosis | null;
  error: UserFacingError | null;
  announcement: string;
}
```

Previous KPI values are retained only to render direction indicators. They are updated atomically with the scenario revision so the panel cannot compare values from different scenarios.

### Presets

The preset catalog contains at least:

| ID | Display name | Severity | Node intensity | Road intensity |
|---|---|---:|---:|---:|
| `clear-conditions` | Clear Conditions | 0 | 1.00 | 1.00 |
| `flash-flood` | Flash Flood | 35 | 1.15 | 1.20 |
| `major-flood` | Major Flood | 65 | 1.35 | 1.40 |
| `hurricane-evacuation` | Hurricane Evacuation | 85 | 1.55 | 1.65 |

These are versioned application policy values. The selector displays severity, node intensity, and road intensity as the parameters that can change classification.
### Derived result invariants

The analysis layer must maintain these invariants:

- every route edge joins consecutive route intersection IDs and exists in the indexed graph;
- route distance is the sum of `length_m` for route edges within the chosen numeric tolerance;
- route status counts sum to `roadCount`;
- no flood-safe route contains a `submerged` road;
- flooded intersections plus active intersections equal total intersections;
- active component sizes sum to active intersections;
- fragmentation is within `[0, 1]` and is `0` when active intersections are zero;
- every audited gauge appears exactly once in the ranking;
- ranking order is descending by the three impact fields and ascending `hwm_id` for complete ties;
- all scenario results carry the same `scenarioRevision` as their input.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system, essentially a formal statement about what the system should do. Properties bridge human-readable requirements and executable correctness guarantees.*

Each property is implemented by one `fast-check` property test with at least 100 runs. Tests use bounded generated graph fixtures and pure services; they do not repeatedly hydrate the full production bundle.

### Property 1: Scenario determinism

For all valid bounded graph fixtures and valid `ScenarioInput` values, applying the same scenario twice SHALL produce structurally equal node classifications, road classifications, KPI values, gauge ranking order, and route results.

**Validates: Requirements 4.5**

### Property 2: Severity monotonicity

For all valid graph fixtures and two otherwise identical inputs where severity A is less than or equal to severity B, every intersection flooded at A SHALL also be flooded at B, and every road submerged at A SHALL also be submerged at B.

**Validates: Requirements 4.6**

### Property 3: Zero-severity reset boundary

For all valid graph fixtures and a zero-severity scenario without an explicitly documented non-zero baseline exception, every overlay road SHALL be `dry` and every overlay intersection SHALL be `active`.

**Validates: Requirements 4.3**

### Property 4: Flood-safe route and metric conservation

For all valid graph fixtures, valid scenarios, and returned routes, a flood-safe route SHALL contain no `submerged` road; its `frontierRoadOrdinals` SHALL equal the frontier roads on the path; its reported road count SHALL equal the number of path roads; its status counts SHALL sum to that road count; and its reported distance SHALL equal the sum of `length_m` values within the configured numeric tolerance.

**Validates: Requirements 6.2, 6.4**

### Property 5: Baseline shortest-path semantics

For all valid graph fixtures and route endpoints with a path, the baseline route SHALL equal the minimum-total-`length_m` directed path produced by a simple reference search that permits dry, frontier, and submerged roads.

**Validates: Requirements 6.3**

### Property 6: Active component and fragmentation conservation

For all valid graph fixtures and scenario overlays, active component sizes plus flooded intersection count SHALL equal total intersection count, active component sizes SHALL sum to active intersection count, and `Fragmentation_Index` SHALL equal `0` when active intersection count is zero or otherwise equal `1 - largestActiveComponentSize / activeIntersectionCount` within tolerance and remain in `[0, 1]`.

**Validates: Requirements 7.4, 8.3**

### Property 7: Gauge ranking ordering and tie-breaking

For all permutations of the same generated gauge-impact records, the ranking service SHALL return the same order, with adjacent rows ordered by descending flooded-road length, then descending flooded-road count, then descending linked-intersection `hwm_count`, and finally ascending `hwm_id` for complete ties.

**Validates: Requirements 9.2, 9.4**

### Property 8: Clear Conditions reset idempotence

For all valid graph fixtures and valid prior scenario states, selecting `Clear Conditions` SHALL produce the same zero-severity state as a fresh graph session, and selecting `Clear Conditions` repeatedly SHALL produce no additional state changes.

**Validates: Requirements 5.3**

### Property 9: Invalid-input preservation

For all valid scenario states and all generated finite or non-finite severity values outside `[0, 100]`, scenario input SHALL be rejected and node classifications, road classifications, KPI values, gauge ranking, and route results SHALL remain equal to the pre-input state.

**Validates: Requirements 4.4**

### Property 10: Contract mutation rejection

For all generated graph fixtures that mutate a required label, relationship type, property name, property type, or audited entity count, contract validation SHALL return a mismatch containing the changed contract detail and SHALL not return a graph-ready session.

**Validates: Requirements 1.2, 1.3**

### Property 11: Invalid-coordinate isolation

For all generated graph records containing both valid and invalid coordinates, map projection SHALL omit every invalid entity from its affected layer, report exactly the number of omitted entities, and retain every valid entity for rendering.

**Validates: Requirements 3.5**

### Property 12: Gauge source-data separation

For all generated gauge rows where `affected_count` differs from simulated one-hop impact, ranking SHALL use the simulated impact key for order while preserving the audited `affected_count` unchanged in the rendered row.

**Validates: Requirements 9.5**

### Property 13: Isolation diagnosis reference behavior

For all valid bounded graph fixtures with no flood-safe path, isolation diagnosis SHALL agree with a reference traversal for origin reachability, destination reachability, active component identifiers, reachable-from-origin count, and the ordered origin-side blocking frontier.

**Validates: Requirements 6.5, 7.1, 7.2**

## Error Handling

Errors are typed at the boundary and rendered without exposing raw stack traces as the primary message. Every error includes a stable `code`, a user-facing summary, optional technical detail for the diagnostics panel, and a recovery action when one exists.

### Error categories

| Code | Boundary | User behavior | Recovery |
|---|---|---|---|
| `GRAPH_ASSET_FETCH_FAILED` | Same-origin graph asset | Show graph unavailable state; keep all controls disabled | Retry fetch or reload |
| `GRAPH_ASSET_MANIFEST_MISMATCH` | Asset provenance | Show expected and actual source/count/hash details | Rebuild the verified asset |
| `WASM_INIT_FAILED` | WASM startup | Show runtime unavailable state | Reload; report browser support/runtime detail |
| `GRAPH_HYDRATION_FAILED` | Batched `UNWIND` load | Show graph load failure and batch diagnostic | Retry from a new database instance |
| `GRAPH_CONTRACT_MISMATCH` | Contract validator | Show each mismatch; never enter ready state | Replace asset or rebuild from audited source |
| `GRAPH_QUERY_FAILED` | Relate wire envelope | Preserve query code and safe diagnostic detail | Retry only a classified transient operation; otherwise fail visibly |
| `WASM_TRAP` | RelateDb call throws | Discard handle and show reload-required state | Create a new instance in a fresh worker or reload; never reuse handle |
| `INVALID_SCENARIO_INPUT` | Scenario controller | Keep last valid scenario and announce accepted range `0` through `100` | Enter a valid value |
| `INVALID_ENDPOINT` | Route controls | Explain that the selected ID is not in the validated graph | Choose another audited intersection |
| `NO_ROUTE` | Routing | Show explicit no-route state and diagnosis | Change endpoints or scenario |
| `INVALID_COORDINATE_OMITTED` | Map projection | Show omission count in diagnostics; render valid entities | Repair source asset before release if count is unexpected |
| `ANALYSIS_FAILED` | Pure analysis coordinator | Keep last valid result with stale/error marker | Retry current scenario or reload |
| `PERFORMANCE_BUDGET_EXCEEDED` | Instrumentation | Do not block analysis; expose diagnostic timing | Use profiling output to tune layer/index strategy |

The `GraphQueryError` stores the query identifier and Relate error envelope, but never logs parameter values that could contain sensitive future data. Current graph values are not secrets, but the logging policy remains safe by default.

### Failure containment

- A failed graph load cannot expose partially hydrated data to the UI. The loader disposes the database and clears all indexes before a retry.
- A contract mismatch disables scenario, endpoint, and route actions. The map may show a non-operational shell but must not suggest that analysis is valid.
- A failed scenario computation leaves the prior scenario and prior route/KPI result visible, marked as stale, while the error is announced.
- A failed route search returns `null` for that route kind plus a diagnosis request; it never returns a truncated path.
- Numeric calculations reject non-finite values. Distances are accumulated with a documented epsilon and formatted as meters without implying travel time.
- A missing coordinate omits only the affected map entity. It does not remove the entity from graph analysis or routing.
- Errors emitted before the live region exists are queued and announced when the emergency shell mounts.

## Testing Strategy

The test plan uses a dual approach: property-based tests verify universal pure-logic invariants, while unit, integration, smoke, accessibility, performance, and production-preview tests verify boundaries and concrete user flows.

### Unit tests

Unit tests cover:

- wire-envelope parsing, error conversion, and parameter JSON serialization;
- graph asset manifest validation and exact schema constants;
- scalar and finite-number validation for IDs, coordinates, `length_m`, and counts;
- graph index construction, spatial-grid lookup, and invalid-coordinate warnings;
- preset catalog shape and Custom-state transitions;
- severity classification examples at zero, threshold, and maximum severity;
- Dijkstra route reconstruction, zero-length edges, equal-cost tie-breaking, no-route results, and metric formatting;
- directed reachability versus weak active components;
- KPI previous/current/direction view models;
- reducer transitions, scenario revisions, stale-result rejection, and accessible announcements;
- gauge ranking examples and complete ties.

### Property-based tests

Use `fast-check` rather than a custom generator. Each property in the Correctness Properties section maps to one test function, uses a bounded graph fixture generator, and configures `numRuns: 100` or higher. Each test includes a comment in this format:

```ts
// Feature: flood-resilience-routing, Property 4: Flood-safe route and metric conservation
```

Generated fixtures should include:

- small directed graphs with isolated nodes, parallel edges, zero-length edges, cycles, disconnected components, and multiple equal-cost routes;
- valid and invalid audited scalar values;
- scenarios at severity `0`, thresholds, `100`, ordered severity pairs, and invalid inputs;
- permutations of gauge-impact records and complete ties;
- mixed valid and invalid map coordinates;
- contract mutations that alter one expected field at a time.

Property tests use a simple, obviously-correct reference implementation for shortest paths, reachability, components, and sorting. They must not call Leaflet, the full browser DOM, or a repeatedly hydrated production database.

### RelateDB/WASM integration tests

A small adapter test suite initializes the actual `@relate/relate-wasm@1.5.0` package, executes `RETURN 1`, hydrates a bounded fixture with the same parameterized query shapes as production, parses wire envelopes, and validates disposal. It includes a classified trap test using a controlled adapter seam so the test does not depend on inducing a real Rust panic.

A production graph verification test runs the build/export verification against `graph-compact.rl` in read-only mode and checks the audited counts, statuses, property presence, coordinate bounds, and one-to-one `FLOODS` links. It fails with the query/check name and diagnostic details if the source changes.

### Browser and accessibility verification

Use Playwright against the production preview, not a development-only mock. The Browser_Load_Smoke_Test will:

1. open the preview and collect uncaught page errors and console errors;
2. wait for the graph-ready status;
3. assert the visible Leaflet map, audited bounds, legend, origin and destination controls, KPI labels, and gauge ranking;
4. assert the loader diagnostic counts of 20,896 intersections, 477 gauges, 46,401 `ROAD`, and 477 `FLOODS` relationships;
5. select a preset, change severity, choose valid endpoint IDs through keyboard-accessible controls, and wait for either route results or an isolation diagnosis;
6. assert at least one KPI changed and the complete flow finished within 2 seconds on the Reference_Device;
7. assert no page errors, uncaught exceptions, or horizontal scrolling at viewport widths 320, 768, 1440, and 2,560 CSS pixels;
8. traverse controls with the keyboard and verify visible focus, accessible names, logical order, live-region announcements, and the non-map selection equivalents.

Visual regression checks cover the dark emergency theme, dry/frontier/submerged distinctions, selection state, warning/error state, and non-color indicators. Contrast and semantics are checked with an accessibility testing integration appropriate to the selected browser test setup.

### Map and performance verification

The map benchmark runs on the Reference_Device and records:

- map event timestamp;
- first scheduled render timestamp;
- final visible-layer revision timestamp;
- visible road/intersection/gauge candidate counts;
- scenario dispatch-to-KPI paint duration.

The release gate enforces p95 viewport interaction-to-render latency at or below 100 ms after initial layer preparation and the scenario-derived KPI update budget of 500 ms. Measurements include warm-up and repeated pan/zoom/severity changes. If the full graph exceeds the budget, the implementation must move analysis to the worker path or improve viewport/index batching before release; it must not reduce correctness by dropping entities without a reported omission.

### Build, typecheck, and release checks

The project will add these scripts during implementation:

- `npm run build`: Vite production build, including `.wasm` URL handling and verified graph assets;
- `npm run typecheck`: `tsc --noEmit` with application errors enabled and no blanket bypass;
- `npm run test`: unit and property tests;
- `npm run test:e2e`: production-preview Playwright checks;
- `npm run verify:graph`: source export, manifest, and audited contract verification.

Release verification runs graph verification, typecheck, build, and browser smoke in a known order. A failing check reports its name, command, exit status, and safe diagnostic output. `npm run build` and `npm run typecheck` are mandatory release gates from Requirement 11.

### Traceability

The approved requirements remain the source of acceptance criteria. The design properties trace pure behavior to Requirements 1.2, 1.3, 3.5, 4.3-4.6, 5.3, 6.2-6.5, 7.1, 7.2, 7.4, 8.3, and 9.2, 9.4, 9.5. The remaining criteria are covered by the named smoke, browser, integration, accessibility, performance, and release tests above. No application code is created by this design document.
