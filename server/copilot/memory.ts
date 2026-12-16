import { randomUUID } from "node:crypto";
import type { User } from "@shared/schema";
import type { AssistantRuns } from "../assistant/runAuth";
import { STAFF_AGENT, mastraThreadId } from "../assistant/history";

/**
 * Saves one Ask AI turn into the sidecar's Mastra memory.
 *
 * WHY THIS FILE EXISTS. Ask AI (the popup: `agent="default"`, server/copilot/runtime.ts) runs its
 * agent IN THE APP PROCESS, and that agent has no Mastra memory: its turns were never persisted.
 * The sidecar (agents/) owns the `mastra` schema, the staff memory, the History page and the
 * reopen postmortem - all of which read threads keyed `resource = user:<id>`, `thread =
 * u:<user>:<thread>` (history.ts). So after the popup finishes a turn, the app copies that turn
 * into the sidecar's memory through the SAME run-token / agentId route the History page uses.
 *
 * Thread first: Mastra's save-messages writes messages into whatever threadId they name but does
 * NOT create the thread row, and the reopen postmortem reads the thread (and its resourceId). So
 * the turn creates the thread (POST /memory/threads, idempotent on re-send - an existing row is
 * returned, not duplicated) before its messages are saved.
 *
 * Never throws and never blocks the answer: saving history is bookkeeping, and a failure must not
 * make the chat fail. A 404 or an unreachable sidecar is logged by type only.
 *
 * WHO. The authenticated user of this request: one run opened as them (so the sidecar's auth
 * scopes the write to their resource), matching exactly how server/assistant/history.ts reads the
 * same store.
 *
 * WHY HTTP, NOT A MEMORY IMPORT. The Mastra store lives in the sidecar's process (staff memory,
 * `mastra` schema, its own DB role). The app only reaches it over the sidecar's memory routes with
 * the run's agent token - the same way history.ts reads it. Sidecar API is the contract.
 *
 * THE THREAD BODY NAMES `threadId`, NOT `id`. Mastra's POST /memory/threads schema is
 * `{ resourceId, title?, metadata?, threadId? }`; an `id` field is stripped, and the sidecar then
 * minted a random thread id, so the saved messages had no thread to belong to and the postmortem
 * found nothing. `threadId` makes the create address the same u:<user>:<thread> the messages use.
 *
 * IDEMPOTENT. A re-sent turn (a page reload, a retry) finds the thread already there: the create
 * call answers 400/409 for an existing id, which is success for us, and the message save proceeds.
 */
export interface TurnMessage {
  role: "user" | "assistant";
  text: string;
}

export interface CopilotMemoryDeps {
  runs: () => Promise<AssistantRuns<User>>;
  agentUrl: string;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

function sidecarUrl(env: NodeJS.ProcessEnv): string {
  return env.ASSISTANT_AGENT_URL?.trim() || "http://127.0.0.1:4111";
}

/**
 * The sidecar's coordinates, or null when history cannot be written: the assistant is off, or
 * staff history is off (the sidecar has no memory then, and the route would 400/404 anyway).
 */
export function copilotMemoryDeps(env: NodeJS.ProcessEnv = process.env): CopilotMemoryDeps | null {
  if (env.ASSISTANT_ENABLED !== "true" || env.ASSISTANT_STAFF_HISTORY !== "true") return null;
  return {
    runs: async () => (await import("../assistant/runs")).assistantRuns(),
    agentUrl: sidecarUrl(env),
    env,
  };
}

function sidecarHeaders(token: string, mcpToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "X-TicketFlow-MCP-Session": mcpToken,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

/**
 * Writes the turn (its newest user message + the assistant's reply) to the user's own thread in
 * the sidecar memory. `threadId` is the browser's CopilotKit thread id; the sidecar sees the
 * user-prefixed one, exactly as the History page and the postmortem lookup expect.
 */
export async function saveCopilotTurn(
  deps: CopilotMemoryDeps | null,
  user: User,
  threadId: string,
  turn: TurnMessage[],
): Promise<boolean> {
  if (!deps) return false;
  const messages = turn.filter((m) => m.text.trim().length > 0);
  if (messages.length === 0) return false;
  const stableThreadId = mastraThreadId(user.id, threadId);
  const resourceId = `user:${user.id}`;
  const doFetch = deps.fetch ?? fetch;
  let run: { runId: string; agentToken: string; mcpToken: string } | undefined;
  try {
    const runs = await deps.runs();
    run = runs.start(user.id, STAFF_AGENT);
    // 1. Make sure the thread row exists (Mastra save-messages does not create it). The route's
    //    body field is `threadId` (see the header). An existing row is not an error: the create
    //    answers 400/409 and the save below still runs on that row. Any other refusal is logged and
    //    the save is still attempted - the sidecar is the authority on what it will accept.
    try {
      const threadUrl = new URL("/api/memory/threads", deps.agentUrl);
      threadUrl.searchParams.set("agentId", STAFF_AGENT);
      const threadRes = await doFetch(threadUrl, {
        method: "POST",
        headers: sidecarHeaders(run.agentToken, run.mcpToken),
        body: JSON.stringify({ threadId: stableThreadId, resourceId }),
        signal: AbortSignal.timeout(5000),
      });
      if (!threadRes.ok) {
        await threadRes.body?.cancel();
        console.warn(`Ask AI memory thread refused [${threadRes.status}]`);
      } else {
        await threadRes.json().catch(() => undefined);
      }
    } catch (error) {
      console.warn(`Ask AI memory thread failed [${error instanceof Error ? error.name : "error"}]`);
    }
    // 2. Save the turn's messages on that thread.
    const url = new URL("/api/memory/save-messages", deps.agentUrl);
    url.searchParams.set("agentId", STAFF_AGENT);
    // The shape Mastra itself stores (mastra_messages.content): format 2 with text parts. The
    // postmortem reads the saved answer with readAnswerText, which understands this shape (and a
    // plain string too), but writing what Mastra writes keeps History and the readers uniform.
    const body = {
      messages: messages.map((m) => ({
        threadId: stableThreadId,
        resourceId,
        id: randomUUID(),
        role: m.role,
        createdAt: new Date(),
        content: { format: 2, parts: [{ type: "text", text: m.text }] },
      })),
    };
    const res = await doFetch(url, {
      method: "POST",
      headers: sidecarHeaders(run.agentToken, run.mcpToken),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      // A refused save is not a chat failure: note the status only (never the content).
      await res.body?.cancel();
      console.warn(`Ask AI memory save refused [${res.status}]`);
      return false;
    }
    await res.json().catch(() => undefined);
    return true;
  } catch (error) {
    // Only the error's type: a message could carry ticket text.
    console.warn(`Ask AI memory save failed [${error instanceof Error ? error.name : "error"}]`);
    return false;
  } finally {
    if (run) {
      try {
        (await deps.runs()).end(run.runId);
      } catch {
        /* an ended run is a best-effort cleanup */
      }
    }
  }
}
