/**
 * The two side panes of the Command Center.
 *
 * - `FloodLineEssentials` (left, 280px): three compact KPI cards, the top three critical junctions,
 *   and the last live RelateDB query with its measured time. Nothing scrolls in normal use.
 * - `FloodLineChat` (right, 340px): the AI Command and Triage chat. Its transcript is UI state held
 *   by the app; the reducer keeps only the latest command and response pair.
 *
 * Presentational: every value comes from props built by selectors. Buttons call the same callbacks as
 * the command bar, so a chip, a quick prompt, and a typed command take the same reducer path.
 */
import { useEffect, useRef } from "react";
import type { FormEvent } from "react";
import type { CriticalJunction } from "./chokepoints";
import type { EssentialsView } from "./commandCenterModel";
import { formatCypherParams, formatCypherRows, type LiveCypherState } from "./liveCypher";
import "../../styles/commandCenter.css";

// ---------------------------------------------------------------------------
// Left: essentials
// ---------------------------------------------------------------------------

export interface FloodLineEssentialsProps {
  readonly essentials: EssentialsView;
  readonly cypher: LiveCypherState;
  readonly selectedJunctionId: number | null;
  readonly onSelectJunction: (intersectionId: number) => void;
}

const LABEL_TEXT: Record<CriticalJunction["label"], string> = {
  hard_cut: "Hard cut",
  detour: "Detour",
  network_bridge: "Bridge",
};

function junctionDetail(junction: CriticalJunction): string {
  if (junction.label === "detour") {
    const km = junction.detourDeltaM === null ? "unknown" : `+${(junction.detourDeltaM / 1000).toFixed(2)} km`;
    return `Detour ${km}`;
  }
  if (junction.label === "hard_cut") return `Severs ${junction.severedNodes} intersections, no detour`;
  return `Severs ${junction.severedNodes} intersections`;
}

const CYPHER_STATUS_TEXT: Record<LiveCypherState["status"], string> = {
  idle: "Waiting",
  running: "Running",
  done: "Success",
  error: "Error",
};

function cypherTime(cypher: LiveCypherState): string {
  if (cypher.status === "running") return "running\u2026";
  return cypher.ms === null ? "--" : `${cypher.ms.toFixed(1)} ms`;
}

function cypherResultText(cypher: LiveCypherState): string {
  if (cypher.status === "running") return "Waiting for RelateDB\u2026";
  if (cypher.status === "error") return `Error: ${cypher.error ?? "The query failed."}`;
  if (cypher.rows === null) return "Runs when the closures change.";
  return formatCypherRows(cypher.rows);
}

/**
 * The live query box. The top half is what RelateDB (WASM) was sent and returned; the bottom half is
 * the app's own TypeScript analysis of the loaded graph. They are separate sections on purpose.
 */
