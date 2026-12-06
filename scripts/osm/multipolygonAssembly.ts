/**
 * Pure, deterministic assembly of OpenStreetMap multipolygon relations.
 *
 * Joins member ways end to end (reversing as needed) into closed rings, keeps
 * outer and inner roles apart, assigns every inner ring to the one outer ring
 * that contains it, and orients rings with a fixed winding convention.
 *
 * The module has no I/O and no dependency on the PBF reader. Callers inject
 * two lookups: way id -> ordered node refs, and node id -> [lat, lon]. That
 * keeps the algorithm testable with in-memory fixtures.
 *
 * Determinism: the result depends only on the relation's member set, not on
 * member order or member orientation. Pieces are processed by ascending way
 * id (ties by source member position), rings and holes are returned sorted by
 * their smallest member way id, and every ring starts at the same node
 * regardless of input order.
 *
 * Winding convention (RFC 7946 / GeoJSON), measured in the planar
 * (x = longitude, y = latitude) plane:
 *   - outer rings are counter-clockwise (positive signed area);
 *   - inner rings (holes) are clockwise (negative signed area).
 * Opposite windings let a canvas `nonzero` fill cut holes out as well as
 * `evenodd` does. Reversing a ring keeps its first/closing node and its vertex
 * set, so orientation never changes which vertices a ring contains.
 *
 * Omission policy (requirements 1.3, 1.4): a relation that cannot be assembled
 * completely is omitted as a whole and reported with a reason and diagnostic
 * counts. Nothing is repaired or invented.
 */

/** `[latitude, longitude]` in WGS84 degrees, the same order as the polyline codec. */
export type LatLon = readonly [lat: number, lon: number];

/** A relation member as produced by `pbfReader.ts` (`OsmRelationMember`). */
export interface RelationMemberRef {
  readonly type: string;
  readonly ref: number;
  readonly role: string;
}

export interface MultipolygonRelationInput {
  readonly id: number;
  /** Members in source order. Source order is used only as a tie-break. */
  readonly members: readonly RelationMemberRef[];
}

export interface MultipolygonLookups {
  /** Ordered node refs of a way, or `undefined` when the way was not retained. */
  wayRefs(wayId: number): readonly number[] | undefined;
  /** Coordinate of a node, or `undefined` when the node was not retained. */
  nodeCoordinate(nodeId: number): LatLon | undefined;
}

/** A closed ring. `points[0]` equals `points[points.length - 1]`, with at least four points. */
export interface AssembledRing {
  /** Node ids, parallel to `points`, including the repeated closing node. */
  readonly nodeIds: readonly number[];
  readonly points: readonly LatLon[];
  /** Smallest member way id in this ring; the stable sort key. */
  readonly minWayId: number;
}

export interface AssembledPolygon {
  /** Counter-clockwise. */
  readonly outer: AssembledRing;
  /** Clockwise, sorted by `minWayId`. */
  readonly holes: readonly AssembledRing[];
}

export type OmissionReason =
  | "no-outer-members"
  | "missing-member"
  | "degenerate-way"
  | "unclosed-ring"
  | "missing-node"
  | "invalid-coordinates"
  | "degenerate-ring"
  | "orphan-inner"
  | "ambiguous-inner";

/** Fixed order, used for every per-reason counter so reports are byte-stable. */
export const OMISSION_REASONS: readonly OmissionReason[] = [
  "no-outer-members",
  "missing-member",
  "degenerate-way",
  "unclosed-ring",
  "missing-node",
  "invalid-coordinates",
  "degenerate-ring",
  "orphan-inner",
  "ambiguous-inner",
];

export interface RelationDiagnostics {
  /** Distinct member ways with role `outer` / `inner`. */
  readonly outerWayCount: number;
  readonly innerWayCount: number;
  /** Members that are not ways, or ways whose role is neither `outer` nor `inner`. */
  readonly ignoredMemberCount: number;
  /** Member way ids absent from the lookup, ascending. A collector can replay the PBF for these. */
  readonly missingWayIds: readonly number[];
  /** Member ways with fewer than two refs, or closed with fewer than four refs, ascending. */
  readonly degenerateWayIds: readonly number[];
  /** Open chains of ways that never closed (outer and inner combined). */
  readonly unclosedPieceCount: number;
  /** Member way ids in those open chains, ascending. */
  readonly unclosedWayIds: readonly number[];
  /** Distinct node ids that had no coordinate, ascending. */
  readonly missingNodeIds: readonly number[];
  readonly outerRingCount: number;
  readonly innerRingCount: number;
}

