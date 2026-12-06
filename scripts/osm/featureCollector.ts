/**
 * Bounded feature collector for the detailed basemap (requirements 1.1, 1.2,
 * 1.5-1.9).
 *
 * Turns a stream of OpenStreetMap nodes, ways and relations into classified,
 * clipped basemap features. It serves the basemap only: road shapes and names
 * of audited ROADs come from `road_graph.json`, so there is no road matcher and
 * no retention of drivable ways for matching.
 *
 * Input
 *   `collectFeatures(source, options)` takes an `OsmSource` (anything with a
 *   replayable `readPass`, such as `PbfFile` from `pbfReader.ts`) or a plain
 *   iterable of elements, which is wrapped by `memorySource` so tests can use
 *   in-memory fixtures. The module has no file system access and does not
 *   import the PBF reader, so it also type-checks inside the app tsconfig.
 *
 * Retention (bounded)
 *   - Nodes are kept only inside the expanded bounds (graph bounds plus 0.02
 *     degrees). Each node coordinate is stored once, as one packed integer
 *     (degrees times 100000), in `inside`. Nodes outside the bounds are never
 *     retained in the first pass.
 *   - Ways that become lines are converted to in-bounds runs on the spot and
 *     their refs are dropped. Ways that can become polygons or relation
 *     members are kept as `{ refs, polygonClass }`, and only when at least one
 *     ref lies inside the bounds. Tags are reduced to the classifier result.
 *   - Relations are kept only when they are `type=multipolygon` with a
 *     supported water, area or building class; members are reduced to
 *     outer/inner way ids.
 *
 * Replays (each counts in `stats.replayPasses`)
 *   1. Way-order replay: if a node inside the bounds arrives after the first
 *      way, the stream is not node-first, so the first-pass way decisions may
 *      be wrong. Ways are re-read once with the complete node map.
 *   2. Missing-member replay: a relation that touches the bounds (one of its
 *      member ways was retained) may have members that were not retained
 *      because they lie outside the bounds. Those way ids are read once more.
 *      Members still absent afterwards are counted in
 *      `stats.missingRelationMembers`, and the relation is omitted and counted
 *      by the multipolygon assembly.
 *   3. Node-completion replay: a polygon kept whole needs the coordinates of
 *      its ring nodes that lie outside the bounds. Only those ids are read,
 *      and they go into `outside`, never into `inside`.
 *
 * Clipping
 *   - Lines are cut into runs of consecutive nodes inside the bounds. A run
 *     needs at least two distinct points. No boundary intersection point is
 *     invented, so a segment that crosses the boundary is dropped.
 *   - Polygons are kept whole and only when their ring intersects the bounds.
 *     Candidate rings are found by a vertex inside the bounds, so a ring that
 *     encloses the bounds without any vertex inside is not detected (the nodes
 *     of such a ring are not retained, by design).
 *
 * Determinism
 *   Output arrays are sorted by (type, OSM id, part), so the result does not
 *   depend on element order. All points are integers (degrees times
 *   `COLLECTOR_COORDINATE_SCALE`); polygon rings include the closing point,
 *   outer rings run counter-clockwise and holes clockwise.
 *
 * Classification (fixed, case-sensitive tag values)
 *   - `highway=<base>` or `<base>_link` for the 15 supported bases maps to the
 *     base class; `_link` inherits the base class.
 *   - `railway=rail` -> `rail`; `waterway=river|stream|canal` -> same class.
 *   - Polygons (closed ways and multipolygon relations), first match wins:
 *     `natural=water`, `waterway=riverbank`, `landuse=reservoir` -> `water`;
 *     `building=*` except `no` -> `building`; `landuse=forest|wood|grass|
 *     meadow|farmland|residential|commercial|industrial`; `natural=wood`;
 *     `leisure=golf_course|pitch|nature_reserve|park|garden`.
 *     The schema has no park class, so `leisure=park|garden` maps to `grass`.
 *   - `place=city|town|village|suburb|neighbourhood` with a non-empty name.
 *   - A road `OSM_Name` is the sanitized `name`, else the sanitized `ref`,
 *     else `null` (the absent marker).
 */
import { GRAPH_CONTRACT } from "../../src/data/graphContract.ts";
import type { CoordinateBounds } from "../../src/data/graphTypes.ts";
import {
  BASEMAP_FEATURE_CLASSES,
  BASEMAP_PLACE_TYPES,
  type BasemapFeatureClass,
  type BasemapPlaceType,
} from "../../src/basemap/basemapTypes.ts";
import {
  assembleMultipolygons,
  type LatLon,
  type MultipolygonAssemblyReport,
  type MultipolygonRelationInput,
} from "./multipolygonAssembly.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Integer coordinate scale of every collected point (degrees times this value). */
export const COLLECTOR_COORDINATE_SCALE = 100_000;

