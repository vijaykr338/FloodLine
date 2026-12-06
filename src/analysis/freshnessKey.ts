/**
 * Shared freshness identity (floodline-stress-testing design, "Freshness and
 * result bundle").
 *
 * `StateFreshnessKey` names the scenario revision, stress revision, and
 * endpoints a result was computed for. It is declared in this tiny module,
 * which imports nothing but a type, so the pure analysis modules, the
 * application layer (`AnalysisKey` is an alias of it), and the test harness can
 * all use the one definition without an import cycle.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { IntersectionId } from "../data/graphTypes";

export interface StateFreshnessKey {
  readonly scenarioRevision: number;
  readonly stressRevision: number;
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
}

/**
 * Freshness key of an analysis request: scenario revision, stress revision, and endpoints.
 * Takes the request's shape structurally so this module stays free of coordinator imports.
 */
export function freshnessKeyOf(request: {
  readonly overlay: { readonly revision: number };
  readonly stress: { readonly revision: number };
  readonly originId: IntersectionId | null;
  readonly destinationId: IntersectionId | null;
}): StateFreshnessKey {
  return Object.freeze({
    scenarioRevision: request.overlay.revision,
    stressRevision: request.stress.revision,
    originId: request.originId,
    destinationId: request.destinationId,
  });
}

/** True when both keys are present and every field is equal. */
export function sameFreshnessKey(a: StateFreshnessKey | null, b: StateFreshnessKey | null): boolean {
  return (
    a !== null &&
    b !== null &&
    a.scenarioRevision === b.scenarioRevision &&
    a.stressRevision === b.stressRevision &&
    a.originId === b.originId &&
    a.destinationId === b.destinationId
  );
}
