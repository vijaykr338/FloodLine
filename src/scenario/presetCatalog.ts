/**
 * Disaster preset catalog (Requirement 5; design.md preset table).
 *
 * The values are versioned application policy, not graph properties. Every
 * parameter shown here (severity, node intensity, road intensity) changes
 * flood classification. Clear Conditions always uses severity 0.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */
import type { PresetDefinition, PresetId, PresetParameters, ScenarioInput } from "./scenarioTypes";

export const PRESET_DEFINITIONS: readonly PresetDefinition[] = Object.freeze([
  Object.freeze<PresetDefinition>({
    id: "clear-conditions",
    name: "Clear Conditions",
    shortName: "Clear",
    severity: 0,
    nodeIntensity: 1.0,
    roadIntensity: 1.0,
  }),
  // At severity 1 through 49 the audited flooded intersections flood and roads at the flood edge
  // become `frontier`. From 50 the audited roads with a flooded endpoint are `submerged`, and from
  // 75 the audited frontier roads follow. Severity 75 and 100 therefore classify the same
  // audited network; both are kept because they are the named scenarios responders use.
  Object.freeze<PresetDefinition>({
    id: "moderate-surge",
    name: "Moderate Surge",
    shortName: "Moderate Surge",
    severity: 40,
    nodeIntensity: 1.0,
    roadIntensity: 1.0,
  }),
  Object.freeze<PresetDefinition>({
    id: "helene-peak",
    name: "Helene Historic Peak",
    shortName: "Helene Historic Peak",
    severity: 75,
    nodeIntensity: 1.0,
    roadIntensity: 1.0,
  }),
  Object.freeze<PresetDefinition>({
    id: "extreme-surge",
    name: "Extreme Surge",
    shortName: "Extreme Surge",
    severity: 100,
    nodeIntensity: 1.0,
    roadIntensity: 1.0,
  }),
]);

/** Pill and selector label, for example `Helene Historic Peak (75)`. */
export function presetLabel(preset: Pick<PresetDefinition, "shortName" | "severity">): string {
  return `${preset.shortName} (${preset.severity})`;
}

/** Preset ids in catalog (display) order. */
export const PRESET_IDS: readonly PresetId[] = Object.freeze(PRESET_DEFINITIONS.map((preset) => preset.id));

/** Id of the zero-severity reset preset. */
export const CLEAR_CONDITIONS_PRESET_ID: PresetId = "clear-conditions";

const PRESET_BY_ID: ReadonlyMap<PresetId, PresetDefinition> = new Map(
  PRESET_DEFINITIONS.map((preset) => [preset.id, preset] as const),
);

/** Severity and intensities per preset id, derived from the catalog. */
export const PRESET_PARAMETERS: Readonly<Record<PresetId, PresetParameters>> = Object.freeze(
  Object.fromEntries(
    PRESET_DEFINITIONS.map((preset) => [
      preset.id,
      Object.freeze({
        severity: preset.severity,
        nodeIntensity: preset.nodeIntensity,
        roadIntensity: preset.roadIntensity,
      }),
    ]),
  ) as Record<PresetId, PresetParameters>,
);

/** The preset definition for `id`; throws for an id outside the catalog. */
export function getPreset(id: PresetId): PresetDefinition {
  const preset = PRESET_BY_ID.get(id);
  if (preset === undefined) {
    throw new RangeError(`Unknown disaster preset id: ${String(id)}`);
  }
  return preset;
}

/** A fresh scenario input exactly as produced by selecting the preset. */
export function scenarioInputForPreset(id: PresetId): ScenarioInput {
  const { severity, nodeIntensity, roadIntensity } = getPreset(id);
  return { severity, presetId: id, nodeIntensity, roadIntensity };
}
