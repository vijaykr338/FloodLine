/**
 * Scenario controls: one active-status badge, the preset selector, and the surge severity slider
 * with a typed value field. Intensity parameters and the reset-to-preset action appear only when
 * they apply (Requirements 4.1, 4.2, 4.4, 5.1, 5.2, 5.4, 10.4).
 *
 * The panel states the active scenario once, in the badge. It does not repeat the preset name in a
 * summary card, a parameter list, or a revision line. Severity, node intensity, and road intensity
 * are the parameters that change classification (Requirement 5.2): severity is the slider and
 * field, and the two intensities sit in the collapsed "Intensity parameters" section.
 *
 * The component takes plain props and callbacks; it has no reducer coupling.
 * The parent supplies `summarizeScenario` output, the `controlsEnabled` /
 * `controlsDisabledReason` pair, and the reducer's `scenarioError`.
 *
 * Input rules
 * - The slider is bounded 0..100 and always yields a valid severity, so it
 *   commits on every change.
 * - The numeric field is a text field on purpose: out-of-range and
 *   non-numeric text must reach `onSetSeverity` so the reducer's rejection
 *   path (and its "0 through 100" message) is reachable. The raw parsed value
 *   (`Number(text)`, `NaN` for empty/non-numeric text) is committed on
 *   Enter, on blur, and on ArrowUp/ArrowDown steps. Escape discards the
 *   draft. After a commit the field shows the last valid value again.
 *
 * Announcements: the app-level status region (`statusMessage` selector) is
 * the single live region that announces scenario changes and rejected
 * input. The badge here is deliberately not a live region so the same
 * text is not announced twice; the rejection message is shown with
 * `role="alert"` because it is an error the user must notice at the field.
 */
import { useId, useState } from "react";
import type { CSSProperties, KeyboardEvent, ReactElement } from "react";
import { PRESET_DEFINITIONS, presetLabel } from "../../scenario/presetCatalog";
import type { ScenarioParameterChange, ScenarioSummary } from "../../scenario/scenarioController";
import { SEVERITY_MAX, SEVERITY_MIN } from "../../scenario/scenarioTypes";
import type { PresetId } from "../../scenario/scenarioTypes";

export interface ScenarioControlsProps {
  /** Active scenario summary; null before the graph is ready. */
  readonly summary: ScenarioSummary | null;
  /** `controlsEnabled(state)`. */
  readonly enabled: boolean;
  /** `controlsDisabledReason(state)`; shown while disabled. */
  readonly disabledReason: string | null;
  /** `state.scenarioError`: the last rejected scenario input message, if any. */
  readonly error: string | null;
  readonly onSelectPreset: (presetId: PresetId) => void;
  /** Receives the raw parsed value; may be out of range or NaN. */
  readonly onSetSeverity: (severity: number) => void;
  readonly onSetParameters: (change: ScenarioParameterChange) => void;
  readonly onClearConditions: () => void;
  /** Re-applies the preset offered as the reset option (`summary.resetPreset`). */
  readonly onResetToPreset: () => void;
}

/** Parses field text without clamping; empty or non-numeric text becomes NaN. */
function parseFieldValue(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? Number.NaN : Number(trimmed);
}

function roundStep(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

interface NumberFieldProps {
  readonly id: string;
  readonly testId: string;
  readonly label: string;
  /** Keeps the label for assistive technology but does not show it. */
  readonly hideLabel?: boolean;
  readonly className?: string;
  readonly value: number;
  readonly step: number;
  readonly disabled: boolean;
  readonly invalid: boolean;
  readonly describedBy: string | undefined;
  readonly onCommit: (value: number) => void;
}

/** Text field with a draft: commits the raw parsed value on Enter, blur, or ArrowUp/ArrowDown. */
function NumberField(props: NumberFieldProps): ReactElement {
  const { id, testId, label, hideLabel = false, className, value, step, disabled, invalid, describedBy, onCommit } = props;
  const [draft, setDraft] = useState<string | null>(null);

  function commitDraft(): void {
    if (draft === null) return;
    setDraft(null);
    onCommit(parseFieldValue(draft));
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter") {
      event.preventDefault();
      commitDraft();
    } else if (event.key === "Escape") {
      if (draft !== null) {
        event.preventDefault();
        setDraft(null);
      }
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const current = draft === null ? value : parseFieldValue(draft);
      if (!Number.isFinite(current)) return;
      setDraft(null);
      onCommit(roundStep(current + (event.key === "ArrowUp" ? step : -step)));
    }
  }

  return (
    <div className={className === undefined ? "field" : `field ${className}`}>
      <label htmlFor={id} className={hideLabel ? "sr-only" : undefined}>
        {label}
      </label>
      <input
        id={id}
        data-testid={testId}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        value={draft ?? String(value)}
        disabled={disabled}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commitDraft}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}