function LiveCypherPanel({ cypher, essentials }: { readonly cypher: LiveCypherState; readonly essentials: EssentialsView }) {
  const fmt = (value: number | null): string => (value === null ? "--" : value.toLocaleString("en-US"));
  return (
    <section className={`cc-cypher cc-cypher--${cypher.status}`} aria-labelledby="cc-cypher-title" data-testid="live-cypher-panel">
      <h2 className="cc-cypher__title" id="cc-cypher-title">
        <span>Live RelateDB Cypher</span>
        <span className={`cc-status cc-status--${cypher.status}`} role="status" data-testid="live-cypher-status" data-status={cypher.status}>
          <span className="cc-status__dot" aria-hidden="true" />
          {CYPHER_STATUS_TEXT[cypher.status]}
        </span>
      </h2>

      <div className="cc-source cc-source--db">
        <span className="cc-source__tag">RelateDB</span>
        <span className="cc-source__note">Cypher run in the browser (WASM)</span>
      </div>
      <p className="cc-code-meta" data-testid="live-cypher-run">
        Run {cypher.runs} · {cypher.trigger} · <span data-testid="live-cypher-time">{cypherTime(cypher)}</span>
      </p>
      <p className="cc-cypher__label">Query</p>
      <pre className="cc-code cc-code--query" data-testid="live-cypher">{cypher.query}</pre>
      <p className="cc-cypher__label">Parameters</p>
      <pre className="cc-code cc-code--params" data-testid="live-cypher-params">{formatCypherParams(cypher.params)}</pre>
      <p className="cc-cypher__label">Result returned by RelateDB</p>
      <pre
        className={`cc-code cc-code--result${cypher.status === "error" ? " cc-code--error" : ""}`}
        data-testid="live-cypher-result"
      >
        {cypherResultText(cypher)}
      </pre>

      <div className="cc-source cc-source--ts">
        <span className="cc-source__tag">TypeScript</span>
        <span className="cc-source__note">App analysis of the loaded graph, not a database query</span>
      </div>
      <dl className="cc-analysis" data-testid="live-cypher-analysis">
        <div><dt>Closed intersections</dt><dd>{essentials.disabledCount.toLocaleString("en-US")}</dd></div>
        <div><dt>Stranded roads</dt><dd>{fmt(essentials.strandedRoadCount)}</dd></div>
        <div><dt>Disconnected islands</dt><dd>{fmt(essentials.islandCount)}</dd></div>
        <div><dt>Safe route</dt><dd>{essentials.safeRouteLabel}</dd></div>
      </dl>
    </section>
  );
}