export type RelationAssemblyResult =
  | {
      readonly ok: true;
      readonly relationId: number;
      /** Sorted by the outer ring's `minWayId`. */
      readonly polygons: readonly AssembledPolygon[];
      readonly diagnostics: RelationDiagnostics;
    }
  | {
      readonly ok: false;
      readonly relationId: number;
      readonly reason: OmissionReason;
      readonly diagnostics: RelationDiagnostics;
    };

export interface AssembledRelation {
  readonly relationId: number;
  readonly polygons: readonly AssembledPolygon[];
}

export interface OmittedRelation {
  readonly relationId: number;
  readonly reason: OmissionReason;
  readonly diagnostics: RelationDiagnostics;
}

/** Counts for the build log and manifest diagnostics. */
export interface MultipolygonAssemblyReport {
  readonly relationsProcessed: number;
  readonly relationsAssembled: number;
  readonly relationsOmitted: number;
  /** Ascending relation ids. */
  readonly omittedRelationIds: readonly number[];
  /** Every reason present, in `OMISSION_REASONS` order. */
  readonly omittedByReason: Readonly<Record<OmissionReason, number>>;
  readonly polygonsEmitted: number;
  /** Open chains of ways, summed over omitted relations. */
  readonly unclosedPieces: number;
  /** Member ways inside those open chains, summed over omitted relations. */
  readonly unclosedWays: number;
  /** Member way references missing from the lookup, summed over omitted relations. */
  readonly missingMemberWays: number;
}

export interface MultipolygonBatchResult {
  /** Ascending relation id. */
  readonly assembled: readonly AssembledRelation[];
  /** Ascending relation id. */
  readonly omitted: readonly OmittedRelation[];
  readonly report: MultipolygonAssemblyReport;
}

export const OUTER_RING_WINDING = "counter-clockwise" as const;
export const INNER_RING_WINDING = "clockwise" as const;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Way ids that are `outer`/`inner` members of `relation` but that `hasWay`
 * does not know. Ascending and de-duplicated; use it to drive a replay pass.
 */
export function missingMemberWayIds(
  relation: MultipolygonRelationInput,
  hasWay: (wayId: number) => boolean,
): number[] {
  const missing = new Set<number>();
  for (const member of relation.members) {
    if (member.type === "way" && (member.role === "outer" || member.role === "inner") && !hasWay(member.ref)) {
      missing.add(member.ref);
    }
  }
  return [...missing].sort(byNumber);
}