/** Margin added around the graph coordinate bounds, in degrees. */
export const BOUNDS_MARGIN_DEGREES = 0.02;

/** Tag keys requested from the reader, per element type. */
export const COLLECTOR_TAG_KEYS = {
  node: ["place", "name"],
  way: ["highway", "railway", "waterway", "natural", "landuse", "leisure", "building", "name", "ref"],
  relation: ["type", "natural", "waterway", "landuse", "leisure", "building"],
} as const;

// ---------------------------------------------------------------------------
// Source types (structurally identical to pbfReader.ts)
// ---------------------------------------------------------------------------

export type CollectorTags = Readonly<Record<string, string>>;

export interface CollectorNode {
  readonly type: "node";
  readonly id: number;
  readonly lat: number;
  readonly lon: number;
  readonly tags?: CollectorTags;
}

export interface CollectorWay {
  readonly type: "way";
  readonly id: number;
  readonly refs: readonly number[];
  readonly tags?: CollectorTags;
}

export interface CollectorRelationMember {
  readonly type: string;
  readonly ref: number;
  readonly role: string;
}

export interface CollectorRelation {
  readonly type: "relation";
  readonly id: number;
  readonly members: readonly CollectorRelationMember[];
  readonly tags?: CollectorTags;
}

export type CollectorElement = CollectorNode | CollectorWay | CollectorRelation;

export interface CollectorPassOptions {
  readonly tags?: {
    readonly node?: readonly string[];
    readonly way?: readonly string[];
    readonly relation?: readonly string[];
  };
  readonly filter?: {
    readonly nodes?: boolean | ((node: CollectorNode) => boolean);
    readonly ways?: boolean | ReadonlySet<number> | ((way: CollectorWay) => boolean);
    readonly relations?: boolean | ReadonlySet<number> | ((relation: CollectorRelation) => boolean);
  };
}

/** A replayable element source. `PbfFile` from `pbfReader.ts` satisfies it. */
export interface OsmSource {
  readPass(options?: CollectorPassOptions): AsyncIterable<CollectorElement>;
}

/**
 * Wraps in-memory elements as a replayable source with the same tag
 * projection and pass-filter semantics as the PBF reader. Elements are
 * delivered in the given order, so fixtures can be shuffled to test order
 * independence.
 */
export function memorySource(elements: Iterable<CollectorElement>): OsmSource {
  const list = [...elements];
  return {
    readPass(options: CollectorPassOptions = {}): AsyncIterable<CollectorElement> {
      return {
        async *[Symbol.asyncIterator](): AsyncGenerator<CollectorElement, void, undefined> {
          for (const element of list) {
            const projected = projectElement(element, options);
            if (projected !== null) yield projected;
          }
        },
      };
    },
  };
}

function projectTags(tags: CollectorTags | undefined, keys: readonly string[] | undefined): CollectorTags | undefined {
  if (tags === undefined || keys === undefined || keys.length === 0) return undefined;
  const out: Record<string, string> = {};
  let any = false;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(tags, key)) {
      out[key] = tags[key]!;
      any = true;
    }
  }
  return any ? out : undefined;
}

function withTags<T extends CollectorElement>(element: T, tags: CollectorTags | undefined): T {
  const { tags: _drop, ...rest } = element;
  void _drop;
  return (tags === undefined ? rest : { ...rest, tags }) as T;
}

function projectElement(element: CollectorElement, options: CollectorPassOptions): CollectorElement | null {
  const filter = options.filter ?? {};
  switch (element.type) {
    case "node": {
      const node = withTags(element, projectTags(element.tags, options.tags?.node));
      const rule = filter.nodes;
      if (rule === false) return null;
      if (typeof rule === "function" && !rule(node)) return null;
      return node;
    }
    case "way": {
      const way = withTags(element, projectTags(element.tags, options.tags?.way));
      const rule = filter.ways;
      if (rule === false) return null;
      if (typeof rule === "function" && !rule(way)) return null;
      if (rule !== undefined && rule !== true && typeof rule !== "function" && !rule.has(way.id)) return null;
      return way;
    }
    case "relation": {
      const relation = withTags(element, projectTags(element.tags, options.tags?.relation));
      const rule = filter.relations;
      if (rule === false) return null;
      if (typeof rule === "function" && !rule(relation)) return null;
      if (rule !== undefined && rule !== true && typeof rule !== "function" && !rule.has(relation.id)) return null;
      return relation;
    }
  }
}

function isSource(input: OsmSource | Iterable<CollectorElement>): input is OsmSource {
  return typeof (input as OsmSource).readPass === "function";
}

