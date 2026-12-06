/**
 * Keyboard-operable labeled combobox with a filterable listbox (Requirement 10.3).
 *
 * Follows the WAI-ARIA editable combobox pattern with list autocomplete: a native `<input>`
 * with `role="combobox"`, a `<label>` as its accessible name, `aria-controls` to a
 * `role="listbox"`, and `aria-activedescendant` so DOM focus stays in the input.
 *
 * Props API (stable):
 * - `label`         visible label and accessible name of the combobox (required).
 * - `options`       `{ value: string; label: string; description?: string }[]`. Up to ~20,896
 *                   entries stay responsive: matching is one pass over precomputed lowercase
 *                   strings and at most `maxRendered` (default 50) options are in the DOM.
 * - `value`         selected option value, or `null`.
 * - `onChange`      `(value: string | null) => void`. Called on selection and on clear.
 * - `disabled`      disables the input and clear button.
 * - `id`            DOM id for the input (generated when omitted).
 * - `placeholder`   input placeholder.
 * - `hint`          extra help text, linked with `aria-describedby`.
 * - `maxRendered`   cap on rendered options.
 * - `emptyText`     text of the non-option status element shown when the filter matches nothing.
 *                   No empty `role="listbox"` is rendered in that case, and `aria-controls` is
 *                   omitted while no listbox exists.
 * - `clearLabel`    accessible name of the clear button (default `Clear current selection`).
 *                   It should not contain the combobox label text, so label queries find only
 *                   the input.
 * - `className`.
 *
 * Filtering: case-insensitive; every whitespace-separated token must occur in the option's
 * value, label, or description.
 *
 * Keys: ArrowDown / ArrowUp open the list and move the active option (wrapping).
 * Alt+ArrowDown opens without moving. Home / End jump to the first / last rendered option
 * while the list is open (they move the text cursor when it is closed). PageDown / PageUp move
 * by 10. Enter selects the active option. Escape closes the list and restores the selected
 * label. Tab closes the list. Typing filters and makes the first match active, so
 * type-then-Enter selects the first match. Emptying the text and leaving the field clears the
 * selection.
 *
 * Pure presentational module: no app imports.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent, ReactNode } from "react";

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export interface AccessibleSelectProps {
  readonly label: ReactNode;
  readonly options: readonly SelectOption[];
  readonly value: string | null;
  readonly onChange: (value: string | null) => void;
  readonly disabled?: boolean;
  readonly id?: string;
  readonly placeholder?: string;
  readonly hint?: ReactNode;
  readonly maxRendered?: number;
  readonly emptyText?: string;
  readonly clearLabel?: string;
  readonly className?: string;
}

export const DEFAULT_MAX_RENDERED_OPTIONS = 50;
const PAGE_STEP = 10;
const NUMBER_LOCALE = "en-US";

export interface IndexedOption {
  readonly option: SelectOption;
  /** Lowercased `value label description`, computed once per options array. */
  readonly haystack: string;
}

export interface FilterResult {
  readonly rendered: readonly SelectOption[];
  /** Number of options that match the filter, including those not rendered. */
  readonly total: number;
}

function buildIndex(options: readonly SelectOption[]): readonly IndexedOption[] {
  return options.map((option) => ({
    option,
    haystack: `${option.value} ${option.label} ${option.description ?? ""}`.toLowerCase(),
  }));
}