/** Assembles one relation. Never throws for malformed data; omission is reported in the result. */
export function assembleMultipolygon(
  relation: MultipolygonRelationInput,
  lookups: MultipolygonLookups,
): RelationAssemblyResult {
  const outerMembers = collectRoleMembers(relation.members, "outer");
  const innerMembers = collectRoleMembers(relation.members, "inner");
  const ignoredMemberCount = relation.members.length - countRoleMembers(relation.members);

  const base = {
    outerWayCount: outerMembers.length,
    innerWayCount: innerMembers.length,
    ignoredMemberCount,
  };
  const fail = (reason: OmissionReason, extra: Partial<RelationDiagnostics> = {}): RelationAssemblyResult => ({
    ok: false,
    relationId: relation.id,
    reason,
    diagnostics: makeDiagnostics(base, extra),
  });

  if (outerMembers.length === 0) return fail("no-outer-members");

  // Resolve member ways; collect every problem before deciding, for complete diagnostics.
  const missingWayIds = new Set<number>();
  const degenerateWayIds = new Set<number>();
  const outerPieces = resolvePieces(outerMembers, lookups, missingWayIds, degenerateWayIds);
  const innerPieces = resolvePieces(innerMembers, lookups, missingWayIds, degenerateWayIds);
  if (missingWayIds.size > 0) {
    return fail("missing-member", {
      missingWayIds: [...missingWayIds].sort(byNumber),
      degenerateWayIds: [...degenerateWayIds].sort(byNumber),
    });
  }
  if (degenerateWayIds.size > 0) {
    return fail("degenerate-way", { degenerateWayIds: [...degenerateWayIds].sort(byNumber) });
  }

  const outerJoin = joinRings(outerPieces);
  const innerJoin = joinRings(innerPieces);
  const unclosedChains = [...outerJoin.unclosed, ...innerJoin.unclosed];
  if (unclosedChains.length > 0) {
    return fail("unclosed-ring", {
      unclosedPieceCount: unclosedChains.length,
      unclosedWayIds: [...new Set(unclosedChains.flat())].sort(byNumber),
      outerRingCount: outerJoin.rings.length,
      innerRingCount: innerJoin.rings.length,
    });
  }
  const ringCounts = { outerRingCount: outerJoin.rings.length, innerRingCount: innerJoin.rings.length };

  // Resolve coordinates.
  const missingNodeIds = new Set<number>();
  const outers: AssembledRing[] = [];
  const inners: AssembledRing[] = [];
  let invalidCoordinates = false;
  let degenerateRing = false;
  const resolve = (draft: RingDraft, wantCounterClockwise: boolean): AssembledRing | null => {
    const points: LatLon[] = [];
    for (const nodeId of draft.nodeIds) {
      const point = lookups.nodeCoordinate(nodeId);
      if (point === undefined) {
        missingNodeIds.add(nodeId);
        continue;
      }
      if (!isValidCoordinate(point)) {
        invalidCoordinates = true;
        continue;
      }
      points.push(point);
    }
    if (points.length !== draft.nodeIds.length) return null;
    const area = signedArea(points);
    if (area === 0) {
      degenerateRing = true;
      return null;
    }
    const isCounterClockwise = area > 0;
    if (isCounterClockwise === wantCounterClockwise) {
      return { nodeIds: draft.nodeIds, points, minWayId: draft.minWayId };
    }
    return {
      nodeIds: [...draft.nodeIds].reverse(),
      points: [...points].reverse(),
      minWayId: draft.minWayId,
    };
  };
  for (const draft of outerJoin.rings) {
    const ring = resolve(draft, true);
    if (ring) outers.push(ring);
  }
  for (const draft of innerJoin.rings) {
    const ring = resolve(draft, false);
    if (ring) inners.push(ring);
  }
  if (missingNodeIds.size > 0) {
    return fail("missing-node", { ...ringCounts, missingNodeIds: [...missingNodeIds].sort(byNumber) });
  }
  if (invalidCoordinates) return fail("invalid-coordinates", ringCounts);
  if (degenerateRing) return fail("degenerate-ring", ringCounts);

  // Assign each inner ring to exactly one outer ring.
  outers.sort(byMinWayId);
  inners.sort(byMinWayId);
  const holesByOuter: AssembledRing[][] = outers.map(() => []);
  for (const inner of inners) {
    let owner = -1;
    let owners = 0;
    for (let i = 0; i < outers.length; i++) {
      if (ringContainsRing(outers[i]!, inner)) {
        owners++;
        owner = i;
      }
    }
    if (owners === 0) return fail("orphan-inner", ringCounts);
    if (owners > 1) return fail("ambiguous-inner", ringCounts);
    holesByOuter[owner]!.push(inner);
  }

  const polygons: AssembledPolygon[] = outers.map((outer, i) => ({ outer, holes: holesByOuter[i]! }));
  return {
    ok: true,
    relationId: relation.id,
    polygons,
    diagnostics: makeDiagnostics(base, ringCounts),
  };
}