// ---------------------------------------------------------------------------
// Output types
// ---------------------------------------------------------------------------

/** `[lat, lon]` in degrees times `COLLECTOR_COORDINATE_SCALE`, rounded. */
export type IntPoint = readonly [lat: number, lon: number];

export interface CollectedLine {
  /** OSM way id. */
  readonly osmId: number;
  /** Index of the in-bounds run within the way, starting at 0. */
  readonly part: number;
  readonly class: BasemapFeatureClass;
  /** Road `OSM_Name` for highway lines; always `null` for rail and waterway lines. */
  readonly name: string | null;
  /** At least two distinct points. */
  readonly points: readonly IntPoint[];
}

export interface CollectedPolygon {
  readonly osmType: "way" | "relation";
  readonly osmId: number;
  /** Polygon index within a relation; 0 for a way. */
  readonly part: number;
  readonly class: BasemapFeatureClass;
  /** `rings[0]` is the outer ring (counter-clockwise), the rest are holes (clockwise). Rings are closed. */
  readonly rings: readonly (readonly IntPoint[])[];
}

export interface CollectedPlace {
  /** OSM node id. */
  readonly osmId: number;
  readonly placeType: BasemapPlaceType;
  readonly name: string;
  readonly point: IntPoint;
}

export interface CollectionStats {
  /** Total passes over the source, the first pass included. */
  readonly passes: number;
  /** Passes after the first. */
  readonly replayPasses: number;
  /** Why replays ran. */
  readonly replays: {
    /** The stream was not node-first, so ways were read again. */
    readonly wayOrder: boolean;
    /** Way ids requested by the missing-member replay. */
    readonly missingMemberWaysRequested: number;
    /** Node ids requested by the node-completion replay. */
    readonly outsideNodesRequested: number;
  };
  /** Nodes decoded in the first pass. */
  readonly nodesSeen: number;
  readonly waysSeen: number;
  readonly relationsSeen: number;
  /** Nodes retained inside the expanded bounds. */
  readonly nodesRetained: number;
  /** Nodes outside the bounds, fetched only to complete retained polygons. */
  readonly outsideNodesRetained: number;
  /** Polygon and relation-member ways retained with refs. */
  readonly waysRetained: number;
  /** Supported multipolygon relations read. */
  readonly relationsRetained: number;
  /** Retained relations with at least one retained member way. */
  readonly relationsTouched: number;
  /** Distinct member ways of touched relations that no pass could supply. */
  readonly missingRelationMembers: number;
  /** Polygon-tagged ways that are not closed (kept only as possible relation members). */
  readonly unclosedPolygonWays: number;
  /** Closed polygon ways skipped because a ring node had no coordinate. */
  readonly polygonWaysMissingNodes: number;
  /** Rings dropped after rounding left fewer than four distinct points or zero area. */
  readonly degenerateRings: number;
  /** Bounds of all valid node coordinates seen in the first pass, or null when none. */
  readonly observedNodeBounds: CoordinateBounds | null;
  /** Emitted features (lines, polygons and places) per class, in schema order. */
  readonly featureCountsByClass: Readonly<Record<string, number>>;
}

export interface CollectedFeatures {
  /** Graph coordinate bounds as given. */
  readonly graphBounds: CoordinateBounds;
  /** Graph bounds plus the margin; everything is restricted to this area. */
  readonly bounds: CoordinateBounds;
  readonly coordinateScale: typeof COLLECTOR_COORDINATE_SCALE;
  /** Sorted by (osmId, part). */
  readonly lines: readonly CollectedLine[];
  /** Sorted by (osmType with way first, osmId, part). */
  readonly polygons: readonly CollectedPolygon[];
  /** Sorted by osmId. */
  readonly places: readonly CollectedPlace[];
  /** Counts for the build log and manifest, including omitted relation ids. */
  readonly multipolygons: MultipolygonAssemblyReport;
  readonly stats: CollectionStats;
}

