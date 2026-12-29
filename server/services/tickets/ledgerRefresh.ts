import type { User } from "@shared/schema";

/**
 * Manual "Refresh case file" for one ticket (Agent Continuity Ledger, Idea 6).
 *
 * Unlike the background scheduler (which runs as the AI system user), a manual refresh is asked
 * for by a signed-in STAFF member on a ticket they can see: the run is opened as THAT user (the
 * same rule as every assistant run), the ticket access is checked FIRST (`getTicket`), and the
 * sidecar runs the `ticket-ledger` workflow synchronously, returning the updated ledger.
 *
 * Never throws into the route for a sidecar failure: `{ available: false, unavailable }`.
 */
export type LedgerRefreshResult =
  | { available: true; changed: boolean; ledger: unknown | null }
  | { available: false; unavailable: string };

export interface LedgerRefreshDeps {
  runs: () => Promise<{
    start: (userId: string, agentId: "ticket-assistant") => { runId: string; agentToken: string; mcpToken: string };
    end: (runId: string) => void;
  }>;
  agentUrl: string;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  loadTicket?: (user: User, id: number) => Promise<{ ticketNumber: string }>;
  timeoutMs?: number;
}

const UNAVAILABLE = "ledger unavailable";

export async function refreshTicketLedger(
  deps: LedgerRefreshDeps,
  user: User,
  ticketId: number,
): Promise<LedgerRefreshResult> {
  const env = deps.env ?? process.env;
  if (env.ASSISTANT_ENABLED !== "true" || env.ASSISTANT_LEDGER_ENABLED !== "true") {
    return { available: false, unavailable: UNAVAILABLE };
  }
  const loadTicket =
    deps.loadTicket ??
    (async (u: User, id: number) => {
      const { getTicket } = await import("./ticketService");
      return getTicket(u, id);
    });
  await loadTicket(user, ticketId);

  const runs = await deps.runs();
  const run = runs.start(user.id, "ticket-assistant");
  try {
    const res = await (deps.fetch ?? fetch)(new URL("/ledger", deps.agentUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${run.agentToken}`,
        "X-TicketFlow-MCP-Session": run.mcpToken,
        "content-type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ ticketId }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 20_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { available: false, unavailable: UNAVAILABLE };
    }
    const body = (await res.json()) as { ok?: unknown; changed?: unknown; ledger?: unknown };
    if (body?.ok !== true) return { available: false, unavailable: UNAVAILABLE };
    return { available: true, changed: body.changed === true, ledger: body.ledger ?? null };
  } catch {
    return { available: false, unavailable: UNAVAILABLE };
  } finally {
    runs.end(run.runId);
  }
}