/** One pass over the index: collects the first `cap` matches and counts all matches. */
export function filterOptions(index: readonly IndexedOption[], query: string, cap: number): FilterResult {
  const tokens = query.toLowerCase().split(/\s+/).filter((token) => token.length > 0);
  const rendered: SelectOption[] = [];
  let total = 0;
  for (const entry of index) {
    let matches = true;
    for (const token of tokens) {
      if (!entry.haystack.includes(token)) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    total += 1;
    if (rendered.length < cap) rendered.push(entry.option);
  }
  return { rendered, total };
}

export function AccessibleSelect({
  label,
  options,
  value,
  onChange,
  disabled = false,
  id,
  placeholder,
  hint,
  maxRendered = DEFAULT_MAX_RENDERED_OPTIONS,
  emptyText = "No matching options",
  clearLabel,
  className,
}: AccessibleSelectProps) {
  const generatedId = useId();
  const inputId = id ?? `select-${generatedId}`;
  const listId = `${inputId}-listbox`;
  const hintId = `${inputId}-hint`;
  const optionId = (index: number): string => `${inputId}-option-${index}`;

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  const [open, setOpen] = useState(false);
  /** Text the user is editing; `null` shows the selected option's label. */
  const [editText, setEditText] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);

  const cap = Math.max(1, Math.floor(maxRendered));
  const index = useMemo(() => buildIndex(options), [options]);
  const byValue = useMemo(() => new Map(options.map((option) => [option.value, option] as const)), [options]);
  const selected = value === null ? undefined : byValue.get(value);

  const query = editText ?? "";
  const { rendered, total } = useMemo(() => filterOptions(index, query, cap), [index, query, cap]);

  const inputText = editText ?? selected?.label ?? "";
  const capped = total > rendered.length;
  /** The listbox exists only while it has options; an empty listbox is invalid ARIA. */
  const listVisible = open && rendered.length > 0;
  const showEmpty = open && total === 0;
  // The empty-state text lives in a visible role="status" element, so the polite live region
  // below announces only non-empty counts.
  const countText = open
    ? total === 0
      ? ""
      : capped
        ? `Showing the first ${rendered.length.toLocaleString(NUMBER_LOCALE)} of ${total.toLocaleString(NUMBER_LOCALE)} matches. Type to filter.`
        : `${total.toLocaleString(NUMBER_LOCALE)} ${total === 1 ? "match" : "matches"}.`
    : "";

  // Keep the active option scrolled into view.
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const element = listRef.current?.children[activeIndex];
    if (element instanceof HTMLElement && typeof element.scrollIntoView === "function") {
      element.scrollIntoView({ block: "nearest" });
    }
  }, [open, activeIndex]);

  const close = (): void => {
    setOpen(false);
    setActiveIndex(-1);
  };

  const openList = (): void => {
    if (open || disabled) return;
    const selectedIndex = selected === undefined ? -1 : rendered.findIndex((option) => option.value === selected.value);
    setActiveIndex(selectedIndex);
    setOpen(true);
  };

  const commit = (option: SelectOption): void => {
    setEditText(null);
    close();
    if (option.value !== value) onChange(option.value);
  };

  const clear = (): void => {
    setEditText(null);
    close();
    if (value !== null) onChange(null);
    inputRef.current?.focus();
  };

  const move = (target: number): void => {
    if (rendered.length === 0) return;
    const last = rendered.length - 1;
    setActiveIndex(Math.min(last, Math.max(0, target)));
  };

  const onInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    setEditText(event.target.value);
    setOpen(true);
    // Filtered results change, so the first match becomes active.
    setActiveIndex(0);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (disabled || event.nativeEvent.isComposing) return;
    const last = rendered.length - 1;
    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        if (!open) {
          openList();
          if (!event.altKey) {
            // First press opens and lands on the selected or first option.
            const selectedIndex =
              selected === undefined ? -1 : rendered.findIndex((option) => option.value === selected.value);
            setActiveIndex(selectedIndex >= 0 ? selectedIndex : rendered.length > 0 ? 0 : -1);
          }
        } else if (rendered.length > 0) {
          setActiveIndex(activeIndex >= last ? 0 : activeIndex + 1);
        }
        break;
      }
      case "ArrowUp": {
        event.preventDefault();
        if (!open) {
          openList();
          setActiveIndex(rendered.length > 0 ? last : -1);
        } else if (rendered.length > 0) {
          setActiveIndex(activeIndex <= 0 ? last : activeIndex - 1);
        }
        break;
      }
      case "Home":
        if (open && rendered.length > 0) {
          event.preventDefault();
          move(0);
        }
        break;
      case "End":
        if (open && rendered.length > 0) {
          event.preventDefault();
          move(last);
        }
        break;
      case "PageDown":
        if (open && rendered.length > 0) {
          event.preventDefault();
          move((activeIndex < 0 ? -1 : activeIndex) + PAGE_STEP);
        }
        break;
      case "PageUp":
        if (open && rendered.length > 0) {
          event.preventDefault();
          move((activeIndex < 0 ? rendered.length : activeIndex) - PAGE_STEP);
        }
        break;
      case "Enter": {
        if (open) {
          event.preventDefault();
          const option = activeIndex >= 0 ? rendered[activeIndex] : undefined;
          if (option !== undefined) commit(option);
        }
        break;
      }
      case "Escape":
        if (open) {
          event.preventDefault();
          event.stopPropagation();
          setEditText(null);
          close();
        }
        break;
      case "Tab":
        close();
        break;
      default:
        break;
    }
  };

  const onBlur = (): void => {
    close();
    if (editText !== null && editText.trim().length === 0 && value !== null) {
      onChange(null);
    }
    setEditText(null);
  };

  const showClear = value !== null || (editText !== null && editText.length > 0);
  const describedBy = hint !== undefined && hint !== null ? hintId : undefined;
  const activeOptionId = listVisible && activeIndex >= 0 && activeIndex < rendered.length ? optionId(activeIndex) : undefined;
  const classes = ["select", disabled ? "select--disabled" : null, className].filter(Boolean).join(" ");

  return (
    <div className={classes}>
      <label className="select__label" htmlFor={inputId}>
        {label}
      </label>
      <div className="select__control">
        <input
          ref={inputRef}
          id={inputId}
          className="select__input"
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={listVisible}
          {...(listVisible ? { "aria-controls": listId } : {})}
          {...(activeOptionId !== undefined ? { "aria-activedescendant": activeOptionId } : {})}
          {...(describedBy !== undefined ? { "aria-describedby": describedBy } : {})}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          disabled={disabled}
          placeholder={placeholder ?? "Type to filter"}
          value={inputText}
          onChange={onInputChange}
          onKeyDown={onKeyDown}
          onClick={openList}
          onBlur={onBlur}
        />
        {showClear ? (
          <button
            type="button"
            className="select__clear"
            disabled={disabled}
            aria-label={clearLabel ?? "Clear current selection"}
            // Keep focus in the input so the blur handler does not run first.
            onMouseDown={(event) => event.preventDefault()}
            onClick={clear}
          >
            <span aria-hidden="true">{"\u2715"}</span>
          </button>
        ) : null}
      </div>
      {hint !== undefined && hint !== null ? (
        <p className="select__hint" id={hintId}>
          {hint}
        </p>
      ) : null}
      <div className="select__popup" hidden={!(listVisible || showEmpty)}>
        {showEmpty ? (
          <p className="select__empty" role="status" data-testid={`${inputId}-empty`}>
            {emptyText}
          </p>
        ) : null}
        {listVisible ? (
          <ul
            ref={listRef}
            id={listId}
            className="select__listbox"
            role="listbox"
            // Named differently from the combobox so label queries match only the input.
            aria-label="Matching options"
            // Prevent the input from losing focus when an option is pressed.
            onMouseDown={(event) => event.preventDefault()}
          >
            {rendered.map((option, position) => {
              const isActive = position === activeIndex;
              const isSelected = option.value === value;
              return (
                <li
                  key={option.value}
                  id={optionId(position)}
                  role="option"
                  aria-selected={isSelected}
                  className={isActive ? "select__option select__option--active" : "select__option"}
                  data-value={option.value}
                  onClick={() => commit(option)}
                  onMouseMove={() => {
                    if (position !== activeIndex) setActiveIndex(position);
                  }}
                >
                  <span className="select__option-check" aria-hidden="true">
                    {isSelected ? "\u2713" : ""}
                  </span>
                  <span className="select__option-text">
                    <span className="select__option-label">{option.label}</span>
                    {option.description !== undefined && option.description.length > 0 ? (
                      <span className="select__option-description">{option.description}</span>
                    ) : null}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : null}
        {/* The sr-only live region below announces the same text. */}
        {listVisible ? (
          <p className="select__count" aria-hidden="true">
            {countText}
          </p>
        ) : null}
      </div>
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {countText}
      </div>
    </div>
  );
}
