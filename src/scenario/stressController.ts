/**
 * Pure stress controller: validates and applies FloodLine intersection
 * closures to an immutable `StressOverlay` (floodline-stress-testing design,
 * "Stress overlay and composite activity"; Error Handling).
 *
 * Transition policy (mirrors the scenario controller):
 * - `applied`   : a new overlay with revision exactly one higher.
 * - `unchanged` : valid no-op; the identical input overlay is returned and the
 *                 revision is not bumped. Duplicate disable / restore of an
 *                 enabled node carry `ALREADY_DISABLED` / `NOT_DISABLED`.
 * - `rejected`  : non-safe-integer ID (`INVALID_INTERSECTION_ID`) or safe ID
 *                 absent from the graph (`UNKNOWN_INTERSECTION`); the identical
 *                 input overlay is returned.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { GraphIndexes, IntersectionId } from "../data/graphTypes";
import type {
  StressController,
  StressMutationError,
  StressMutationErrorCode,
  StressOverlay,
  StressTransition,
} from "./scenarioTypes";

/** Set whose mutators throw, so a lookup set cannot be altered after creation. */
class ImmutableIdSet extends Set<IntersectionId> {
  constructor(values: Iterable<IntersectionId>) {
    super();
    for (const value of values) {
      super.add(value);
    }
    Object.freeze(this);
  }

  override add(): never {
    throw new TypeError("Stress overlay sets are immutable");
  }

  override delete(): never {
    throw new TypeError("Stress overlay sets are immutable");
  }

  override clear(): never {
    throw new TypeError("Stress overlay sets are immutable");
  }
}

/** The graph part the controller reads to validate IDs. */
export type StressGraph = Pick<GraphIndexes, "intersectionById">;

/** Builds a frozen overlay from sorted, deduplicated IDs. */
function buildOverlay(revision: number, sortedIds: readonly IntersectionId[]): StressOverlay {
  return Object.freeze({
    revision,
    disabledIntersectionIds: Object.freeze([...sortedIds]),
    disabledIntersectionSet: new ImmutableIdSet(sortedIds),
  });
}

/** Revision-zero overlay with no closures: the state of a fresh graph session. */
export function createInitialStressOverlay(): StressOverlay {
  return buildOverlay(0, []);
}

function describeValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "symbol" || typeof value === "bigint") return value.toString();
  if (typeof value === "object" && value !== null) return Object.prototype.toString.call(value);
  return String(value);
}

function mutationError(code: StressMutationErrorCode, intersectionId: unknown, message: string): StressMutationError {
  return Object.freeze({ code, intersectionId, message });
}

function rejected(overlay: StressOverlay, error: StressMutationError): StressTransition {
  return Object.freeze({ status: "rejected", overlay, error });
}

function unchanged(overlay: StressOverlay, error: StressMutationError | null): StressTransition {
  return Object.freeze({ status: "unchanged", overlay, error });
}

/** Builds a stress controller bound to one validated graph (or fixture). */
export function createStressController(graph: StressGraph): StressController {
  /** Returns an error when `id` is not a safe integer present in the graph. */
  function validate(id: unknown): StressMutationError | null {
    if (typeof id !== "number" || !Number.isSafeInteger(id)) {
      return mutationError(
        "INVALID_INTERSECTION_ID",
        id,
        `Intersection ID must be a safe integer; received ${describeValue(id)}.`,
      );
    }
    if (!graph.intersectionById.has(id)) {
      return mutationError("UNKNOWN_INTERSECTION", id, `Intersection ${id} is not in the audited graph.`);
    }
    return null;
  }

  function disable(overlay: StressOverlay, id: unknown): StressTransition {
    const invalid = validate(id);
    if (invalid !== null) return rejected(overlay, invalid);
    const intersectionId = id as IntersectionId;
    if (overlay.disabledIntersectionSet.has(intersectionId)) {
      return unchanged(
        overlay,
        mutationError("ALREADY_DISABLED", intersectionId, `Intersection ${intersectionId} is already disabled.`),
      );
    }
    const ids = [...overlay.disabledIntersectionIds, intersectionId].sort((a, b) => a - b);
    return Object.freeze({
      status: "applied",
      overlay: buildOverlay(overlay.revision + 1, ids),
      error: null,
    });
  }

  function restore(overlay: StressOverlay, id: unknown): StressTransition {
    const invalid = validate(id);
    if (invalid !== null) return rejected(overlay, invalid);
    const intersectionId = id as IntersectionId;
    if (!overlay.disabledIntersectionSet.has(intersectionId)) {
      return unchanged(
        overlay,
        mutationError("NOT_DISABLED", intersectionId, `Intersection ${intersectionId} is not disabled.`),
      );
    }
    const ids = overlay.disabledIntersectionIds.filter((value) => value !== intersectionId);
    return Object.freeze({
      status: "applied",
      overlay: buildOverlay(overlay.revision + 1, ids),
      error: null,
    });
  }

  function restoreAll(overlay: StressOverlay): StressTransition {
    if (overlay.disabledIntersectionIds.length === 0) {
      return unchanged(overlay, null);
    }
    return Object.freeze({
      status: "applied",
      overlay: buildOverlay(overlay.revision + 1, []),
      error: null,
    });
  }

  return { createInitialOverlay: createInitialStressOverlay, disable, restore, restoreAll };
}
