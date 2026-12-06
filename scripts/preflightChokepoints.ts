/**
 * Read-only preflight CLI: `npm exec -- tsx scripts/preflightChokepoints.ts`
 * (also `npm run preflight`).
 *
 * Thin adapter over `src/analysis/preflightAnalysis.ts`. It reads the audited
 * graph asset from `public/`, builds the validated snapshot and indexes, calls
 * the UI-independent preflight seam for the default demo request (Helene
 * Historic Peak, origin 3471362460, destination 169659519, no stress closures),
 * and prints the bounded diagnostic.
 *
 * Output: everything above the `--- phase timings` line is deterministic for
 * equal inputs. The timings section after it varies from run to run. Exit code
 * is 0 only when the diagnostic status is `ok`; every other state prints an
 * explicit failure block on stderr and exits 1 without a fabricated result.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PREFLIGHT_FACT_LIMIT,
  runPreflightAnalysis,
  type PreflightDiagnostic,
  type PreflightImpactFact,
  type PreflightRouteSummary,
} from "../src/analysis/preflightAnalysis.ts";
import type { GraphAssetRecords, GraphManifest } from "../src/data/graphAssetTypes.ts";
import { buildGraphIndexes } from "../src/data/graphIndexes.ts";
import { buildGraphSnapshot } from "../src/data/graphSnapshot.ts";
import type { IntersectionId } from "../src/data/graphTypes.ts";
import type { PresetId } from "../src/scenario/scenarioTypes.ts";

const ORIGIN_ID: IntersectionId = 3471362460;
const DEST_ID: IntersectionId = 169659519;
const PRESET_ID: PresetId = "helene-peak";

function readJson(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
}

function readRecords(filePath: string): GraphAssetRecords {
  const raw = readJson(filePath);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError("graph-compact.records.json must be an object containing typed record streams");
  }
  const streams = raw as Record<string, unknown>;
  for (const streamName of ["intersections", "gauges", "roads", "floods"] as const) {
    if (!Array.isArray(streams[streamName])) {
      throw new TypeError(`graph-compact.records.json is missing the ${streamName} record stream`);
    }
  }
  return {
    intersections: streams.intersections as GraphAssetRecords["intersections"],
    gauges: streams.gauges as GraphAssetRecords["gauges"],
    roads: streams.roads as GraphAssetRecords["roads"],
    floods: streams.floods as GraphAssetRecords["floods"],
  };
}

function readManifest(filePath: string): GraphManifest {
  const raw = readJson(filePath);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError("graph-compact.manifest.json must be an object");
  }
  return raw as GraphManifest;
}

const formatKm = (meters: number): string => `${(meters / 1000).toFixed(2)} km`;
const formatDeltaKm = (meters: number): string => `${meters >= 0 ? "+" : "-"}${(Math.abs(meters) / 1000).toFixed(2)} km`;

function describeRoute(label: string, route: PreflightRouteSummary): string {
  if (!route.available) return `  ${label}: no route (${route.reason})`;
  return (
    `  ${label}: ${formatKm(route.totalDistanceM)} across ${route.roadCount} roads / ` +
    `${route.intersectionCount} intersections (frontier ${route.frontierRoads}, submerged ${route.submergedRoads})`
  );
}

function describeFact(fact: PreflightImpactFact): string {
  const rank = fact.rank === null ? "  -" : `#${String(fact.rank).padStart(2)}`;
  const where = fact.lat === null || fact.lon === null ? "coordinates unavailable" : `(${fact.lat.toFixed(5)}, ${fact.lon.toFixed(5)})`;
  const route =
    fact.label === "unavailable"
      ? "route-aware status unavailable"
      : fact.replacementDistanceM === null || fact.currentDistanceM === null
        ? "no replacement route"
        : `${formatKm(fact.replacementDistanceM)} replacement` +
          (fact.distanceDeltaM === null ? "" : ` (${formatDeltaKm(fact.distanceDeltaM)})`);
  return (
    `  ${rank} node ${fact.intersectionId} ${where} [${fact.label}] ` +
    `detaches ${fact.detachedCount} (${fact.detachedPercentage.toFixed(2)}%); ${route}`
  );
}

function formatReport(d: PreflightDiagnostic): string[] {
  const lines: string[] = [];
  const r = d.request;
  lines.push(`FloodLine preflight: ${d.status}`);
  lines.push(
    `Request: preset ${r.presetId}${r.severity === null ? "" : ` (severity ${r.severity})`}; ` +
      `scenario revision ${r.scenarioRevision}; stress revision ${r.stressRevision} ` +
      `(${r.disabledIntersectionCount} disabled); origin ${r.originId ?? "none"} -> destination ${r.destinationId ?? "none"}; ` +
      `request token ${r.requestToken}; executor ${r.executor}`,
  );
  lines.push(
    `Graph: ${d.graph.intersections} intersections, ${d.graph.roads} directed roads, ${d.graph.gauges} gauges, ` +
      `${d.graph.floods} flood links, ${d.graph.sourceComponentCount} audited source components`,
  );
  lines.push(
    `Map omissions (invalid coordinates): ${d.mapOmissions.intersections} intersections, ` +
      `${d.mapOmissions.roads} roads, ${d.mapOmissions.gauges} gauges (total ${d.mapOmissions.total})`,
  );
  if (d.scenario !== null) {
    lines.push(
      `Scenario: ${d.scenario.floodedIntersections} flooded intersections, ` +
        `${d.scenario.frontierRoads} frontier roads, ${d.scenario.submergedRoads} submerged roads`,
    );
  }
  if (d.activeNetwork !== null) {
    const n = d.activeNetwork;
    lines.push(
      `Active network: ${n.activeIntersections} active intersections in ${n.componentCount} weak components; ` +
        `LCC ${n.lccId === null ? "none" : `${n.lccId} with ${n.lccSize} intersections`}; ` +
        `fragmentation ${n.fragmentationIndex.toFixed(4)}`,
    );
  }
  if (d.routes !== null) {
    lines.push(`Default route (${r.originId ?? "none"} -> ${r.destinationId ?? "none"}):`);
    lines.push(describeRoute("Baseline  ", d.routes.baseline));
    lines.push(describeRoute("Flood-safe", d.routes.floodSafe));
  }

  if (d.candidateCount !== null) {
    lines.push("");
    lines.push(
      `Candidates: ${d.candidateCount} articulation candidates in the LCC; showing first ${d.candidates.length} ` +
        `(limit ${PREFLIGHT_FACT_LIMIT}), omitted ${d.omittedCandidateCount}`,
    );
    for (const fact of d.candidates) lines.push(describeFact(fact));

    lines.push("");
    lines.push(
      `Route-impacting closures (hard_cut or detour, any rank): ${d.routeImpactCount}; ` +
        `showing ${d.routeImpacts.length}, omitted ${d.omittedRouteImpactCount}`,
    );
    for (const fact of d.routeImpacts) lines.push(describeFact(fact));

    const c = d.labelCounts;
    lines.push(
      `Label counts: hard_cut ${c.hard_cut}, detour ${c.detour}, network_bridge ${c.network_bridge}, ` +
        `no-significant-route-impact ${c["no-significant-route-impact"]}, unavailable ${c.unavailable}; ` +
        `route-aware complete: ${d.routeAwareComplete ? "yes" : "no"}`,
    );
  }

  if (d.failure !== null) {
    lines.push("");
    lines.push(
      `Failure: phase ${d.failure.phase}` +
        `${d.failure.candidateId === null ? "" : `, candidate ${d.failure.candidateId}`}: ${d.failure.message}`,
    );
    lines.push("Candidate count: unknown (no result was produced)");
  }

  if (d.timings !== null) {
    const t = d.timings;
    lines.push("");
    lines.push("--- phase timings in ms (NON-DETERMINISTIC; varies per run) ---");
    lines.push(
      `components ${t.componentsMs.toFixed(1)}, discovery ${t.discoveryMs.toFixed(1)}, ` +
        `base routing ${t.baseRoutingMs.toFixed(1)}, union ${t.unionConstructionMs.toFixed(1)}, ` +
        `probes ${t.probesMs.toFixed(1)}, analysis total ${t.totalAnalysisMs.toFixed(1)}, ` +
        `executor ${t.executorMs.toFixed(1)}, preflight wall ${t.preflightMs.toFixed(1)}`,
    );
  }
  return lines;
}

/** Why a non-ok status fails the check, for the stderr block. */
const FAILURE_EXPLANATION: Readonly<Record<PreflightDiagnostic["status"], string>> = {
  ok: "",
  "no-active-lcc": "no active largest connected component exists at this scenario and stress state",
  "no-current-route": "no current flood-safe route exists between the endpoints; route-aware labels are unavailable",
  "no-articulation-candidates": "the LCC has no articulation candidates",
  "probe-failure": "a route-aware impact probe failed; no label was guessed",
  "analysis-failure": "the analysis did not produce a usable result",
};

