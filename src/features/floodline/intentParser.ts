/**
 * Finite FloodLine intent grammar (design, "Finite intent boundary"; Requirement 12).
 *
 * Pure and deterministic: no dispatch, graph access, Cypher, `eval`, DOM, fetch, model, or API-key
 * dependency. It only turns operator text (or an already-parsed object from the optional NVIDIA
 * adapter) into a typed `FloodLineIntent`, or into an `unsupported` result with a bounded message.
 * Nothing here ever throws on any input.
 *
 * The same typed schema (`parseFloodLineIntentObject`) validates adapter output, and
 * `floodLineIntentMutation` / `floodLineIntentAction` map an intent to exactly the reducer
 * transition the equivalent visible control uses, so a command and its button cannot diverge.
 *
 * Only type imports from the application state are used, so this module has no runtime dependency
 * on the reducer, the graph session, or RelateDB.
 */
import { resolveLandmarkNameToId } from "../../data/ashevilleLandmarks";
import type { AppAction, FloodLineIntentKind, FloodLineIntentMutation, GuidedStage } from "../../app/appState";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The guided stages a command may name, in presentation order. */
export const FLOODLINE_STAGES: readonly GuidedStage[] = Object.freeze(["baseline", "stress", "discover", "decide"]);

/** The typed finite command vocabulary. `intersectionId` is always a safe integer. */
export type FloodLineIntent =
  | { readonly kind: "select-stage"; readonly stage: GuidedStage }
  | { readonly kind: "status" }
  | { readonly kind: "route" }
  | { readonly kind: "chokepoints" }
  | { readonly kind: "disable-intersection"; readonly intersectionId: number }
  | { readonly kind: "restore-intersection"; readonly intersectionId: number }
  | { readonly kind: "restore-all" }
  | { readonly kind: "reset-demo" };

/** Every supported intent kind (identical to the reducer's `FloodLineIntentKind`). */
export const FLOODLINE_INTENT_KINDS: readonly FloodLineIntentKind[] = Object.freeze([
  "select-stage",
  "status",
  "route",
  "chokepoints",
  "disable-intersection",
  "restore-intersection",
  "restore-all",
  "reset-demo",
]);

/**
 * Why text was not turned into an intent:
 * - `empty`: no text after trimming.
 * - `unknown-command`: free-form text outside the grammar. The only reason that may be offered to
 *   the optional NVIDIA adapter (Requirement 19.6).
 * - `malformed-intersection-id`: `disable|restore intersection` with a missing or non-integer ID.
 * - `unsafe-intersection-id`: an integer outside the JavaScript safe-integer range.
 */
export type UnsupportedReason = "empty" | "unknown-command" | "malformed-intersection-id" | "unsafe-intersection-id";

export interface UnsupportedCommand {
  readonly kind: "unsupported";
  readonly reason: UnsupportedReason;
  /** Short, bounded, deterministic explanation. Never echoes the input. */
  readonly message: string;
  readonly examples: readonly string[];
  /** The normalized (trimmed, lower-cased, whitespace-collapsed) text; `""` for non-string input. */
  readonly normalized: string;
}

export interface ParsedCommand {
  readonly kind: "intent";
  readonly intent: FloodLineIntent;
  readonly normalized: string;
}

export type FloodLineCommandResult = ParsedCommand | UnsupportedCommand;

/** Supported examples named by every fallback response. */
export const FLOODLINE_COMMAND_EXAMPLES: readonly string[] = Object.freeze([
  "status",
  "route",
  "chokepoints",
  "discover",
  "go to decide",
  "disable intersection 12",
  "restore intersection 12",
  "close Tunnel Rd & Haw Creek",
  "block the Swannanoa feeder",
  "what happens if Haw Creek fails",
  "restore Haw Creek",
  "restore all",
  "reset demo",
]);

/** Inputs longer than this (after normalization) are outside the grammar without being scanned. */
const MAX_COMMAND_LENGTH = 256;

// ---------------------------------------------------------------------------
// Normalization and parsing
// ---------------------------------------------------------------------------

/** Trims, lower-cases, and collapses whitespace runs; the only transformation applied before matching. */
export function normalizeFloodLineCommand(input: unknown): string {
  if (typeof input !== "string") return "";
  return input.trim().toLowerCase().replace(/\s+/g, " ");
}