/** Assembles many relations and aggregates the counts needed for the build report. */
export function assembleMultipolygons(
  relations: Iterable<MultipolygonRelationInput>,
  lookups: MultipolygonLookups,
): MultipolygonBatchResult {
  const assembled: AssembledRelation[] = [];
  const omitted: OmittedRelation[] = [];
  const byReason = Object.fromEntries(OMISSION_REASONS.map((reason) => [reason, 0])) as Record<OmissionReason, number>;
  let relationsProcessed = 0;
  let polygonsEmitted = 0;
  let unclosedPieces = 0;
  let unclosedWays = 0;
  let missingMemberWays = 0;

  for (const relation of relations) {
    relationsProcessed++;
    const result = assembleMultipolygon(relation, lookups);
    if (result.ok) {
      assembled.push({ relationId: result.relationId, polygons: result.polygons });
      polygonsEmitted += result.polygons.length;
    } else {
      omitted.push({ relationId: result.relationId, reason: result.reason, diagnostics: result.diagnostics });
      byReason[result.reason]++;
      unclosedPieces += result.diagnostics.unclosedPieceCount;
      unclosedWays += result.diagnostics.unclosedWayIds.length;
      missingMemberWays += result.diagnostics.missingWayIds.length;
    }
  }

  assembled.sort((a, b) => a.relationId - b.relationId);
  omitted.sort((a, b) => a.relationId - b.relationId);
  return {
    assembled,
    omitted,
    report: {
      relationsProcessed,
      relationsAssembled: assembled.length,
      relationsOmitted: omitted.length,
      omittedRelationIds: omitted.map((entry) => entry.relationId),
      omittedByReason: byReason,
      polygonsEmitted,
      unclosedPieces,
      unclosedWays,
      missingMemberWays,
    },
  };
}

/** Signed area in the (lon, lat) plane. Positive means counter-clockwise. Exposed for tests. */
export function ringSignedArea(points: readonly LatLon[]): number {
  return signedArea(points);
}

// ---------------------------------------------------------------------------
// Member resolution
// ---------------------------------------------------------------------------

interface RoleMember {
  readonly wayId: number;
  /** Position in the relation's member list. */
  readonly position: number;
}

interface Piece {
  readonly wayId: number;
  readonly position: number;
  readonly refs: readonly number[];
}

function isRoleWay(member: RelationMemberRef): boolean {
  return member.type === "way" && (member.role === "outer" || member.role === "inner");
}

function countRoleMembers(members: readonly RelationMemberRef[]): number {
  let count = 0;
  for (const member of members) if (isRoleWay(member)) count++;
  return count;
}

/** Distinct ways of one role, sorted by (way id, first member position). */
function collectRoleMembers(members: readonly RelationMemberRef[], role: "outer" | "inner"): RoleMember[] {
  const first = new Map<number, number>();
  members.forEach((member, position) => {
    if (member.type === "way" && member.role === role && !first.has(member.ref)) first.set(member.ref, position);
  });
  return [...first.entries()]
    .map(([wayId, position]) => ({ wayId, position }))
    .sort((a, b) => a.wayId - b.wayId || a.position - b.position);
}

function resolvePieces(
  members: readonly RoleMember[],
  lookups: MultipolygonLookups,
  missingWayIds: Set<number>,
  degenerateWayIds: Set<number>,
): Piece[] {
  const pieces: Piece[] = [];
  for (const member of members) {
    const refs = lookups.wayRefs(member.wayId);
    if (refs === undefined) {
      missingWayIds.add(member.wayId);
      continue;
    }
    const closed = refs.length >= 2 && refs[0] === refs[refs.length - 1];
    if (refs.length < 2 || (closed && refs.length < 4)) {
      degenerateWayIds.add(member.wayId);
      continue;
    }
    pieces.push({ wayId: member.wayId, position: member.position, refs });
  }
  return pieces; // already ascending by (wayId, position)
}

// ---------------------------------------------------------------------------
// Ring joining
// ---------------------------------------------------------------------------

interface RingDraft {
  readonly nodeIds: readonly number[];
  readonly minWayId: number;
}

interface JoinResult {
  readonly rings: RingDraft[];
  /** One entry per open chain: the member way ids it contains, in chain order. */
  readonly unclosed: number[][];
}

/**
 * Greedy end-to-end joining. Pieces arrive sorted by (way id, position). The
 * lowest unused piece starts a chain; the chain then repeatedly takes the
 * lowest unused piece that touches its tail node, reversed when it arrives
 * from its far end. A chain that returns to its first node is a ring; a chain
 * with no continuation is reported as unclosed.
 */