export interface CollectOptions {
  /** Graph coordinate bounds. Default: `GRAPH_CONTRACT.coordinateBounds`. */
  readonly bounds?: CoordinateBounds;
  /** Margin in degrees. Default: `BOUNDS_MARGIN_DEGREES`. */
  readonly marginDegrees?: number;
  /** Receives one progress line per pass. */
  readonly log?: (message: string) => void;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

const HIGHWAY_BASES: readonly BasemapFeatureClass[] = [
  "motorway",
  "trunk",
  "primary",
  "secondary",
  "tertiary",
  "unclassified",
  "residential",
  "living_street",
  "service",
  "track",
  "path",
  "footway",
  "cycleway",
  "steps",
  "pedestrian",
];
const HIGHWAY_CLASS_BY_BASE: ReadonlyMap<string, BasemapFeatureClass> = new Map(
  HIGHWAY_BASES.map((cls) => [cls as string, cls]),
);

const WATERWAY_LINE_CLASSES: ReadonlyMap<string, BasemapFeatureClass> = new Map<string, BasemapFeatureClass>([
  ["river", "river"],
  ["stream", "stream"],
  ["canal", "canal"],
]);

const LANDUSE_CLASSES: ReadonlyMap<string, BasemapFeatureClass> = new Map<string, BasemapFeatureClass>([
  ["forest", "forest"],
  ["wood", "wood"],
  ["grass", "grass"],
  ["meadow", "meadow"],
  ["farmland", "farmland"],
  ["residential", "landuse-residential"],
  ["commercial", "commercial"],
  ["industrial", "industrial"],
]);

const LEISURE_CLASSES: ReadonlyMap<string, BasemapFeatureClass> = new Map<string, BasemapFeatureClass>([
  ["golf_course", "golf"],
  ["pitch", "pitch"],
  ["nature_reserve", "nature-reserve"],
  // The v2 schema has no park class; parks and gardens draw as grass.
  ["park", "grass"],
  ["garden", "grass"],
]);

const PLACE_TYPES: ReadonlySet<string> = new Set(BASEMAP_PLACE_TYPES);

function tag(tags: CollectorTags | undefined, key: string): string | undefined {
  if (tags === undefined || !Object.prototype.hasOwnProperty.call(tags, key)) return undefined;
  return tags[key];
}

/** Highway class of a `highway` tag value; `_link` variants inherit the base class. */
export function classifyHighway(value: string | undefined): BasemapFeatureClass | null {
  if (value === undefined) return null;
  const base = value.endsWith("_link") ? value.slice(0, -"_link".length) : value;
  return HIGHWAY_CLASS_BY_BASE.get(base) ?? null;
}

/** Water, building or area class of a polygon's tags (closed way or multipolygon relation). */
export function classifyPolygonTags(tags: CollectorTags | undefined): BasemapFeatureClass | null {
  if (
    tag(tags, "natural") === "water" ||
    tag(tags, "waterway") === "riverbank" ||
    tag(tags, "landuse") === "reservoir"
  ) {
    return "water";
  }
  const building = tag(tags, "building");
  if (building !== undefined && building !== "" && building !== "no") return "building";
  const landuse = tag(tags, "landuse");
  if (landuse !== undefined) {
    const cls = LANDUSE_CLASSES.get(landuse);
    if (cls !== undefined) return cls;
  }
  if (tag(tags, "natural") === "wood") return "wood";
  const leisure = tag(tags, "leisure");
  if (leisure !== undefined) {
    const cls = LEISURE_CLASSES.get(leisure);
    if (cls !== undefined) return cls;
  }
  return null;
}

export type WayClassification =
  | { readonly kind: "line"; readonly class: BasemapFeatureClass; readonly isRoad: boolean }
  | { readonly kind: "polygon"; readonly class: BasemapFeatureClass };

/**
 * Class of a way from its tags. Lines win over polygons, in this order:
 * highway, railway, waterway line. Otherwise the way is a polygon candidate.
 */
export function classifyWayTags(tags: CollectorTags | undefined): WayClassification | null {
  const highway = classifyHighway(tag(tags, "highway"));
  if (highway !== null) return { kind: "line", class: highway, isRoad: true };
  if (tag(tags, "railway") === "rail") return { kind: "line", class: "rail", isRoad: false };
  const waterway = tag(tags, "waterway");
  if (waterway !== undefined) {
    const cls = WATERWAY_LINE_CLASSES.get(waterway);
    if (cls !== undefined) return { kind: "line", class: cls, isRoad: false };
  }
  const polygon = classifyPolygonTags(tags);
  return polygon === null ? null : { kind: "polygon", class: polygon };
}

/** Place type of a node's tags, or null when it is not a supported place. */
export function classifyPlace(tags: CollectorTags | undefined): BasemapPlaceType | null {
  const place = tag(tags, "place");
  return place !== undefined && PLACE_TYPES.has(place) ? (place as BasemapPlaceType) : null;
}

const CONTROL_AND_BIDI = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/gu;
const MARKUP_DELIMITERS = /[<>]/gu;

/**
 * Removes control characters, bidirectional controls and markup delimiters
 * (`<`, `>`), collapses whitespace and trims. Returns null when nothing is left.
 */
export function sanitizeOsmName(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const cleaned = raw
    .replace(CONTROL_AND_BIDI, " ")
    .replace(MARKUP_DELIMITERS, "")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned === "" ? null : cleaned;
}

/** Road `OSM_Name`: sanitized `name`, else sanitized `ref`, else null. */
export function roadName(tags: CollectorTags | undefined): string | null {
  return sanitizeOsmName(tag(tags, "name")) ?? sanitizeOsmName(tag(tags, "ref"));
}

/** Graph coordinate bounds expanded by `marginDegrees` on all four sides. */
export function expandBounds(bounds: CoordinateBounds, marginDegrees: number = BOUNDS_MARGIN_DEGREES): CoordinateBounds {
  return {
    minLat: bounds.minLat - marginDegrees,
    maxLat: bounds.maxLat + marginDegrees,
    minLon: bounds.minLon - marginDegrees,
    maxLon: bounds.maxLon + marginDegrees,
  };
}

// ---------------------------------------------------------------------------
// Packed coordinates and geometry helpers
// ---------------------------------------------------------------------------

const S = COLLECTOR_COORDINATE_SCALE;
const LAT_OFFSET = 90 * S;
const LON_OFFSET = 180 * S;
const LON_RANGE = 2 ** 26; // > 360 * S, keeps the packed value below 2^53

function isValidCoordinate(lat: number, lon: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

function packInts(latI: number, lonI: number): number {
  return (latI + LAT_OFFSET) * LON_RANGE + (lonI + LON_OFFSET);
}

function unpack(packed: number): IntPoint {
  const latPart = Math.floor(packed / LON_RANGE);
  return [latPart - LAT_OFFSET, packed - latPart * LON_RANGE - LON_OFFSET];
}

function samePoint(a: IntPoint, b: IntPoint): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

/** Doubled signed area in the (lon, lat) plane. Positive means counter-clockwise. */
function signedArea2(points: readonly IntPoint[]): number {
  const origin = points[0]!;
  let sum = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const ax = points[i]![1] - origin[1];
    const ay = points[i]![0] - origin[0];
    const bx = points[i + 1]![1] - origin[1];
    const by = points[i + 1]![0] - origin[0];
    sum += ax * by - bx * ay;
  }
  return sum;
}

/** Rectangle in scaled units. */
interface ScaledRect {
  readonly minLat: number;
  readonly maxLat: number;
  readonly minLon: number;
  readonly maxLon: number;
}

function pointInRect(p: IntPoint, r: ScaledRect): boolean {
  return p[0] >= r.minLat && p[0] <= r.maxLat && p[1] >= r.minLon && p[1] <= r.maxLon;
}

/** Liang-Barsky test of a segment against a closed rectangle (x = lon, y = lat). */
function segmentIntersectsRect(a: IntPoint, b: IntPoint, r: ScaledRect): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = b[1] - a[1];
  const dy = b[0] - a[0];
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0;
    const t = q / p;
    if (p < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
    return true;
  };
  return (
    clip(-dx, a[1] - r.minLon) && clip(dx, r.maxLon - a[1]) && clip(-dy, a[0] - r.minLat) && clip(dy, r.maxLat - a[0])
  );
}

