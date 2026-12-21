import { useEffect, useState, useSyncExternalStore } from "react";
import { Check, ChevronRight, Loader2, Route } from "lucide-react";
import { baseToolName, labelForTool, traceSummary } from "./liveTrace";
import { traceChannel, type TurnTrace } from "./traceStream";

/**
 * What the agent is doing, live — one line per step, as the reply is being written.
 *
 *   Thinking                                    3 steps · 1.4s
 *   ✓ Reading the ticket…                         get_ticket
 *   ✓ Searched proven solutions…   search_proven_solutions
 *   ● Checking for duplicates…               check_duplicate   ← in flight
 *
 * Once the reply is ready the pane collapses into a compact "How this was found · 3 steps · 1.4s"
 * summary that can be clicked to expand again.
 *
 * WHERE THE EVENT COMES FROM. The chat's own streamed run response (AG-UI SSE over `/api/copilotkit`)
 * is watched by `traceStream.ts` — the one place the run's events certainly pass through — and the
 * trace lives in the page's `traceChannel`. This file only draws it. Nothing here changes how the
 * chat runs, and a listener error can never break the chat.
 */

export type { TurnTrace } from "./traceStream";

/** The presentational pane: one of these is live while the reply streams, the same one then shows the summary. */
export function LiveThinkingPane({ live, steps, open, startedAt, elapsedMs, onToggle }: TurnTrace & { onToggle?: () => void }) {
  const [tick, setTick] = useState(0);
  // While the agent works, tick so the elapsed timer moves.
  useEffect(() => {
    if (!live || !startedAt) return;
    const timer = window.setInterval(() => setTick((n) => n + 1), 250);
    return () => window.clearInterval(timer);
  }, [live, startedAt]);
  if (steps.length === 0 && !live) return null;
  const elapsed = live ? Math.max(Date.now() - startedAt, tick * 250) : elapsedMs;
  const status = live ? `Working · ${traceSummary(steps.length, elapsed)}` : traceSummary(steps.length, elapsed);
  const expandable = steps.length > 0 && typeof onToggle === "function";
  return (
    <div
      className={`my-2 overflow-hidden rounded-lg border border-border bg-muted/40 text-xs ${live ? "border-blue-200 dark:border-blue-900" : ""}`}
      data-testid="assistant-thinking-pane"
      data-pane-state={live ? "live" : "done"}
    >
      <button
        type="button"
        className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left font-medium text-muted-foreground ${expandable ? "hover:text-foreground" : "cursor-default"}`}
        onClick={expandable ? onToggle : undefined}
        aria-expanded={expandable ? open : undefined}
        aria-label={live ? "Thinking — agent steps" : "How this was found — agent steps"}
      >
        <span className="flex items-center gap-1.5">
          {live ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin text-blue-600" /> : <Route aria-hidden="true" className="h-3.5 w-3.5" />}
          {live ? "Thinking" : "How this was found"}
          {expandable && <ChevronRight aria-hidden="true" className={`h-3.5 w-3.5 transition-transform ${open ? "rotate-90" : ""}`} />}
        </span>
        <span className="tabular-nums">{status}</span>
      </button>
      {open && steps.length > 0 && (
        <ul className="space-y-1 border-t border-border/60 px-3 py-2" aria-label="Agent steps">
          {steps.map((step) => (
            <li key={step.id} className="flex items-center justify-between gap-2" data-testid="assistant-thinking-step" data-step-status={step.status}>
              <span className="flex items-center gap-1.5 text-foreground">
                {step.status === "done" ? (
                  <Check aria-hidden="true" className="h-3.5 w-3.5 text-green-600" />
                ) : (
                  <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin text-blue-600" />
                )}
                {labelForTool(step.name || "a tool", step.status === "done")}
              </span>
              <code className="rounded bg-background/70 px-1 py-0.5 font-mono text-[10px] text-muted-foreground">{baseToolName(step.name || "") || "tool"}</code>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Reads the page's trace channel (renders only when a trace is live or has steps). */
export function useThinkingTrace(): TurnTrace {
  return useSyncExternalStore(traceChannel.subscribe, traceChannel.get, () => traceChannel.get());
}

/**
 * The live pane as mounted by the popup, right under the chat: starts the fetch watcher on mount
 * and draws the channel's trace. It renders nothing until a run starts — a chat with a good
 * history and no new run shows only the conversation.
 */
export function LiveThinkingPaneMount() {
  const trace = useThinkingTrace();
  // The watcher is one per page: starting it is idempotent, closing the popup leaves it running
  // (the stream still belongs to the page). It detaches when this component unmounts.
  useEffect(() => traceChannel.startWatcher(), []);
  if (!trace.live && trace.steps.length === 0) return null;
  return <LiveThinkingPane live={trace.live} steps={trace.steps} open={trace.open} startedAt={trace.startedAt} elapsedMs={trace.elapsedMs} onToggle={() => traceChannel.toggle()} />;
}
