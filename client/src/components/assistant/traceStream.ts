import { nextStep, type TraceStep } from "./traceReducer";

/**
 * The live trace's event source: the AG-UI SSE stream of the chat's own run.
 *
 * WHY NOT `agent.subscribe`: the popup's chat is CopilotKit's own client, and the run's events are
 * consumed inside it — a second subscriber on the agent instance the app can reach is not the
 * instance the chat runs (observed on the live app: the pane never rendered though the answer
 * streamed). The one thing that is certainly on the wire is the run's HTTP response itself: the
 * browser's `fetch` receives `text/event-stream` with AG-UI events (`data: {"type":
 * "TOOL_CALL_START", ...}`), the same events the chat draws.
 *
 * So this module watches `fetch` for a run response — a streamed response to a `/run` request —
 * and turns its events into TraceSteps. It is a pure observer: it never changes a request or a
 * response, and every listener error is swallowed so a broken pane can never break the chat.
 *
 * `TraceChannel` is the small shared state: ONE channel per page (module singleton), the pane
 * subscribes to its changes (`subscribe`), and `finishStream` folds the finished trace into the
 * last turn once the stream ends.
 */

export interface TurnTrace {
  /** True while the agent is working; false once the reply's run has finished (the compact summary). */
  live: boolean;
  steps: TraceStep[];
  /** Whether the steps are expanded; open while live and collapsed for a finished reply. */
  open: boolean;
  /** Epoch ms the run started, for the "1.4s" summary. */
  startedAt: number;
  /** Elapsed ms once the run ended; 0 while live. */
  elapsedMs: number;
}

export const IDLE_TRACE: TurnTrace = { live: false, steps: [], open: false, startedAt: 0, elapsedMs: 0 };

/** One parsed AG-UI event's effect on the trace (the reducer the pane's state runs on). */
export function applyEvent(trace: TurnTrace, event: Record<string, unknown>, now = Date.now()): TurnTrace {
  const type = String(event.type ?? "");
  switch (type) {
    case "RUN_STARTED": {
      // A fresh run always starts a fresh trace (a retried turn, a second message).
      if (trace.live) return trace;
      return { live: true, steps: [], open: true, startedAt: now, elapsedMs: 0 };
    }
    case "TOOL_CALL_START": {
      const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
      if (!id) return trace;
      const name = typeof event.toolCallName === "string" ? event.toolCallName : "";
      return { ...trace, live: true, steps: nextStep(trace.steps, { id, name, status: "running" }) };
    }
    case "TOOL_CALL_ARGS": {
      const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
      if (!id) return trace;
      const name = typeof event.toolCallName === "string" ? event.toolCallName : "";
      if (trace.steps.some((s) => s.id === id)) {
        return { ...trace, steps: trace.steps.map((s) => (s.id === id && !s.name ? { ...s, name } : s)) };
      }
      return { ...trace, live: true, steps: nextStep(trace.steps, { id, name, status: "running" }) };
    }
    case "TOOL_CALL_END":
    case "TOOL_CALL_RESULT": {
      const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
      if (!id) return trace;
      return { ...trace, steps: nextStep(trace.steps, { id, status: "done" }) };
    }
    case "RUN_FINISHED":
    case "RUN_ERROR": {
      return finishTrace(trace, now);
    }
    default:
      return trace;
  }
}

/** Ends a live trace: elapsed measured, unfinished steps marked done (the run is over). */
export function finishTrace(trace: TurnTrace, now = Date.now()): TurnTrace {
  if (!trace.live) return trace;
  return {
    ...trace,
    live: false,
    open: false,
    elapsedMs: Math.max(now - trace.startedAt, 0),
    steps: trace.steps.map((s) => (s.status === "running" ? { ...s, status: "done" } : s)),
  };
}

/** State holder with subscribers: the panel (written by the fetch observer) and the pane (reads it). */
export class TraceChannel {
  private trace: TurnTrace = IDLE_TRACE;
  private listeners = new Set<() => void>();
  private started = false;
  private currentStream: { stop: () => void } | null = null;

  /** Bound on purpose: passed straight to useSyncExternalStore, which calls it without a receiver. */
  get = (): TurnTrace => this.trace;