function pointInRing(p: readonly [number, number], ring: readonly IntPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const ay = ring[j]![0];
    const ax = ring[j]![1];
    const by = ring[i]![0];
    const bx = ring[i]![1];
    if (ay > p[0] !== by > p[0] && p[1] < ((bx - ax) * (p[0] - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

/** True when a closed ring shares any point with the rectangle. */
export function ringIntersectsRect(ring: readonly IntPoint[], rect: ScaledRect): boolean {
  for (const p of ring) if (pointInRect(p, rect)) return true;
  for (let i = 0; i < ring.length - 1; i++) {
    if (segmentIntersectsRect(ring[i]!, ring[i + 1]!, rect)) return true;
  }
  return pointInRing([rect.minLat, rect.minLon], ring);
}

/**
 * Converts ring points to a clean closed ring: consecutive duplicates removed,
 * closed, at least four points, non-zero area. Returns null when it degenerates.
 */
function cleanRing(points: readonly IntPoint[]): IntPoint[] | null {
  const out: IntPoint[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last === undefined || !samePoint(last, p)) out.push(p);
  }
  if (out.length > 1 && !samePoint(out[0]!, out[out.length - 1]!)) out.push(out[0]!);
  if (out.length < 4 || signedArea2(out) === 0) return null;
  return out;
}

function orient(ring: readonly IntPoint[], counterClockwise: boolean): IntPoint[] {
  const isCcw = signedArea2(ring) > 0;
  return isCcw === counterClockwise ? [...ring] : [...ring].reverse();
}

// ---------------------------------------------------------------------------
// Collector
// ---------------------------------------------------------------------------

interface RetainedWay {
  readonly refs: readonly number[];
  /** Class when the way is a closed polygon by itself; null for relation-member-only ways. */
  readonly polygonClass: BasemapFeatureClass | null;
}

interface RetainedRelation {
  readonly polygonClass: BasemapFeatureClass;
  readonly members: readonly CollectorRelationMember[];
}

function validateBounds(bounds: CoordinateBounds, margin: number): void {
  const ok =
    Number.isFinite(margin) &&
    margin >= 0 &&
    Number.isFinite(bounds.minLat) &&
    Number.isFinite(bounds.maxLat) &&
    Number.isFinite(bounds.minLon) &&
    Number.isFinite(bounds.maxLon) &&
    bounds.minLat <= bounds.maxLat &&
    bounds.minLon <= bounds.maxLon;
  if (!ok) throw new RangeError("collectFeatures: bounds must be finite with min <= max and margin >= 0");
}

/**
 * Collects classified, clipped features from `input`. Pure with respect to the
 * file system; reads `input` once and replays it as described in the module
 * header.
 */
export async function collectFeatures(
  input: OsmSource | Iterable<CollectorElement>,
  options: CollectOptions = {},
): Promise<CollectedFeatures> {
  const source = isSource(input) ? input : memorySource(input);
  const graphBounds = options.bounds ?? GRAPH_CONTRACT.coordinateBounds;
  const margin = options.marginDegrees ?? BOUNDS_MARGIN_DEGREES;
  validateBounds(graphBounds, margin);
  const bounds = expandBounds(graphBounds, margin);
  const rect: ScaledRect = {
    minLat: bounds.minLat * S,
    maxLat: bounds.maxLat * S,
    minLon: bounds.minLon * S,
    maxLon: bounds.maxLon * S,
  };
  const log = options.log ?? (() => undefined);

  const inside = new Map<number, number>();
  const outside = new Map<number, number>();
  const relations = new Map<number, RetainedRelation>();
  const places = new Map<number, CollectedPlace>();
  let ways = new Map<number, RetainedWay>();
  let lines: CollectedLine[] = [];

  let nodesSeen = 0;
  let waysSeen = 0;
  let relationsSeen = 0;
  let unclosedPolygonWays = 0;
  let sawWay = false;
  let lateNode = false;
  let replayPasses = 0;
  let wayOrderReplay = false;
  let missingMemberWaysRequested = 0;
  let outsideNodesRequested = 0;
  let observed: { minLat: number; maxLat: number; minLon: number; maxLon: number } | null = null;

  const isInside = (lat: number, lon: number): boolean =>
    lat >= bounds.minLat && lat <= bounds.maxLat && lon >= bounds.minLon && lon <= bounds.maxLon;

  const pointOf = (nodeId: number): IntPoint | undefined => {
    const packed = inside.get(nodeId) ?? outside.get(nodeId);
    return packed === undefined ? undefined : unpack(packed);
  };

  const touches = (refs: readonly number[]): boolean => {
    for (const ref of refs) if (inside.has(ref)) return true;
    return false;
  };

  // Node filter of the first pass: counts, observes, and keeps inside nodes only.
  const nodePredicate = (node: CollectorNode): boolean => {
    nodesSeen++;
    if (!isValidCoordinate(node.lat, node.lon)) return false;
    observed =
      observed === null
        ? { minLat: node.lat, maxLat: node.lat, minLon: node.lon, maxLon: node.lon }
        : {
            minLat: Math.min(observed.minLat, node.lat),
            maxLat: Math.max(observed.maxLat, node.lat),
            minLon: Math.min(observed.minLon, node.lon),
            maxLon: Math.max(observed.maxLon, node.lon),
          };
    const keep = isInside(node.lat, node.lon);
    if (keep && sawWay) lateNode = true;
    return keep;
  };

  const handleNode = (node: CollectorNode): void => {
    if (!isValidCoordinate(node.lat, node.lon) || !isInside(node.lat, node.lon)) return;
    const latI = Math.round(node.lat * S);
    const lonI = Math.round(node.lon * S);
    inside.set(node.id, packInts(latI, lonI));
    const placeType = classifyPlace(node.tags);
    if (placeType === null) return;
    const name = sanitizeOsmName(tag(node.tags, "name"));
    if (name === null) return;
    places.set(node.id, { osmId: node.id, placeType, name, point: [latI, lonI] });
  };

  const emitLineRuns = (way: CollectorWay, cls: BasemapFeatureClass, name: string | null): void => {
    let run: IntPoint[] = [];
    let part = 0;
    const flush = (): void => {
      if (run.length >= 2) lines.push({ osmId: way.id, part: part++, class: cls, name, points: run });
      run = [];
    };
    for (const ref of way.refs) {
      const packed = inside.get(ref);
      if (packed === undefined) {
        flush();
        continue;
      }
      const point = unpack(packed);
      const last = run[run.length - 1];
      if (last === undefined || !samePoint(last, point)) run.push(point);
    }
    flush();
  };

  const handleWay = (way: CollectorWay): void => {
    const classification = classifyWayTags(way.tags);
    if (classification?.kind === "line") {
      emitLineRuns(way, classification.class, classification.isRoad ? roadName(way.tags) : null);
      return;
    }
    if (!touches(way.refs)) return;
    let polygonClass: BasemapFeatureClass | null = null;
    if (classification?.kind === "polygon") {
      const closed = way.refs.length >= 4 && way.refs[0] === way.refs[way.refs.length - 1];
      if (closed) polygonClass = classification.class;
      else unclosedPolygonWays++;
    }
    ways.set(way.id, { refs: way.refs, polygonClass });
  };

  const handleRelation = (relation: CollectorRelation): void => {
    if (tag(relation.tags, "type") !== "multipolygon") return;
    const polygonClass = classifyPolygonTags(relation.tags);
    if (polygonClass === null) return;
    const members = relation.members.filter(
      (m) => m.type === "way" && (m.role === "outer" || m.role === "inner"),
    );
    if (members.length === 0) return;
    relations.set(relation.id, { polygonClass, members });
  };

  // --- Pass 1: everything, in any order -----------------------------------
  log("[collect] pass 1: nodes, ways, relations");
  for await (const element of source.readPass({
    tags: COLLECTOR_TAG_KEYS,
    filter: {
      nodes: nodePredicate,
      ways: true,
      relations: (relation) => tag(relation.tags, "type") === "multipolygon",
    },
  })) {
    switch (element.type) {
      case "node":
        handleNode(element);
        break;
      case "way":
        sawWay = true;
        waysSeen++;
        handleWay(element);
        break;
      case "relation":
        relationsSeen++;
        handleRelation(element);
        break;
    }
  }

  // --- Replay 1: stream was not node-first ---------------------------------
  if (lateNode) {
    replayPasses++;
    wayOrderReplay = true;
    log("[collect] replay: nodes arrived after ways; re-reading ways with the complete node map");
    ways = new Map();
    lines = [];
    unclosedPolygonWays = 0;
    for await (const element of source.readPass({
      tags: { way: COLLECTOR_TAG_KEYS.way },
      filter: { nodes: false, ways: true, relations: false },
    })) {
      if (element.type === "way") handleWay(element);
    }
  }

  // --- Relations that touch the bounds, and their missing members ----------
  const touched = new Map<number, RetainedRelation>();
  const missingWayIds = new Set<number>();
  for (const [id, relation] of relations) {
    if (!relation.members.some((m) => ways.has(m.ref))) continue;
    touched.set(id, relation);
    for (const member of relation.members) if (!ways.has(member.ref)) missingWayIds.add(member.ref);
  }

  // --- Replay 2: member ways that were not retained ------------------------
  if (missingWayIds.size > 0) {
    replayPasses++;
    missingMemberWaysRequested = missingWayIds.size;
    log(`[collect] replay: reading ${missingWayIds.size} missing relation member ways`);
    for await (const element of source.readPass({
      tags: {},
      filter: { nodes: false, ways: missingWayIds, relations: false },
    })) {
      if (element.type === "way" && !ways.has(element.id)) ways.set(element.id, { refs: element.refs, polygonClass: null });
    }
  }
  const stillMissing = new Set<number>();
  for (const id of missingWayIds) if (!ways.has(id)) stillMissing.add(id);

  // --- Replay 3: ring nodes outside the bounds ------------------------------
  const neededNodes = new Set<number>();
  const need = (refs: readonly number[]): void => {
    for (const ref of refs) if (!inside.has(ref)) neededNodes.add(ref);
  };
  for (const way of ways.values()) if (way.polygonClass !== null) need(way.refs);
  for (const relation of touched.values()) {
    for (const member of relation.members) {
      const way = ways.get(member.ref);
      if (way !== undefined) need(way.refs);
    }
  }
  if (neededNodes.size > 0) {
    replayPasses++;
    outsideNodesRequested = neededNodes.size;
    log(`[collect] replay: reading ${neededNodes.size} ring nodes outside the bounds`);
    for await (const element of source.readPass({
      tags: {},
      filter: { nodes: (node) => neededNodes.has(node.id), ways: false, relations: false },
    })) {
      if (element.type !== "node" || inside.has(element.id) || !isValidCoordinate(element.lat, element.lon)) continue;
      outside.set(element.id, packInts(Math.round(element.lat * S), Math.round(element.lon * S)));
    }
  }

  // --- Polygons --------------------------------------------------------------
  const polygons: CollectedPolygon[] = [];
  let polygonWaysMissingNodes = 0;
  let degenerateRings = 0;

  const ringPoints = (nodeIds: readonly number[]): IntPoint[] | null => {
    const points: IntPoint[] = [];
    for (const id of nodeIds) {
      const point = pointOf(id);
      if (point === undefined) return null;
      points.push(point);
    }
    return points;
  };

  for (const [id, way] of ways) {
    if (way.polygonClass === null) continue;
    const points = ringPoints(way.refs);
    if (points === null) {
      polygonWaysMissingNodes++;
      continue;
    }
    const ring = cleanRing(points);
    if (ring === null) {
      degenerateRings++;
      continue;
    }
    polygons.push({ osmType: "way", osmId: id, part: 0, class: way.polygonClass, rings: [orient(ring, true)] });
  }

  const relationInputs: MultipolygonRelationInput[] = [];
  for (const [id, relation] of touched) relationInputs.push({ id, members: relation.members });
  const assembly = assembleMultipolygons(relationInputs, {
    wayRefs: (wayId) => ways.get(wayId)?.refs,
    nodeCoordinate: (nodeId): LatLon | undefined => {
      const point = pointOf(nodeId);
      return point === undefined ? undefined : [point[0] / S, point[1] / S];
    },
  });
  for (const assembled of assembly.assembled) {
    const polygonClass = relations.get(assembled.relationId)!.polygonClass;
    let part = 0;
    for (const polygon of assembled.polygons) {
      const outer = cleanRing(polygon.outer.points.map(toIntPoint));
      if (outer === null) {
        degenerateRings++;
        continue;
      }
      const outerTouchesBounds = polygon.outer.nodeIds.some((n) => inside.has(n)) || ringIntersectsRect(outer, rect);
      if (!outerTouchesBounds) continue;
      const rings: IntPoint[][] = [orient(outer, true)];
      for (const hole of polygon.holes) {
        const cleaned = cleanRing(hole.points.map(toIntPoint));
        if (cleaned === null) degenerateRings++;
        else rings.push(orient(cleaned, false));
      }
      polygons.push({ osmType: "relation", osmId: assembled.relationId, part: part++, class: polygonClass, rings });
    }
  }

  // --- Deterministic output ---------------------------------------------------
  lines.sort((a, b) => a.osmId - b.osmId || a.part - b.part);
  polygons.sort(
    (a, b) =>
      (a.osmType === b.osmType ? 0 : a.osmType === "way" ? -1 : 1) || a.osmId - b.osmId || a.part - b.part,
  );
  const placeList = [...places.values()].sort((a, b) => a.osmId - b.osmId);

  const counts = new Map<string, number>();
  const bump = (cls: string): void => {
    counts.set(cls, (counts.get(cls) ?? 0) + 1);
  };
  for (const line of lines) bump(line.class);
  for (const polygon of polygons) bump(polygon.class);
  if (placeList.length > 0) counts.set("place", placeList.length);
  const featureCountsByClass: Record<string, number> = {};
  for (const [cls, count] of [...counts].sort(([a], [b]) => classRank(a) - classRank(b))) featureCountsByClass[cls] = count;

  const observedBounds = observed as { minLat: number; maxLat: number; minLon: number; maxLon: number } | null;
  const stats: CollectionStats = {
    passes: 1 + replayPasses,
    replayPasses,
    replays: { wayOrder: wayOrderReplay, missingMemberWaysRequested, outsideNodesRequested },
    nodesSeen,
    waysSeen,
    relationsSeen,
    nodesRetained: inside.size,
    outsideNodesRetained: outside.size,
    waysRetained: ways.size,
    relationsRetained: relations.size,
    relationsTouched: touched.size,
    missingRelationMembers: stillMissing.size,
    unclosedPolygonWays,
    polygonWaysMissingNodes,
    degenerateRings,
    observedNodeBounds: observedBounds === null ? null : { ...observedBounds },
    featureCountsByClass,
  };
  log(
    `[collect] ${lines.length} line parts, ${polygons.length} polygons, ${placeList.length} places; ` +
      `${stats.passes} pass(es), ${assembly.report.relationsOmitted} relation(s) omitted, ` +
      `${stats.missingRelationMembers} missing member(s)`,
  );

  return {
    graphBounds,
    bounds,
    coordinateScale: COLLECTOR_COORDINATE_SCALE,
    lines,
    polygons,
    places: placeList,
    multipolygons: assembly.report,
    stats,
  };
}

function toIntPoint(point: LatLon): IntPoint {
  return [Math.round(point[0] * S), Math.round(point[1] * S)];
}

const CLASS_RANK: ReadonlyMap<string, number> = new Map(
  BASEMAP_FEATURE_CLASSES.map((cls, index) => [cls as string, index]),
);

function classRank(cls: string): number {
  return CLASS_RANK.get(cls) ?? Number.MAX_SAFE_INTEGER;
}
