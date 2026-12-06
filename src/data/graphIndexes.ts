/**
 * Builds the hot-path lookup structures used by analysis and the map from a
 * validated `GraphSnapshot`: id lookups, directed adjacency, incident roads,
 * gauge-to-intersection links, and the spatial grid.
 *
 * Every intersection has an entry in each adjacency map (an empty frozen list
 * when it has no roads), so `get(id)` returns `undefined` only for ids that
 * are not in the graph. Road lists are in ascending ordinal order, so
 * parallel roads keep a stable order and traversal never depends on the order
 * of the input records.
 *
 * Intersections with unrenderable coordinates stay in every analysis index;
 * only the spatial grid skips them, and `mapWarnings` reports them.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import { computeMapDataWarnings } from "./graphSnapshot";
import { createSpatialGrid } from "./spatialGrid";
import type { SpatialGridOptions } from "./spatialGrid";
import type {
  FloodGaugeRecord,
  FloodLinkRecord,
  GraphIndexes,
  GraphSnapshot,
  HwmId,
  IntersectionId,
  IntersectionRecord,
  RoadRecord,
} from "./graphTypes";

/** Thrown when a snapshot references records that are not in it. Snapshots from `buildGraphSnapshot` never do. */
export class GraphIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphIndexError";
  }
}

const EMPTY_ROADS: readonly RoadRecord[] = Object.freeze([]);

/** `items` itself when already ascending by `pick`, otherwise a sorted copy. */
function ascendingBy<T>(items: readonly T[], pick: (item: T) => number): readonly T[] {
  for (let i = 1; i < items.length; i += 1) {
    if (pick(items[i - 1] as T) > pick(items[i] as T)) return items.slice().sort((a, b) => pick(a) - pick(b));
  }
  return items;
}

export function buildGraphIndexes(snapshot: GraphSnapshot, options: SpatialGridOptions = {}): GraphIndexes {
  const intersections: readonly IntersectionRecord[] = ascendingBy(snapshot.intersections, (node) => node.id);
  const gauges: readonly FloodGaugeRecord[] = ascendingBy(snapshot.gauges, (gauge) => gauge.hwm_id);
  const roads: readonly RoadRecord[] = ascendingBy(snapshot.roads, (road) => road.ordinal);
  const floods: readonly FloodLinkRecord[] = ascendingBy(snapshot.floods, (link) => link.hwm_id);

  const intersectionById = new Map<IntersectionId, IntersectionRecord>();
  const from = new Map<IntersectionId, RoadRecord[]>();
  const to = new Map<IntersectionId, RoadRecord[]>();
  const incident = new Map<IntersectionId, RoadRecord[]>();
  for (const node of intersections) {
    intersectionById.set(node.id, node);
    from.set(node.id, []);
    to.set(node.id, []);
    incident.set(node.id, []);
  }

  for (const road of roads) {
    const outgoing = from.get(road.fromId);
    const incoming = to.get(road.toId);
    if (outgoing === undefined || incoming === undefined) {
      throw new GraphIndexError(
        `ROAD ${road.ordinal} references Intersection ${outgoing === undefined ? road.fromId : road.toId}, which is not in the snapshot`,
      );
    }
    outgoing.push(road);
    incoming.push(road);
    (incident.get(road.fromId) as RoadRecord[]).push(road);
    // A self-loop is one incident road, not two.
    if (road.toId !== road.fromId) (incident.get(road.toId) as RoadRecord[]).push(road);
  }

  const gaugeByHwmId = new Map<HwmId, FloodGaugeRecord>();
  for (const gauge of gauges) gaugeByHwmId.set(gauge.hwm_id, gauge);

  const floodIntersectionByHwmId = new Map<HwmId, IntersectionId>();
  for (const link of floods) {
    if (!gaugeByHwmId.has(link.hwm_id)) {
      throw new GraphIndexError(`FLOODS link references FloodGauge ${link.hwm_id}, which is not in the snapshot`);
    }
    if (!intersectionById.has(link.intersectionId)) {
      throw new GraphIndexError(
        `FLOODS link for FloodGauge ${link.hwm_id} references Intersection ${link.intersectionId}, which is not in the snapshot`,
      );
    }
    floodIntersectionByHwmId.set(link.hwm_id, link.intersectionId);
  }

  return Object.freeze({
    intersectionById,
    gaugeByHwmId,
    roadsByFrom: freezeLists(from),
    roadsByTo: freezeLists(to),
    floodIntersectionByHwmId,
    incidentRoadsByIntersection: freezeLists(incident),
    spatialGrid: createSpatialGrid(intersections, options),
    mapWarnings: computeMapDataWarnings(snapshot),
  });
}

/** Freezes every list in place; empty lists share one frozen instance. */
function freezeLists(lists: Map<IntersectionId, RoadRecord[]>): ReadonlyMap<IntersectionId, readonly RoadRecord[]> {
  for (const [id, list] of lists) {
    (lists as Map<IntersectionId, readonly RoadRecord[]>).set(id, list.length === 0 ? EMPTY_ROADS : Object.freeze(list));
  }
  return lists;
}
