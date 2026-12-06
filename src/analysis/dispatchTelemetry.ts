/**
 * Dispatch telemetry for a route pair: distances, detour penalty, and estimated drive time.
 *
 * Distances are the audited `ROAD.length_m` sums already computed by the routing engine. Drive time
 * is derived from distance at a fixed urban emergency speed; the graph has no travel times, so it is
 * an estimate and is labeled as one wherever it is shown.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { RouteResult } from "./analysisTypes";

/** Urban emergency-response speed used for every drive-time estimate. */
export const EMERGENCY_SPEED_KMH = 40;

const METERS_PER_SECOND = (EMERGENCY_SPEED_KMH * 1000) / 3600;

export interface DispatchTelemetry {
  readonly baselineDistanceM: number;
  readonly floodSafeDistanceM: number;
  /** Flood-safe minus baseline, in meters. Positive when the flood-safe route is longer. */
  readonly detourPenaltyM: number;
  /** Penalty as a percentage of the baseline distance; null when the baseline distance is 0. */
  readonly detourPenaltyPercent: number | null;
  readonly baselineDriveTimeS: number;
  readonly floodSafeDriveTimeS: number;
}

/** Estimated drive time in seconds for `distanceM` meters at the emergency speed. */
export function driveTimeSeconds(distanceM: number): number {
  return distanceM / METERS_PER_SECOND;
}

export function computeDispatchTelemetry(baseline: RouteResult, floodSafe: RouteResult): DispatchTelemetry {
  const detourPenaltyM = floodSafe.totalDistanceM - baseline.totalDistanceM;
  return Object.freeze({
    baselineDistanceM: baseline.totalDistanceM,
    floodSafeDistanceM: floodSafe.totalDistanceM,
    detourPenaltyM,
    detourPenaltyPercent: baseline.totalDistanceM > 0 ? (detourPenaltyM / baseline.totalDistanceM) * 100 : null,
    baselineDriveTimeS: driveTimeSeconds(baseline.totalDistanceM),
    floodSafeDriveTimeS: driveTimeSeconds(floodSafe.totalDistanceM),
  });
}

const KM_FORMAT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const METERS_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const PERCENT_FORMAT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 1 });

/** `8.44 km` from 1,000 m up, `850 m` below. Non-finite or negative input gives `Unavailable`. */
export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return "Unavailable";
  const rounded = Math.round(meters);
  return rounded >= 1000 ? `${KM_FORMAT.format(meters / 1000)} km` : `${METERS_FORMAT.format(rounded)} m`;
}

/** Signed distance, `+3.38 km`, `+850 m`, or `0 m`. */
export function formatSignedDistance(meters: number): string {
  if (!Number.isFinite(meters)) return "Unavailable";
  const rounded = Math.round(Math.abs(meters));
  if (rounded === 0) return "0 m";
  return `${meters > 0 ? "+" : "\u2212"}${formatDistance(Math.abs(meters))}`;
}

/** Signed percentage with one decimal at most, `+40%`, `+7.5%`; `n/a` for a missing value. */
export function formatSignedPercent(percent: number | null): string {
  if (percent === null || !Number.isFinite(percent)) return "n/a";
  const rounded = Math.round(Math.abs(percent) * 10) / 10;
  if (rounded === 0) return "0%";
  return `${percent > 0 ? "+" : "\u2212"}${PERCENT_FORMAT.format(rounded)}%`;
}

/** `+3.38 km (+40%)`. */
export function formatDetourPenalty(telemetry: Pick<DispatchTelemetry, "detourPenaltyM" | "detourPenaltyPercent">): string {
  return `${formatSignedDistance(telemetry.detourPenaltyM)} (${formatSignedPercent(telemetry.detourPenaltyPercent)})`;
}

/** `<1 min`, `18 min`, or `1 h 05 min`. */
export function formatDriveTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "Unavailable";
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return seconds === 0 ? "0 min" : "<1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${String(minutes % 60).padStart(2, "0")} min`;
}