function joinRings(pieces: readonly Piece[]): JoinResult {
  const rings: RingDraft[] = [];
  const unclosed: number[][] = [];
  const used = new Array<boolean>(pieces.length).fill(false);

  // Endpoint index over open pieces only. Lists are ascending because pieces are sorted.
  const touching = new Map<number, number[]>();
  const addEndpoint = (nodeId: number, index: number): void => {
    const list = touching.get(nodeId);
    if (list) list.push(index);
    else touching.set(nodeId, [index]);
  };
  pieces.forEach((piece, index) => {
    const first = piece.refs[0]!;
    const last = piece.refs[piece.refs.length - 1]!;
    if (first === last) return; // closed way: a ring on its own
    addEndpoint(first, index);
    addEndpoint(last, index);
  });

  for (let start = 0; start < pieces.length; start++) {
    if (used[start]) continue;
    used[start] = true;
    const startPiece = pieces[start]!;
    const nodeIds: number[] = [...startPiece.refs];
    const wayIds: number[] = [startPiece.wayId];

    if (nodeIds[0] !== nodeIds[nodeIds.length - 1]) {
      const head = nodeIds[0]!;
      for (;;) {
        const tail = nodeIds[nodeIds.length - 1]!;
        if (tail === head) break;
        const next = (touching.get(tail) ?? []).find((index) => !used[index]);
        if (next === undefined) break;
        used[next] = true;
        const piece = pieces[next]!;
        wayIds.push(piece.wayId);
        if (piece.refs[0] === tail) {
          for (let i = 1; i < piece.refs.length; i++) nodeIds.push(piece.refs[i]!);
        } else {
          for (let i = piece.refs.length - 2; i >= 0; i--) nodeIds.push(piece.refs[i]!);
        }
      }
    }

    if (nodeIds[0] === nodeIds[nodeIds.length - 1] && nodeIds.length >= 4) {
      rings.push({ nodeIds, minWayId: Math.min(...wayIds) });
    } else {
      unclosed.push(wayIds);
    }
  }

  rings.sort((a, b) => a.minWayId - b.minWayId);
  return { rings, unclosed };
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

function isValidCoordinate(point: LatLon): boolean {
  const [lat, lon] = point;
  return Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

/** Shoelace area with x = lon, y = lat, relative to the first vertex for precision. */
function signedArea(points: readonly LatLon[]): number {
  const origin = points[0]!;
  let sum = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const ax = points[i]![1] - origin[1];
    const ay = points[i]![0] - origin[0];
    const bx = points[i + 1]![1] - origin[1];
    const by = points[i + 1]![0] - origin[0];
    sum += ax * by - bx * ay;
  }
  return sum / 2;
}

type Location = "outside" | "boundary" | "inside";

/** Ray casting in the (lon, lat) plane with an exact boundary test. */
function locatePoint(point: LatLon, ring: readonly LatLon[]): Location {
  const px = point[1];
  const py = point[0];
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const ax = ring[j]![1];
    const ay = ring[j]![0];
    const bx = ring[i]![1];
    const by = ring[i]![0];
    const cross = (px - ax) * (by - ay) - (py - ay) * (bx - ax);
    if (
      cross === 0 &&
      px >= Math.min(ax, bx) &&
      px <= Math.max(ax, bx) &&
      py >= Math.min(ay, by) &&
      py <= Math.max(ay, by)
    ) {
      return "boundary";
    }
    if (ay > py !== by > py && px < ((bx - ax) * (py - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside ? "inside" : "outside";
}

/**
 * True when `inner` lies inside `outer`. The test point is the first inner
 * vertex; a vertex shared with or lying on the outer boundary is legal in OSM
 * but ambiguous for point-in-polygon, so such vertices are skipped in order.
 */
function ringContainsRing(outer: AssembledRing, inner: AssembledRing): boolean {
  for (let i = 0; i < inner.points.length - 1; i++) {
    const location = locatePoint(inner.points[i]!, outer.points);
    if (location === "boundary") continue;
    return location === "inside";
  }
  return false;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function byNumber(a: number, b: number): number {
  return a - b;
}

function byMinWayId(a: AssembledRing, b: AssembledRing): number {
  return a.minWayId - b.minWayId;
}

function makeDiagnostics(
  base: Pick<RelationDiagnostics, "outerWayCount" | "innerWayCount" | "ignoredMemberCount">,
  extra: Partial<RelationDiagnostics>,
): RelationDiagnostics {
  return {
    ...base,
    missingWayIds: [],
    degenerateWayIds: [],
    unclosedPieceCount: 0,
    unclosedWayIds: [],
    missingNodeIds: [],
    outerRingCount: 0,
    innerRingCount: 0,
    ...extra,
  };
}