export function FloodLineEssentials({ essentials, cypher, selectedJunctionId, onSelectJunction }: FloodLineEssentialsProps) {
  return (
    <div className="cc-essentials" data-testid="floodline-essentials">
      <div className="cc-kpis" role="list" aria-label="Network summary">
        <div className={`cc-kpi${essentials.safeRouteIsolated ? " cc-kpi--alert" : ""}`} role="listitem" data-testid="kpi-safe-route">
          <span className="cc-kpi__label">Safe route</span>
          <span className="cc-kpi__value">{essentials.safeRouteLabel}</span>
        </div>
        <div className="cc-kpi" role="listitem" data-testid="kpi-islands">
          <span className="cc-kpi__label">Disconnected islands</span>
          <span className="cc-kpi__value">{essentials.islandCount === null ? "--" : essentials.islandCount.toLocaleString("en-US")}</span>
        </div>
        <div className="cc-kpi" role="listitem" data-testid="kpi-stranded">
          <span className="cc-kpi__label">Stranded roads</span>
          <span className="cc-kpi__value">{essentials.strandedRoadCount === null ? "--" : essentials.strandedRoadCount.toLocaleString("en-US")}</span>
        </div>
      </div>
      <p className="cc-caption" data-testid="safe-route-detail">{essentials.safeRouteDetail}</p>

      <LiveCypherPanel cypher={cypher} essentials={essentials} />

      <section className="cc-block" aria-labelledby="cc-junctions-title">
        <h2 className="cc-block__title" id="cc-junctions-title">Top 3 critical junctions</h2>
        {essentials.junctions.length === 0 ? (
          <p className="cc-caption">No critical junction on the current corridor.</p>
        ) : (
          <ol className="cc-junctions">
            {essentials.junctions.map((junction) => (
              <li key={junction.intersectionId}>
                <button
                  type="button"
                  className={`cc-junction cc-junction--${junction.label}${selectedJunctionId === junction.intersectionId ? " cc-junction--selected" : ""}`}
                  aria-pressed={selectedJunctionId === junction.intersectionId}
                  data-intersection-id={junction.intersectionId}
                  onClick={() => onSelectJunction(junction.intersectionId)}
                >
                  <span className="cc-junction__rank" aria-hidden="true">#{junction.rank}</span>
                  <span className="cc-junction__body">
                    <span className="cc-junction__name">{junction.name}</span>
                    <span className="cc-junction__meta">
                      <span className="cc-badge">{LABEL_TEXT[junction.label]}</span>
                      <span>{junctionDetail(junction)}</span>
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ol>
        )}
      </section>

      <p className="cc-caption cc-caption--muted" hidden={selectedJunctionId === null}>
        Selected junction #{selectedJunctionId}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Right: AI command and triage chat
// ---------------------------------------------------------------------------

export interface ChatTurn {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
}

export interface QuickPrompt {
  readonly label: string;
  /** The command text sent through the same path as the command bar. */
  readonly command: string;
}

export const QUICK_PROMPTS: readonly QuickPrompt[] = Object.freeze([
  { label: "1. Critical Junctions", command: "chokepoints" },
  { label: "2. Mudslide: Tunnel Rd & Haw Creek", command: "what happens if Tunnel Rd & Haw Creek fails" },
  { label: "3. Collapse: Swannanoa Feeder", command: "what happens if the Swannanoa feeder fails" },
]);

export interface FloodLineChatProps {
  readonly transcript: readonly ChatTurn[];
  readonly intentText: string;
  readonly pending: boolean;
  readonly onChangeIntentText: (text: string) => void;
  readonly onSubmit: () => void;
  readonly onQuickPrompt: (command: string) => void;
  readonly quickPrompts?: readonly QuickPrompt[];
}

export function FloodLineChat({
  transcript,
  intentText,
  pending,
  onChangeIntentText,
  onSubmit,
  onQuickPrompt,
  quickPrompts = QUICK_PROMPTS,
}: FloodLineChatProps) {
  const logRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const log = logRef.current;
    if (log !== null) log.scrollTop = log.scrollHeight;
  }, [transcript.length, pending]);

  return (
    <div className="cc-chat" data-testid="floodline-chat">
      <header className="cc-chat__header">
        <h2 className="cc-chat__title">AI Command &amp; Triage</h2>
        <span className="cc-chat__hint">Exact commands run locally. Other sentences use Nemotron.</span>
      </header>
      <div className="cc-chat__log" role="log" aria-live="polite" aria-label="Conversation" ref={logRef} data-testid="chat-log">
        {transcript.length === 0 ? (
          <p className="cc-caption">Ask about the network, or pick a quick prompt below.</p>
        ) : (
          transcript.map((turn) => (
            <div key={turn.id} className={`cc-bubble cc-bubble--${turn.role}`} data-role={turn.role}>
              <span className="cc-bubble__who">{turn.role === "user" ? "You" : turn.role === "assistant" ? "FloodLine" : "System"}</span>
              <p className="cc-bubble__text">{turn.text}</p>
            </div>
          ))
        )}
        {pending ? (
          <div className="cc-bubble cc-bubble--assistant cc-bubble--pending" role="status" data-testid="command-pending">
            <span className="cc-bubble__who">FloodLine</span>
            <p className="cc-bubble__text">Interpreting request&hellip;</p>
          </div>
        ) : null}
      </div>
      <div className="cc-quick" role="group" aria-label="Quick prompts">
        {quickPrompts.map((prompt) => (
          <button key={prompt.label} type="button" className="cc-quick__button" onClick={() => onQuickPrompt(prompt.command)} disabled={pending}>
            {prompt.label}
          </button>
        ))}
      </div>
      <form
        className="cc-chat__form"
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          if (!pending) onSubmit();
        }}
      >
        <label className="sr-only" htmlFor="cc-command-input">Command or question</label>
        <input
          id="cc-command-input"
          type="text"
          className="cc-chat__input"
          autoComplete="off"
          spellCheck={false}
          placeholder={"Ask or command: chokepoints, close Haw Creek, restore all\u2026"}
          value={intentText}
          onChange={(event) => onChangeIntentText(event.target.value)}
        />
        <button type="submit" className="cc-chat__send" disabled={pending || intentText.trim() === ""}>
          Send
        </button>
      </form>
    </div>
  );
}