const SIMPLE_COMMANDS: ReadonlyMap<string, FloodLineIntent> = new Map<string, FloodLineIntent>([
  ["baseline", { kind: "select-stage", stage: "baseline" }],
  ["stress", { kind: "select-stage", stage: "stress" }],
  ["discover", { kind: "select-stage", stage: "discover" }],
  ["decide", { kind: "select-stage", stage: "decide" }],
  ["go to baseline", { kind: "select-stage", stage: "baseline" }],
  ["go to stress", { kind: "select-stage", stage: "stress" }],
  ["go to discover", { kind: "select-stage", stage: "discover" }],
  ["go to decide", { kind: "select-stage", stage: "decide" }],
  ["status", { kind: "status" }],
  ["show status", { kind: "status" }],
  ["route", { kind: "route" }],
  ["route status", { kind: "route" }],
  ["show route", { kind: "route" }],
  ["chokepoints", { kind: "chokepoints" }],
  ["list chokepoints", { kind: "chokepoints" }],
  ["show chokepoints", { kind: "chokepoints" }],
  ["restore all", { kind: "restore-all" }],
  ["reset demo", { kind: "reset-demo" }],
]);

const INTERSECTION_COMMAND = /^(disable|restore) intersection(?: (.*))?$/;
const DECIMAL_INTEGER = /^-?\d+$/;

function unsupported(reason: UnsupportedReason, normalized: string, message: string): UnsupportedCommand {
  return { kind: "unsupported", reason, message, examples: FLOODLINE_COMMAND_EXAMPLES, normalized };
}

/**
 * Parses operator text against the finite grammar. Never throws; equal input gives an equal result.
 * Non-string input is `empty`. IDs are not checked against the graph here: unknown IDs are rejected
 * by the response generator (no mutation is dispatched) and by the reducer's typed validation.
 */
export function parseFloodLineCommand(input: unknown): FloodLineCommandResult {
  const normalized = normalizeFloodLineCommand(input);
  if (normalized === "") {
    return unsupported("empty", normalized, "Enter a command.");
  }
  if (normalized.length > MAX_COMMAND_LENGTH) {
    return unsupported("unknown-command", normalized.slice(0, MAX_COMMAND_LENGTH), "That command is too long to understand.");
  }
  const simple = SIMPLE_COMMANDS.get(normalized);
  if (simple !== undefined) return { kind: "intent", intent: simple, normalized };

  const match = INTERSECTION_COMMAND.exec(normalized);
  if (match !== null) {
    const verb = match[1] as "disable" | "restore";
    const argument = match[2];
    if (argument === undefined || !DECIMAL_INTEGER.test(argument)) {
      return unsupported(
        "malformed-intersection-id",
        normalized,
        `${verb === "disable" ? "Disable" : "Restore"} needs a whole-number intersection ID.`,
      );
    }
    const value = Number(argument);
    if (!Number.isSafeInteger(value)) {
      return unsupported("unsafe-intersection-id", normalized, "That intersection ID is too large to be valid.");
    }
    const intersectionId = value === 0 ? 0 : value; // folds -0
    return {
      kind: "intent",
      intent: { kind: verb === "disable" ? "disable-intersection" : "restore-intersection", intersectionId },
      normalized,
    };
  }
  const place = parsePlaceNameCommand(normalized);
  if (place !== null) return { kind: "intent", intent: place, normalized };
  return unsupported("unknown-command", normalized, "That command is not supported.");
}

/** Words that mean "take this place out of service" or "bring it back". */
const CLOSE_WORDS = /\b(close|closed|closes|closing|block|blocked|blocks|disable|disabled|shut|cut|fail|fails|failed|failure|out|offline)\b/;
const RESTORE_WORDS = /\b(restore|restored|reopen|reopens|open|unblock|unblocks|enable|reinstate)\b/;

/**
 * Offline place-name commands: a verb plus a landmark name, such as "close Tunnel Rd & Haw Creek",
 * "block the swannanoa feeder", or "what happens if haw creek fails". Returns `null` when the text
 * names no single landmark or has no recognisable verb, so it can still go to the free-form resolver.
 */
function parsePlaceNameCommand(normalized: string): FloodLineIntent | null {
  const intersectionId = resolveLandmarkNameToId(normalized);
  if (intersectionId === null) return null;
  // "restore" wins over a close word so "reopen the feeder after the failure" restores.
  if (RESTORE_WORDS.test(normalized)) return { kind: "restore-intersection", intersectionId };
  if (CLOSE_WORDS.test(normalized)) return { kind: "disable-intersection", intersectionId };
  return null;
}

/** True when text may be offered to the optional free-form resolver (Requirement 19.6). */
export function isFreeFormCandidate(result: FloodLineCommandResult): boolean {
  return result.kind === "unsupported" && result.reason === "unknown-command";
}

// ---------------------------------------------------------------------------
// Shared typed schema (also used by the NVIDIA adapter)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStage(value: unknown): value is GuidedStage {
  return typeof value === "string" && (FLOODLINE_STAGES as readonly string[]).includes(value);
}

function isIntentKind(value: unknown): value is FloodLineIntentKind {
  return typeof value === "string" && (FLOODLINE_INTENT_KINDS as readonly string[]).includes(value);
}

