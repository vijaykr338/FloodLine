/**
 * What the map shows for the most recent command or LLM answer.
 *
 * `token` changes on every new command, so the map re-runs its one-shot motion (fly to the
 * junctions, fit the route) even when the kind repeats. Pure: the mapping from intent to highlight
 * is a function of the typed intent only; the visible numbers come from the live model.
 */
import type { FloodLineIntent } from "./intentParser";

export type CommandHighlight =
  | { readonly kind: "none"; readonly token: number }
  /** Top critical junctions: fly to them and show numbered beacons. */
  | { readonly kind: "critical"; readonly token: number }
  /** A closure: hazard marker, severed roads in violet, and the severed-count callout. */
  | { readonly kind: "hazard"; readonly token: number; readonly intersectionId: number }
  /** Route status: fit the flood-safe route and show its distance and delta. */
  | { readonly kind: "route"; readonly token: number };

export const NO_HIGHLIGHT: CommandHighlight = Object.freeze({ kind: "none", token: 0 });

/**
 * The highlight a finished command produces. Read-only intents that do not change the map keep the
 * previous highlight (`null`); stage and reset intents clear it.
 */
export function highlightForIntent(intent: FloodLineIntent, token: number): CommandHighlight | null {
  switch (intent.kind) {
    case "chokepoints":
      return { kind: "critical", token };
    case "select-stage":
      return intent.stage === "discover" || intent.stage === "decide" ? { kind: "critical", token } : { kind: "none", token };
    case "disable-intersection":
      return { kind: "hazard", token, intersectionId: intent.intersectionId };
    case "route":
      return { kind: "route", token };
    case "restore-all":
    case "reset-demo":
    case "restore-intersection":
      return { kind: "none", token };
    case "status":
      return null;
  }
}
