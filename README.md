# FloodLine

Flood-aware emergency routing for Asheville, NC, built on Relate: connected data, AI-assisted understanding, deterministic decisions.

![FloodLine Stormy Mountain data card](FloodLine_%20Stormy%20Mountain%20Data%20Card.png)

## Use case

After Helene-scale flooding, responders need to know which roads still connect a place to the rest of the network. FloodLine models the road network around Asheville as a graph and answers questions such as:

- Which intersections are cut off when a set of intersections is disabled?
- How many roads touch the disabled intersections?
- Which routes still work, and how much longer is the detour?
- Which flood gauges (high-water marks) sit near the damage?

The relationships that matter are road segments between intersections, intersections grouped into connected components, and flood gauges linked to the intersections they affected. A user can type a plain-language command, such as "disable the bridge at X", and the app turns it into a graph query and a routing result.

## How it uses Relate

- Mode: in memory (browser), backed by a single-file store (`graph-compact.rl`) that is the audited source of the graph
- Why this mode: The app runs as a static site with no server. Relate's WebAssembly build creates an in-memory database in the browser tab and hydrates it from a verified asset at startup, so judges can clone the repo, run `npm run dev`, and query the graph with no backend or signup. The single `.rl` file keeps the full audited graph in one inspectable file that the export script reads with `relate --read-only`. Its SHA-256 is recorded in the manifest and checked on every build.
- What the graph models:
  - `Intersection` nodes: id, lat, lon, `component_id`, `is_flooded`, `is_lcc`, `hwm_count` (20,896 nodes)
  - `ROAD` relationships between intersections: length in meters and status `dry`, `frontier`, or `submerged` (46,401 relationships)
  - `FloodGauge` nodes: high-water mark id and the number of affected intersections (477 nodes)
  - `FLOODS` relationships from gauges to intersections (477 relationships)

  At runtime, the app runs one allowlisted, parameterized Cypher query through Relate. It counts the roads incident to the disabled intersections (`MATCH (n:Intersection)-[r:ROAD]-() WHERE n.id IN $disabled RETURN count(DISTINCT r)`). The Command Center shows that query, its parameters, and its measured time. Routing and connected-component analysis run in TypeScript over the same validated snapshot.

## Setup and run

Prerequisites:

- A current Node.js release with npm
- A modern browser with WebAssembly support

Install and start the app:

```bash
npm install
cp .env.example .env        # optional: add VITE_CARTO_API_KEY for street tiles
npm run dev
```

Open the URL Vite prints (usually http://localhost:5173). The app loads the graph into Relate in the browser and shows the Command Center once the graph is validated.

Optional environment variables (see `.env.example`):

- `VITE_CARTO_API_KEY`: free CARTO Basemaps key for the Voyager street map. Without it, the map shows "API KEY REQUIRED" tiles instead of streets.

Other commands:

```bash
npm run verify:graph     # check the browser graph asset against the audited contract
npm run typecheck        # TypeScript check for app and Node config
npm test                 # unit, property, and integration tests (Vitest)
npm run test:e2e         # browser tests (Playwright)
npm run build            # verify:graph, typecheck, then a production build
npm run preview          # serve the production build on 127.0.0.1:4173
npm run export:graph     # regenerate public/graph-compact.* from graph-compact.rl
```

First result: after `npm run dev`, pick a preset scenario or disable intersections in the Command Center. The app then runs the allowlisted Cypher query against Relate and shows its parameters, the count of roads incident to the disabled intersections, and the measured query time.

## Where the data lives

- Audited Relate store (single file): `graph-compact.rl` (1.5 MB, tracked in git). Inspect it with:

  ```bash
  relate --read-only --database ./graph-compact.rl query "MATCH (n:Intersection) RETURN count(n)"
  ```

- Browser asset generated from that store: `public/graph-compact.records.json` (typed records) and `public/graph-compact.manifest.json` (source SHA-256, Relate version 1.5.0, counts, bounds, and component summary).
- Map basemap and road geometry: `public/osm-basemap.json`, `public/osm-overview.json`, and `public/osm-detail/`.
- Raw OpenStreetMap input (`north-carolina-261201.osm.pbf`, about 430 MB) is not needed to run the app.