async function main(): Promise<void> {
  const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");
  const records = readRecords(path.join(publicDir, "graph-compact.records.json"));
  const manifest = readManifest(path.join(publicDir, "graph-compact.manifest.json"));
  const built = buildGraphSnapshot(records, manifest);
  if (!built.ok) {
    console.error(`Graph snapshot validation failed with ${built.report.totalIssueCount} issue(s).`);
    for (const issue of built.report.issues) console.error(`- ${issue.message}`);
    process.exitCode = 1;
    return;
  }

  const snapshot = built.snapshot;
  const indexes = buildGraphIndexes(snapshot);
  const diagnostic = await runPreflightAnalysis({
    session: { snapshot, indexes },
    presetId: PRESET_ID,
    originId: ORIGIN_ID,
    destinationId: DEST_ID,
  });

  for (const line of formatReport(diagnostic)) console.log(line);
  if (!diagnostic.ok) {
    console.error(
      `PREFLIGHT FAILED (${diagnostic.status}): ${FAILURE_EXPLANATION[diagnostic.status]}. ` +
        `Command: npm exec -- tsx scripts/preflightChokepoints.ts; ` +
        `scenario revision ${diagnostic.request.scenarioRevision}, stress revision ${diagnostic.request.stressRevision}, ` +
        `request token ${diagnostic.request.requestToken}, ` +
        `candidate count ${diagnostic.candidateCount === null ? "unknown" : diagnostic.candidateCount}.`,
    );
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