/** Runtime guard for an already-typed intent: exact shape, known kind, safe-integer ID, known stage. */
export function isFloodLineIntent(value: unknown): value is FloodLineIntent {
  if (!isRecord(value) || !isIntentKind(value["kind"])) return false;
  switch (value["kind"]) {
    case "select-stage":
      return isStage(value["stage"]);
    case "disable-intersection":
    case "restore-intersection":
      return typeof value["intersectionId"] === "number" && Number.isSafeInteger(value["intersectionId"]);
    default:
      return true;
  }
}

/**
 * Validates an untrusted object (for example parsed model JSON) against the intent schema; returns
 * a clean `FloodLineIntent` or `null`. Accepted shapes:
 * - wrapper `{ intent, intersectionId?, stage? }` where `intent` is a kind string, a stage name
 *   (`"discover"`), or an intent object;
 * - a bare intent object `{ kind, stage? | intersectionId? }`.
 * `intersectionId` must be a safe integer for disable/restore and `null` or absent otherwise.
 * Unknown kinds, wrong types, and extra IDs on non-ID intents yield `null`. Never throws.
 */
export function parseFloodLineIntentObject(value: unknown): FloodLineIntent | null {
  if (!isRecord(value)) return null;
  if ("intent" in value) return fromWrapper(value);
  return fromIntentObject(value, undefined);
}

function fromWrapper(wrapper: Record<string, unknown>): FloodLineIntent | null {
  const intersectionId = wrapper["intersectionId"];
  if (intersectionId !== undefined && intersectionId !== null && typeof intersectionId !== "number") return null;
  const raw = wrapper["intent"];
  if (typeof raw === "string") {
    const name = raw.trim().toLowerCase();
    if (isStage(name)) {
      return intersectionId === undefined || intersectionId === null ? { kind: "select-stage", stage: name } : null;
    }
    return fromIntentObject({ kind: name, stage: wrapper["stage"] }, intersectionId);
  }
  if (isRecord(raw)) return fromIntentObject(raw, intersectionId);
  return null;
}

function fromIntentObject(source: Record<string, unknown>, outerId: number | null | undefined): FloodLineIntent | null {
  const kind = source["kind"];
  if (!isIntentKind(kind)) return null;
  const innerId = source["intersectionId"];
  if (innerId !== undefined && innerId !== null && typeof innerId !== "number") return null;
  if (outerId !== undefined && outerId !== null && innerId !== undefined && innerId !== null && outerId !== innerId) return null;
  const id = innerId ?? outerId ?? null;

  switch (kind) {
    case "select-stage": {
      const stage = source["stage"];
      return id === null && isStage(stage) ? { kind, stage } : null;
    }
    case "disable-intersection":
    case "restore-intersection":
      return id !== null && Number.isSafeInteger(id) ? { kind, intersectionId: id === 0 ? 0 : id } : null;
    default:
      return id === null ? ({ kind } as FloodLineIntent) : null;
  }
}

// ---------------------------------------------------------------------------
// Mapping to the reducer
// ---------------------------------------------------------------------------

/** The reducer's `intentKind` tag for an intent. */
export function floodLineIntentKind(intent: FloodLineIntent): FloodLineIntentKind {
  return intent.kind;
}

/**
 * The `FLOODLINE_APPLY_INTENT` mutation for an intent, or `undefined` for read-only intents
 * (`status`, `route`, `chokepoints`). The reducer runs it through the visible control's transition.
 */
export function floodLineIntentMutation(intent: FloodLineIntent): FloodLineIntentMutation | undefined {
  switch (intent.kind) {
    case "select-stage":
      return { kind: "select-stage", stage: intent.stage };
    case "disable-intersection":
      return { kind: "disable-intersection", intersectionId: intent.intersectionId };
    case "restore-intersection":
      return { kind: "restore-intersection", intersectionId: intent.intersectionId };
    case "restore-all":
      return { kind: "restore-all" };
    case "reset-demo":
      return { kind: "reset-demo" };
    case "status":
    case "route":
    case "chokepoints":
      return undefined;
  }
}

/** The reducer action the equivalent visible control dispatches, or `null` for read-only intents. */
export function floodLineIntentAction(intent: FloodLineIntent): AppAction | null {
  switch (intent.kind) {
    case "select-stage":
      return { type: "FLOODLINE_SELECT_STAGE", stage: intent.stage };
    case "disable-intersection":
      return { type: "FLOODLINE_DISABLE_INTERSECTION", intersectionId: intent.intersectionId };
    case "restore-intersection":
      return { type: "FLOODLINE_RESTORE_INTERSECTION", intersectionId: intent.intersectionId };
    case "restore-all":
      return { type: "FLOODLINE_RESTORE_ALL" };
    case "reset-demo":
      return { type: "FLOODLINE_RESET_DEMO" };
    case "status":
    case "route":
    case "chokepoints":
      return null;
  }
}
