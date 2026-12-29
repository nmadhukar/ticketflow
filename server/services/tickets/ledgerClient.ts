/**
 * Calls the agents sidecar to update ONE ticket's Continuity Ledger (Agent Continuity Ledger, Idea 6).
 *
 * ACTOR. The ledger is staff-internal, so the run is opened as the AI system user
 * (`ensureAiSystemUser()`, id `ai-assistant`, role `agent`), NEVER as a customer or the person who
 * triggered the event: the ledger is not a customer-facing record. `assistantRuns().startSystem`
 * is the one run path that accepts that system account, and only for the AI system user on the
 * staff agent (server/assistant/runAuth.ts).
 *
 * CALL. `POST {agentUrl}/ledger` (bare path, like /triage and /postmortem) with the run's
 * agent-hop + MCP-hop tokens; the run is ended in `finally`. Never throws: a ledger failure must
 * never fail the ticket write that scheduled it. Logs the error type only (no message text, which
 * can carry ticket text or a URL).
 *
 * OFF by default: `ASSISTANT_ENABLED=true` AND `ASSISTANT_LEDGER_ENABLED=true` on the app too; with
 * either off the call is a no-op and the sidecar's route would answer 404 anyway.
 */
const DEFAULT_AGENT_URL = "http://127.0.0.1:4111";
const DEFAULT_TIMEOUT_MS = 15_000;

export interface LedgerClientDeps {
  /** Opens the ledger run (default: the AI system user's system run on the staff agent). */
  openRun?: () => Promise<{ runId: string; agentToken: string; mcpToken: string; end: () => void } | null>;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

function ledgerEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.ASSISTANT_ENABLED === "true" && env.ASSISTANT_LEDGER_ENABLED === "true";
}

function agentUrl(env: NodeJS.ProcessEnv): string {
  return env.ASSISTANT_AGENT_URL?.trim() || DEFAULT_AGENT_URL;
}

/**
 * Opens a system run for the AI system user. Returns null when the AI user cannot be ensured
 * (e.g. an email clash) or the assistant configuration is unusable: the caller then does nothing.
 */
async function defaultOpenRun(): Promise<{ runId: string; agentToken: string; mcpToken: string; end: () => void } | null> {
  const { ensureAiSystemUser } = await import("../../utils/aiSystemUser");
  const actorId = await ensureAiSystemUser();
  if (!actorId) return null;
  const { assistantRuns } = await import("../../assistant/runs");
  const runs = assistantRuns();
  const run = runs.startSystem(actorId, "ticket-assistant");
  return { ...run, end: () => runs.end(run.runId) };
}

/**
 * Schedules one ledger update for `ticketId` on the sidecar. Never throws.
 */
export async function requestLedgerUpdate(
  ticketId: number,
  deps: LedgerClientDeps = {},
): Promise<boolean> {
  const env = deps.env ?? process.env;
  if (!ledgerEnabled(env)) return false;
  if (!Number.isInteger(ticketId) || ticketId <= 0) return false;

  let run: { runId: string; agentToken: string; mcpToken: string; end: () => void } | null = null;
  try {
    run = await (deps.openRun ?? defaultOpenRun)();
    if (!run) return false;
    const res = await (deps.fetch ?? fetch)(new URL("/ledger", agentUrl(env)), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${run.agentToken}`,
        "X-TicketFlow-MCP-Session": run.mcpToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ticketId }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    // The response is not needed: the workflow wrote the ledger and the app gets the change by
    // reading it (or the ws `ticket_ledger_updated` message the caller broadcasts).
    await res.body?.cancel().catch(() => undefined);
    return res.ok;
  } catch (error) {
    console.error(`ledger update request failed [${error instanceof Error ? error.name : "error"}]`);
    return false;
  } finally {
    try {
      run?.end();
    } catch {
      // ending a run must not mask the result
    }
  }
}