  /** The snapshot the pane re-renders on (stable object identity between changes). */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(next: TurnTrace): void {
    if (next === this.trace) return;
    this.trace = next;
    this.listeners.forEach((listener) => {
      try {
        listener();
      } catch {
        // A listener error must never break the stream observation.
      }
    });
  }

  /** Toggles the finished trace's expansion; a live trace stays open. */
  toggle(): void {
    if (this.trace.live) return;
    this.set({ ...this.trace, open: !this.trace.open });
  }

  /** Hands a stream to the channel: reads its SSE lines and folds the events into the trace. */
  observeStream(stream: TraceStream, now = Date.now()): () => void {
    // One live run at a time: a newer stream replaces the previous one.
    this.currentStream?.stop();
    this.set({ live: true, steps: [], open: true, startedAt: now, elapsedMs: 0 });
    const onLine = (line: string) => {
      const event = parseSseLine(line);
      if (!event) return;
      this.set(applyEvent(this.trace, event, Date.now()));
    };
    const stop = () => {
      if (this.currentStream?.stop !== stop) return;
      this.currentStream = null;
      // The stream ending without a RUN_FINISHED event (aborted, network cut) still ends the turn.
      this.set(finishTrace(this.trace, Date.now()));
    };
    this.currentStream = { stop };
    stream.read(onLine, stop);
    return stop;
  }

  /** Starts watching `fetch` once (idempotent); returns a `stop` that detaches. */
  startWatcher(): () => void {
    if (typeof window === "undefined" || typeof window.fetch !== "function") return () => undefined;
    if (this.started) return () => undefined;
    this.started = true;
    const original = window.fetch;
    window.fetch = async function patchedFetch(input: RequestInfo | URL, init?: RequestInit) {
      const response = await original(input, init);
      try {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        // The chat's run request: POST .../copilotkit/.../run (or any streamed run response).
        const isRun = /\/run(\?|$)/.test(url) || /\/copilotkit/.test(url);
        if (isRun && response.ok && response.body && /text\/event-stream/.test(response.headers.get("content-type") ?? "")) {
          // Read a CLONE: the chat must still be able to read the original body, and a body can
          // only be read once (getReader on a locked stream throws).
          traceChannel.observeStream(TraceStream.fromResponse(response.clone()));
        }
      } catch {
        // Never break fetch: observation is best-effort.
      }
      return response;
    } as typeof window.fetch;
    return () => {
      window.fetch = original;
      this.started = false;
    };
  }
}

/** Parses one SSE `data: {...}` line into an AG-UI event object; null for anything else. */
export function parseSseLine(line: string): Record<string, unknown> | null {
  const t = line.trim();
  if (!t.startsWith("data:")) return null;
  const json = t.slice(5).trim();
  if (!json || json === "[DONE]") return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A readable SSE stream: hands line-by-line events to `read`, and calls `end` when it ends. */
export interface TraceStream {
  read(onLine: (line: string) => void, onEnd: () => void): void;
  stop(): void;
}

/** Wraps a streamed fetch Response's body as a TraceStream. */
export const TraceStream = {
  fromResponse(response: Response): TraceStream {
    let stopped = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    return {
      read(onLine, onEnd) {
        if (!response.body) {
          onEnd();
          return;
        }
        reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        const pump = (): void => {
          if (stopped || !reader) return;
          void reader
            .read()
            .then(({ value, done }) => {
              if (stopped) return;
              if (value) {
                pending += decoder.decode(value, { stream: true });
                let idx = pending.indexOf("\n");
                while (idx >= 0) {
                  onLine(pending.slice(0, idx));
                  pending = pending.slice(idx + 1);
                  idx = pending.indexOf("\n");
                }
              }
              if (done) {
                if (pending) onLine(pending);
                onEnd();
              } else {
                pump();
              }
            })
            .catch(() => {
              if (!stopped) onEnd();
            });
        };
        pump();
      },
      stop() {
        stopped = true;
        void reader?.cancel().catch(() => undefined);
      },
    };
  },
};

/** The page's one channel (module singleton): the watcher writes, the pane reads. */
export const traceChannel = new TraceChannel();
