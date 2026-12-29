import type { User } from "@shared/schema";

/**
 * Reading ONE ticket's Continuity Ledger (Agent Continuity Ledger, Idea 6), for the MCP tool, the
 * REST endpoint and the ticket-page "Case file" card.
 *
 * ACCESS FIRST: the ticket is read through `getTicket` (the same rule as get_ticket: NOT_FOUND /
 * FORBIDDEN) BEFORE the sidecar is called, so a ticket the caller cannot see never reaches the
 * ledger. Then the sidecar is asked as that one user inside one staff run (the same bridge shape as
 * assistant/postmortem.ts). Read-only.
 *
 * HONESTY: no ledger yet, the feature off, the sidecar down or an unexpected answer are all
 * `{ available: false, unavailable: "no ledger" }` — never an empty "all clear" ledger.
 */
export type TicketLedgerResult =
  | { available: true; ledger: unknown }
  | { available: false; unavailable: string };

export interface LedgerReadDeps {
  runs: () => Promise<{
    start: (userId: string, agentId: "ticket-assistant") => { runId: string; agentToken: string; mcpToken: string };
    end: (runId: string) => void;
  }>;
  agentUrl: string;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Resolves the ticket under the caller's own access rule; default getTicket (lazy import). */
  loadTicket?: (user: User, id: number) => Promise<{ ticketNumber: string }>;
}

const NO_LEDGER = "no ledger";

export async function getTicketLedger(
  deps: LedgerReadDeps,
  user: User,
  ticketId: number,
): Promise<TicketLedgerResult> {
  const env = deps.env ?? process.env;
  if (env.ASSISTANT_ENABLED !== "true" || env.ASSISTANT_LEDGER_ENABLED !== "true") {
    return { available: false, unavailable: NO_LEDGER };
  }

  // Access first, through the caller's own rule: NOT_FOUND / FORBIDDEN is thrown before any call.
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
    // Bare path: custom Mastra apiRoutes mount without the /api prefix (see postmortem.ts).
    const res = await (deps.fetch ?? fetch)(new URL(`/ledger?ticketId=${ticketId}`, deps.agentUrl), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${run.agentToken}`,
        "X-TicketFlow-MCP-Session": run.mcpToken,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { available: false, unavailable: NO_LEDGER };
    }
    const body = (await res.json()) as { available?: unknown; ledger?: unknown; unavailable?: unknown };
    if (body?.available !== true || body.ledger === undefined || body.ledger === null) {
      return { available: false, unavailable: typeof body?.unavailable === "string" ? body.unavailable : NO_LEDGER };
    }
    return { available: true, ledger: body.ledger };
  } catch {
    return { available: false, unavailable: NO_LEDGER };
  } finally {
    runs.end(run.runId);
  }
}
