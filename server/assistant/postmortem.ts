import type { User } from "@shared/schema";
import { isAssistantEnabled, isStaffHistoryEnabled } from "./config";
import type { AssistantRuns } from "./runAuth";
import { STAFF_AGENT } from "./history";

/**
 * The reopen postmortem, as the staff assistant sees it (tool `reopen_postmortem`).
 *
 * WHY IT LIVES HERE. The analysis is the sidecar's: it owns the saved run (Mastra memory), the
 * judged verdicts and the rule that turns them into one next action (agents/src/mastra/postmortem).
 * The app only has the ticket and the user, so this module is the bridge - it resolves the ticket
 * through the SAME access rule every other read uses (getTicket: NOT_FOUND / FORBIDDEN), then asks
 * the sidecar as that one user, inside ONE run, exactly as the History page does (history.ts).
 *
 * WHY NOT A SECOND READ OF MEMORY HERE. The app can list a thread's messages, but it cannot grade
 * them: the judges and their prompts are the sidecar's, and copying them into the app would be a
 * second implementation of a rule that must never drift. One call, one owner.
 *
 * WHAT IT NEVER DOES. It writes nothing, it needs no API key of its own, and it never guesses: with
 * the assistant off, staff history off, or no saved run, it says so - "no saved run" is an answer a
 * person can act on, and the same discipline as the assistant's "not found for them".
 */

/** What the staff assistant receives. A union, so "unavailable" can never be read as "all clear". */
export type PostmortemResult =
  | {
    available: true;
    ticketNumber: string;
    likelyCause: "fabricated" | "ungrounded" | "wrong-fix" | "incomplete" | "no-answer";
    suggestedNextTool: "search_proven_solutions" | "search_knowledge" | "next_best_action" | "get_ticket";
    headline: string;
    originalAnswerFindings: Array<{ source: string; detail: string }>;
    rulesOnly: boolean;
    note: string;
  }
  | { available: false; unavailable: string };

export interface PostmortemDeps {
  runs: () => Promise<AssistantRuns<User>>;
  agentUrl: string;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Resolves the ticket under the caller's own access rule; the default is getTicket, loaded lazily. */
  loadTicket?: (user: User, id: number) => Promise<{ ticketNumber: string }>;
}

const NO_SAVED_RUN = "no saved run";

/**
 * Ask the sidecar to grade the saved run behind `threadId`, as `user`. Never throws: a postmortem
 * is advice, and advice that cannot be produced must not break the answer that asked for it.
 */
export async function reopenPostmortem(
  deps: PostmortemDeps,
  user: User,
  ticketId: number,
  threadId: string,
  /** The signed-in person who owns the saved conversation, when different from the acting user
   *  (a manager/admin is not act-as-able; their own thread is still theirs). Defaults to `user`. */
  threadOwnerId?: string,
): Promise<PostmortemResult> {
  const env = deps.env ?? process.env;
  // The same two switches the History page uses: without them there is no saved run to read.
  if (!isAssistantEnabled(env) || !isStaffHistoryEnabled(env)) {
    return { available: false, unavailable: NO_SAVED_RUN };
  }

  // Access first, and through the caller's own rule: a ticket this user cannot open is NOT_FOUND /
  // FORBIDDEN (a TicketError), exactly as get_ticket answers it, before any sidecar call is made.
  // Imported lazily: ticketService opens the database module at load time, which listing tools (and
  // this module's own unit test) must not require.
  const loadTicket = deps.loadTicket ?? (async (u, id) => (await import("../services/tickets/ticketService")).getTicket(u, id));
  const ticket = await loadTicket(user, ticketId);

  const runs = await deps.runs();
  // The sidecar scopes memory to the run token's user, so the token must name the thread's OWNER.
  const run = runs.start(threadOwnerId ?? user.id, STAFF_AGENT);
  try {
    // Custom Mastra apiRoutes mount at the bare path (registerCustomApiRoutes: this.app[method](route.path)),
    // NOT under the /api prefix that built-in routes use. POST /api/postmortem is a plain 404.
    const res = await (deps.fetch ?? fetch)(new URL("/postmortem", deps.agentUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${run.agentToken}`,
        "X-TicketFlow-MCP-Session": run.mcpToken,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ threadId }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      // A 404 is the sidecar saying the feature is off; anything else is a fault. Both mean the
      // same thing to the caller, and neither is worth retrying inside one turn.
      await res.body?.cancel();
      return { available: false, unavailable: NO_SAVED_RUN };
    }
    const body = (await res.json()) as Partial<PostmortemResult> & { available?: unknown; unavailable?: unknown };
    if (body?.available !== true || typeof (body as { likelyCause?: unknown }).likelyCause !== "string") {
      return { available: false, unavailable: typeof body?.unavailable === "string" ? body.unavailable : NO_SAVED_RUN };
    }
    return { ...(body as Extract<PostmortemResult, { available: true }>), ticketNumber: ticket.ticketNumber };
  } catch {
    return { available: false, unavailable: NO_SAVED_RUN };
  } finally {
    runs.end(run.runId);
  }
}
