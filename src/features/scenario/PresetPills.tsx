/**
 * One-click scenario preset pills for the header: Clear (0), Moderate Surge (40),
 * Helene Historic Peak (75), and Extreme Surge (100).
 *
 * Each pill is a toggle button (`aria-pressed`) that applies the catalog preset through
 * `onSelectPreset`, the same action as the preset selector. The active pill carries `aria-pressed`
 * and a check mark, so the active scenario is never conveyed by color alone. After a manual change
 * of severity the configuration is Custom, no catalog pill is pressed, and a text chip says so.
 *
 * Presentational and reducer-free.
 */
import { PRESET_DEFINITIONS, presetLabel } from "../../scenario/presetCatalog";
import type { ScenarioSummary } from "../../scenario/scenarioController";
import type { PresetId } from "../../scenario/scenarioTypes";

export interface PresetPillsProps {
  /** Active scenario summary; null before the graph is ready. */
  readonly summary: ScenarioSummary | null;
  /** `controlsEnabled(state)`. */
  readonly enabled: boolean;
  readonly onSelectPreset: (presetId: PresetId) => void;
}

export function PresetPills({ summary, enabled, onSelectPreset }: PresetPillsProps) {
  const disabled = !enabled || summary === null;
  const custom = summary !== null && summary.activePresetId === "custom";
  return (
    <div className="preset-pills" role="group" aria-label="Scenario presets" data-testid="preset-pills">
      {PRESET_DEFINITIONS.map((preset) => {
        const active = summary !== null && summary.activePresetId === preset.id;
        return (
          <button
            key={preset.id}
            type="button"
            className="preset-pill"
            data-testid={`preset-pill-${preset.id}`}
            data-severity={preset.severity}
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onSelectPreset(preset.id)}
          >
            {active ? (
              <span className="preset-pill__check" aria-hidden="true">
                {"\u2713"}
              </span>
            ) : null}
            {presetLabel(preset)}
          </button>
        );
      })}
      {custom && summary !== null ? (
        <span className="preset-pill preset-pill--custom" data-testid="preset-pill-custom">
          Custom ({summary.severity})
        </span>
      ) : null}
    </div>
  );
}
