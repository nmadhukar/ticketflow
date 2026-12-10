/**
 * Live-run the duplicate-cluster digest against the DEV database, and print the digest.
 *
 * WHY A SCRIPT FOR A LIVE RUN: the digest's read step calls TicketFlow as the person the run was
 * opened for. Studio (a workflow started from its UI) has no run behind a step, so it falls back to
 * its seeded eval account - and on a real dev DB those tickets are usually outside that account's
 * queue. This script opens a run for the seeded staff account on purpose, so the digest reads a
 * real person's queue and the app still authorises every call with its own visibility rule.
 *
 * It prints the collected queue BEFORE/after filtering, so an empty result says why: the tickets are
 * not on eval-staff's queue (assigned to them or a teammate, queued to their team, or created by
 * them - server/permissions/ticketAccess.ts).
 *
 * DEV ONLY: the app refuses EVAL_RUNS_ENABLED + MASTRA_STUDIO_RUNS outside local Studio.
 * Nothing is written: the workflow's last step is a deliberate no-op.
 *
 *   node --experimental-strip-types --no-warnings --env-file=.env scripts/digest-live.ts '{"limit":50}'
 *
 * WHO: `DIGEST_USER` (default `eval-staff`). An admin id sees every ticket (the app's rule: admin
 * sees all), which is how to check the digest against the WHOLE dev queue:
 *   $env:DIGEST_USER='<admin user id>'
 */
import { RequestContext } from '@mastra/core/request-context';
import { mastra } from '../src/mastra/index.ts';
import { MASTRA_USER_CONTEXT_KEY } from '../src/mastra/auth.ts';
import { LIVE_STATUSES, pageFilters, readListPage } from '../src/mastra/workflows/duplicate-cluster-workflow.ts';
import { listVisibleTicketPage } from '../src/mastra/digest-tools.ts';

const appUrl = (process.env.EVAL_APP_URL || 'http://127.0.0.1:5000').replace(/\/$/, '');
const input = JSON.parse(process.argv[2] ?? '{}') as { limit?: number; category?: string };

/** Opens a run as the seeded staff account. The token is used for the readiness probe below. */
async function openStaffRun(): Promise<{ requestContext: RequestContext; token: string; end: () => void }> {
  const userId = process.env.DIGEST_USER?.trim() || 'eval-staff';
  const response = await fetch(`${appUrl}/api/assistant/eval/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId, agentId: 'ticket-assistant' }),
  });
  if (!response.ok) {
    throw new Error(
      `the app refused to open a run (${response.status}): ${(await response.text()).slice(0, 300)}\n` +
        `Check: EVAL_RUNS_ENABLED=true and MASTRA_STUDIO_RUNS=true on the app at ${appUrl}, and eval-staff seeded.`,
    );
  }
  const body = (await response.json()) as { runId: string; userId: string; mcpToken: string };
  const requestContext = new RequestContext();
  requestContext.set(MASTRA_USER_CONTEXT_KEY, {
    kind: 'ticketflow',
    id: `user:${body.userId}`,
    userId: body.userId,
    agentId: 'ticket-assistant',
    runId: body.runId,
    mcp: { token: body.mcpToken },
  });
  return {
    requestContext,
    token: body.mcpToken,
    end: () => {
      void fetch(`${appUrl}/api/assistant/eval/run/${body.runId}`, { method: 'DELETE' }).catch(() => undefined);
    },
  };
}

/** The app's internal MCP listener must be reachable, or the first tool call is refused outright. */
async function waitForApp(token: string, attempts = 20): Promise<void> {
  const base = (process.env.ASSISTANT_MCP_URL || 'http://127.0.0.1:5100/internal/mcp').replace(/\/internal\/mcp$/, '');
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(base, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ticketflow-mcp-session': token },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'digest-live', version: '0' } },
        }),
      });
      if (response.status < 500) return;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`the app's MCP listener at ${base} was not reachable after 6s`);
}

const run = await openStaffRun();
try {
  await waitForApp(run.token);

  // A preview of the queue the workflow will read (each live status, first page), so an empty
  // digest is explained before it runs.
  for (const status of LIVE_STATUSES) {
    const first = readListPage(await listVisibleTicketPage(pageFilters(input, status, 0), run.requestContext));
    console.log(`list_tickets (${status}) as eval-staff: found=${first.found} tickets=${first.tickets.length} hasMore=${first.hasMore}`);
    console.log(
      first.tickets
        .map((ticket) => `  ${ticket.ticketNumber} [${ticket.status}] ${ticket.title}`)
        .join('\n') || '  (none on this account\'s queue)',
    );
  }

  const workflow = mastra.getWorkflow('duplicate-cluster-digest');
  const workflowRun = await workflow.createRun();
  const result = await workflowRun.start({ inputData: input, requestContext: run.requestContext });
  console.log(JSON.stringify(result, null, 2));
} finally {
  run.end();
}
