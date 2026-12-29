/**
 * Live-run the ticket-ledger workflow (PR 1 demo helper): opens an eval staff run (the same route
 * `digest-live.ts` uses), runs `ticket-ledger` for ONE ticket, prints the ledger JSON.
 *
 * DEV ONLY: the app refuses EVAL_RUNS_ENABLED + MASTRA_STUDIO_RUNS outside local Studio. Nothing is
 * written to the app; the workflow only reads the ticket and writes its own Mastra memory thread.
 *
 * WHO: `DIGEST_USER` (default `eval-staff`) is the account the run is opened for, and the app
 * authorises every read as that user (server/permissions/ticketAccess.ts). `eval-staff` is the
 * seeded staff eval account, so it only sees its own queue (assigned to them, their team, or
 * created by them). A ticket outside that scope (e.g. one an admin created) resolves to NOT_FOUND
 * in read-ticket, because `resolveTicketNumber` filters by the same visibility rule. For such a
 * ticket, name a staff/admin account that can see it:
 *   $env:DIGEST_USER='<staff or admin user id>'
 * NOTE: the eval route only accepts the seeded eval accounts plus ids named in the app's
 * EVAL_EXTRA_USER_IDS (docker-compose.studio.yml: EVAL_EXTRA_USER_IDS=<id>).
 *
 *   npm --prefix agents run ledger:demo -- TKT-2026-0151
 */
import { RequestContext } from '@mastra/core/request-context';
import { mastra } from '../src/mastra/index.ts';
import { MASTRA_USER_CONTEXT_KEY } from '../src/mastra/auth.ts';
import { describeLedgerModel } from '../src/mastra/ledger/agent.ts';

const appUrl = (process.env.EVAL_APP_URL || 'http://127.0.0.1:5000').replace(/\/$/, '');
const ticketId = process.argv[2] || 'TKT-2026-0151';

async function openStaffRun(): Promise<{ requestContext: RequestContext; userId: string; end: () => void }> {
  const userId = process.env.DIGEST_USER?.trim() || 'eval-staff';
  const response = await fetch(`${appUrl}/api/assistant/eval/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId, agentId: 'ticket-assistant' }),
  });
  if (!response.ok) {
    const errorBody = (await response.text().catch(() => '')) ?? '';
    const hint =
      response.status === 403
        ? ' `eval-staff` and `eval-customer` are always allowed; any other account must be listed in EVAL_EXTRA_USER_IDS on the app.'
        : ' EVAL_RUNS_ENABLED+MASTRA_STUDIO_RUNS=true on the app at ' + appUrl + '?';
    throw new Error(
      `the app refused to open a run for user ${userId} (${response.status})${errorBody ? `: ${errorBody.slice(0, 200)}` : ''}.${hint}`,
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
  return { requestContext, userId: body.userId, end: () => { void fetch(`${appUrl}/api/assistant/eval/run/${body.runId}`, { method: 'DELETE' }).catch(() => undefined); } };
}

/** The workflow's result is `{ status, result, error, ... }`; print a readable line for failures. */
function failureLine(result: unknown): string | null {
  const r = result as { status?: string; error?: { message?: string } } | undefined;
  if (r?.status !== 'failed') return null;
  const message = r.error?.message ?? 'workflow failed';
  if (message.includes('NOT_FOUND')) {
    return 'read-ticket got NOT_FOUND: the run user cannot see this ticket (or it does not exist). Set DIGEST_USER to a staff/admin id that can see it (server/permissions/ticketAccess.ts).';
  }
  return `workflow failed: ${message}`;
}

const run = await openStaffRun();
try {
  console.log(`ledger model: ${describeLedgerModel()}`);
  console.log(`run user: ${run.userId} (from DIGEST_USER or default eval-staff)`);
  const workflow = mastra.getWorkflow('ticket-ledger');
  const workflowRun = await workflow.createRun();
  const result = await workflowRun.start({ inputData: { ticketId }, requestContext: run.requestContext });
  console.log(JSON.stringify(result, null, 2));
  const failure = failureLine(result);
  if (failure) {
    console.error(failure);
    process.exitCode = 1;
  }
} finally {
  run.end();
}