export function ScenarioControls(props: ScenarioControlsProps): ReactElement {
  const { summary, enabled, disabledReason, error, onSelectPreset, onSetSeverity, onSetParameters } = props;
  const { onClearConditions, onResetToPreset } = props;
  const uid = useId();
  const ids = {
    preset: `${uid}-preset`,
    range: `${uid}-range`,
    severity: `${uid}-severity`,
    severityHint: `${uid}-severity-hint`,
    error: `${uid}-error`,
    reason: `${uid}-reason`,
    nodeIntensity: `${uid}-node-intensity`,
    roadIntensity: `${uid}-road-intensity`,
  };

  const disabled = !enabled || summary === null;
  const reasonText = disabled ? (disabledReason ?? "Scenario controls are unavailable.") : null;
  const isCustom = summary !== null && summary.activePresetId === "custom";
  const severity = summary === null ? SEVERITY_MIN : summary.severity;

  // The select shows the preset the configuration equals, or the reset preset while Custom.
  const highlightedId: PresetId | null =
    summary === null
      ? null
      : summary.activePresetId !== "custom"
        ? summary.activePresetId
        : (summary.resetPreset?.id ?? null);

  const describedBy = (...extra: (string | null | undefined)[]): string | undefined => {
    const list = [...extra, reasonText !== null ? ids.reason : null].filter((id): id is string => id != null);
    return list.length === 0 ? undefined : list.join(" ");
  };
  const errorId = error !== null ? ids.error : null;

  // `clear` while severity is 0 reads "no flooding"; every other state reads "flooding".
  const badgeLevel = summary === null ? "unavailable" : severity === 0 ? "clear" : "active";

  return (
    <section className="panel scenario-controls" aria-labelledby={`${uid}-title`} data-testid="scenario-controls">
      <h2 id={`${uid}-title`} className="panel__title">
        Flood scenario
      </h2>

      {reasonText !== null && (
        <p id={ids.reason} className="banner banner--warning" data-testid="scenario-disabled-reason">
          {reasonText}
        </p>
      )}

      <div className="stack">
        <p className="scenario-badge" data-testid="active-configuration" data-level={badgeLevel}>
          <span className="scenario-badge__dot" aria-hidden="true" />
          <strong className="scenario-badge__name">{summary === null ? "Unavailable" : summary.activeLabel}</strong>
          {summary !== null && <span className="scenario-badge__severity">Severity {severity}</span>}
        </p>
        {isCustom && summary.resetPreset !== null && (
          <div className="cluster">
            <button type="button" data-testid="reset-to-preset" disabled={disabled} onClick={onResetToPreset}>
              Reset to {summary.resetPreset.name}
            </button>
          </div>
        )}

        <div className="field">
          <label htmlFor={ids.preset}>Preset</label>
          <select
            id={ids.preset}
            data-testid="preset-select"
            value={highlightedId ?? ""}
            disabled={disabled}
            aria-describedby={describedBy()}
            onChange={(event) => onSelectPreset(event.target.value as PresetId)}
          >
            {highlightedId === null && (
              <option value="" disabled>
                Select a preset
              </option>
            )}
            {PRESET_DEFINITIONS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {presetLabel(preset)}
              </option>
            ))}
          </select>
        </div>

        <div className="severity-row">
          <div className="field severity-row__slider">
            <label htmlFor={ids.range}>Surge severity ({SEVERITY_MIN}&ndash;{SEVERITY_MAX})</label>
            <input
              id={ids.range}
              data-testid="severity-range"
              type="range"
              min={SEVERITY_MIN}
              max={SEVERITY_MAX}
              step={1}
              value={severity}
              disabled={disabled}
              aria-describedby={describedBy(ids.severityHint)}
              aria-valuetext={summary === null ? undefined : `${severity} out of ${SEVERITY_MAX}`}
              style={{ "--range-fill": `${((severity - SEVERITY_MIN) / (SEVERITY_MAX - SEVERITY_MIN)) * 100}%` } as CSSProperties}
              onChange={(event) => onSetSeverity(event.target.valueAsNumber)}
            />
          </div>
          <NumberField
            id={ids.severity}
            testId="severity-input"
            label={`Severity value (${SEVERITY_MIN} through ${SEVERITY_MAX})`}
            hideLabel
            className="severity-row__value"
            value={severity}
            step={1}
            disabled={disabled}
            invalid={error !== null}
            describedBy={describedBy(ids.severityHint, errorId)}
            onCommit={onSetSeverity}
          />
        </div>
        <p id={ids.severityHint} className="sr-only">
          Accepted range: {SEVERITY_MIN} through {SEVERITY_MAX}. Press Enter or leave the field to apply a typed value; use the
          arrow keys to step by 1.
        </p>
        {error !== null && (
          <p id={ids.error} role="alert" className="banner banner--error" data-testid="scenario-error">
            {error}
          </p>
        )}

        <details className="scenario-advanced">
          <summary>Intensity parameters</summary>
          <div className="stack">
            <NumberField
              id={ids.nodeIntensity}
              testId="node-intensity-input"
              label="Node intensity (positive number)"
              value={summary === null ? 1 : summary.nodeIntensity}
              step={0.05}
              disabled={disabled}
              invalid={false}
              describedBy={describedBy()}
              onCommit={(value) => onSetParameters({ nodeIntensity: value })}
            />
            <NumberField
              id={ids.roadIntensity}
              testId="road-intensity-input"
              label="Road intensity (positive number)"
              value={summary === null ? 1 : summary.roadIntensity}
              step={0.05}
              disabled={disabled}
              invalid={false}
              describedBy={describedBy()}
              onCommit={(value) => onSetParameters({ roadIntensity: value })}
            />
          </div>
        </details>

        <div className="cluster">
          <button type="button" data-testid="clear-conditions" disabled={disabled} onClick={onClearConditions}>
            Clear conditions
          </button>
        </div>
      </div>
    </section>
  );
}
