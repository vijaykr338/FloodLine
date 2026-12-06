/**
 * Notice and error presentation (Requirements 2.3, 10.2, 10.5).
 *
 * `Notice` is a banner with an icon glyph, a text tone label, a title, a body, optional
 * collapsible technical details, and optional action buttons. It carries no live-region
 * role on purpose: announcements go through `StatusRegion`, so the same text is not
 * spoken twice.
 *
 * Props API (stable):
 * - `Notice`      `{ tone?: "info" | "warning" | "error", title, children?, details?,
 *                  detailsLabel?, actions?, onDismiss?, dismissLabel?, id?, className? }`
 * - `ErrorBanner` `{ title, message, recovery?, details?, onRetry?, retryLabel?,
 *                  onDismiss?, id?, className? }`: an error-tone `Notice` with a
 *                  user-readable message, a recovery instruction, diagnostic lines in a
 *                  `<details>`, and an optional retry button.
 *
 * Pure presentational module: no app imports.
 */
import { useId } from "react";
import type { ReactNode } from "react";

export type NoticeTone = "info" | "warning" | "error";

const TONE_META: Readonly<Record<NoticeTone, { readonly icon: string; readonly label: string }>> = {
  info: { icon: "\u2139", label: "Notice" },
  warning: { icon: "\u26A0", label: "Warning" },
  error: { icon: "\u2715", label: "Error" },
};

export interface NoticeProps {
  readonly tone?: NoticeTone;
  readonly title: ReactNode;
  readonly children?: ReactNode;
  /** Technical diagnostic lines, shown inside a collapsed `<details>`. */
  readonly details?: readonly string[];
  readonly detailsLabel?: string;
  /** Buttons or links rendered under the body. */
  readonly actions?: ReactNode;
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
  readonly id?: string;
  readonly className?: string;
}

export function Notice({
  tone = "info",
  title,
  children,
  details,
  detailsLabel = "Technical details",
  actions,
  onDismiss,
  dismissLabel = "Dismiss",
  id,
  className,
}: NoticeProps) {
  const generatedId = useId();
  const baseId = id ?? `notice-${generatedId}`;
  const titleId = `${baseId}-title`;
  const meta = TONE_META[tone];
  const toneClass = tone === "info" ? null : `banner--${tone}`;
  const classes = ["banner", "notice", `notice--${tone}`, toneClass, className].filter(Boolean).join(" ");
  const hasDetails = details !== undefined && details.length > 0;

  return (
    <div className={classes} id={baseId} role="group" aria-labelledby={titleId} data-tone={tone}>
      <div className="notice__header">
        <p className="notice__title" id={titleId}>
          <span className="notice__icon" aria-hidden="true">
            {meta.icon}
          </span>{" "}
          <span className="notice__tone">{meta.label}:</span> {title}
        </p>
        {onDismiss !== undefined ? (
          <button type="button" className="notice__dismiss" onClick={onDismiss}>
            {dismissLabel}
          </button>
        ) : null}
      </div>
      {children !== undefined && children !== null ? <div className="notice__body stack">{children}</div> : null}
      {hasDetails ? (
        <details className="notice__details">
          <summary>{detailsLabel}</summary>
          <ul className="notice__details-list">
            {details.map((line, index) => (
              <li key={`${index}:${line}`}>
                <code>{line}</code>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {actions !== undefined && actions !== null ? <div className="notice__actions cluster">{actions}</div> : null}
    </div>
  );
}

export interface ErrorBannerProps {
  readonly title: ReactNode;
  /** User-readable explanation. */
  readonly message: string;
  /** Plain-language recovery step. */
  readonly recovery?: string;
  /** Diagnostic lines preserved for output. */
  readonly details?: readonly string[];
  readonly onRetry?: () => void;
  readonly retryLabel?: string;
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
  readonly id?: string;
  readonly className?: string;
}

export function ErrorBanner({
  title,
  message,
  recovery,
  details,
  onRetry,
  retryLabel = "Retry",
  onDismiss,
  dismissLabel,
  id,
  className,
}: ErrorBannerProps) {
  const noticeProps = {
    tone: "error" as const,
    title,
    ...(details !== undefined ? { details } : {}),
    ...(onDismiss !== undefined ? { onDismiss } : {}),
    ...(dismissLabel !== undefined ? { dismissLabel } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(className !== undefined ? { className } : {}),
    ...(onRetry !== undefined
      ? {
          actions: (
            <button type="button" onClick={onRetry}>
              {retryLabel}
            </button>
          ),
        }
      : {}),
  };
  return (
    <Notice {...noticeProps}>
      <p>{message}</p>
      {recovery !== undefined && recovery.length > 0 ? <p className="notice__recovery">{recovery}</p> : null}
    </Notice>
  );
}
