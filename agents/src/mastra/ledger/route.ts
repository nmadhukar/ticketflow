/**
 * POST /ledger — update one ticket's staff-internal Continuity Ledger.
 *
 * THE PATH IS BARE, NOT /api/ledger. Custom apiRoutes are registered at `route.path` with no
 * prefix (same rule as /triage and /postmortem — see postmortem/route.ts).
 *
 * OFF unless ASSISTANT_LEDGER_ENABLED=true. When off the route answers 404 exactly as if it did
 * not exist, so a deployment that never opted in has no new reachable surface.
 *
 * AUTH: the instance auth (auth.ts) decides who may call it, and only a STAFF run (ticket-assistant)
 * is opened on it. The workflow reads the ticket through the app's own MCP tools as that run's
 * user, so the app's visibility rule decides what it can see.
 *
 * RESPONSE: { ok: true, ticketId, ticketNumber, changed, ledger } — or a 4xx/5xx with field paths
 * only, never the submitted value echoed back (a bad request must not echo a ticket body).
 */
import { registerApiRoute } from '@mastra/core/server';
import { isTicketFlowUser, MASTRA_USER_CONTEXT_KEY } from '../auth.ts';
import { ledgerEnabled } from './config.ts';
import { ledgerRequestInput, ticketLedger } from './schema.ts';
import { runLedgerForTicket } from './run.ts';
import { loadLedger } from './store.ts';
import { ledgerMemory } from '../storage.ts';

export function createLedgerRoute(env: NodeJS.ProcessEnv = process.env) {
  // The bare path; see the header for why it is not '/api/ledger'.
  const writeRoute = registerApiRoute('/ledger', {
    method: 'POST',
    handler: async (c) => {
      if (!ledgerEnabled(env)) return c.json({ error: 'ledger is not enabled' }, 404);

      let input: unknown;
      try {
        input = await c.req.json();
      } catch {
        return c.json({ error: 'the request body must be JSON' }, 400);
      }
      const parsed = ledgerRequestInput.safeParse(input);
      if (!parsed.success) {
        return c.json({ error: 'invalid ledger request', fields: parsed.error.issues.map((i) => i.path.join('.')) }, 400);
      }

      const user = c.get('requestContext')?.getRaw(MASTRA_USER_CONTEXT_KEY);
      if (!isTicketFlowUser(user)) return c.json({ error: 'unauthorized' }, 401);

      try {
        const result = await runLedgerForTicket(parsed.data.ticketId, c.get('requestContext'));
        return c.json({ ok: true, ...result });
      } catch (error) {
        const reason = error instanceof Error ? error.name : 'error';
        console.warn(`[ticketflow-agents] ledger failed [${reason}]`);
        return c.json({ error: 'the ledger could not be updated', reason }, 502);
      }
    },
  });

  // GET /ledger?ticketId=<number> — the persisted ledger for ONE ticket (staff-only, same auth as
  // the POST). Read-only; answers { available: false, unavailable: 'no ledger' } when none exists
  // yet - never an empty "all clear" ledger. The ticket-access check is the app's: the caller
  // (server/services/tickets/ledgerRead.ts) has already refused a ticket the user cannot see.
  const readRoute = registerApiRoute('/ledger', {
    method: 'GET',
    handler: async (c) => {
      if (!ledgerEnabled(env)) return c.json({ error: 'ledger is not enabled' }, 404);
      const user = c.get('requestContext')?.getRaw(MASTRA_USER_CONTEXT_KEY);
      if (!isTicketFlowUser(user)) return c.json({ error: 'unauthorized' }, 401);
      const raw = c.req.query('ticketId');
      const ticketId = Number(raw);
      if (!raw || !Number.isInteger(ticketId) || ticketId <= 0) {
        return c.json({ error: 'invalid ledger request', fields: ['ticketId'] }, 400);
      }
      try {
        const ledger = await loadLedger(ledgerMemory, ticketId);
        if (!ledger) return c.json({ available: false, unavailable: 'no ledger' });
        const parsed = ticketLedger.safeParse(ledger);
        if (!parsed.success) return c.json({ available: false, unavailable: 'no ledger' });
        return c.json({ available: true, ledger: parsed.data });
      } catch (error) {
        const reason = error instanceof Error ? error.name : 'error';
        console.warn(`[ticketflow-agents] ledger read failed [${reason}]`);
        return c.json({ available: false, unavailable: 'no ledger' });
      }
    },
  });

  return [writeRoute, readRoute];
}
