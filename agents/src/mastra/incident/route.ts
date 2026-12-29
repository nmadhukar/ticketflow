/**
 * POST /incident — run (or resume) the Incident War Room.
 *
 * THE PATH IS BARE, NOT /api/incident (same rule as /ledger, /triage, /postmortem).
 *
 * OFF unless ASSISTANT_LEDGER_ENABLED=true (the war room is the ledger's queue-level sibling and
 * shares the same local-dev switch). When off the route answers 404 exactly as if it did not exist.
 *
 * AUTH: the instance auth (auth.ts) decides who may call it, and only a STAFF run (ticket-assistant)
 * is opened. The workflow reads through the app's own MCP tools as that run's user, so the app's
 * visibility rule decides what it can see.
 *
 *   POST /incident                      { tracker?, tickets?, minClusterSize? } -> run result (suspended)
 *   POST /incident/:runId/resume       { approved, approvedBy, note?, editedStatusUpdate?, editedCustomerReplies? }
 *
 * The resume body is validated by incidentApprovalSchema. A rejected approval stores nothing.
 */
import { registerApiRoute } from '@mastra/core/server';
import { isTicketFlowUser, MASTRA_USER_CONTEXT_KEY } from '../auth.ts';
import { ledgerEnabled } from '../ledger/config.ts';
import { incidentApprovalSchema, incidentInput } from './schema.ts';
import { createRunFor, resumeIncidentRun } from './run.ts';

export function createIncidentRoute(env: NodeJS.ProcessEnv = process.env) {
  const runRoute = registerApiRoute('/incident', {
    method: 'POST',
    handler: async (c) => {
      if (!ledgerEnabled(env)) return c.json({ error: 'incident war room is not enabled' }, 404);
      let input: unknown;
      try {
        input = await c.req.json();
      } catch {
        return c.json({ error: 'the request body must be JSON' }, 400);
      }
      const parsed = incidentInput.safeParse(input ?? {});
      if (!parsed.success) {
        return c.json({ error: 'invalid incident request', fields: parsed.error.issues.map((i) => i.path.join('.')) }, 400);
      }
      const user = c.get('requestContext')?.getRaw(MASTRA_USER_CONTEXT_KEY);
      if (!isTicketFlowUser(user)) return c.json({ error: 'unauthorized' }, 401);
      try {
        const result = await createRunFor(parsed.data, c.get('requestContext'));
        return c.json({ ok: true, ...result });
      } catch (error) {
        const reason = error instanceof Error ? error.name : 'error';
        console.warn(`[ticketflow-agents] incident war room failed [${reason}]`);
        return c.json({ error: 'the incident war room could not run', reason }, 502);
      }
    },
  });

  const resumeRoute = registerApiRoute('/incident/:runId/resume', {
    method: 'POST',
    handler: async (c) => {
      if (!ledgerEnabled(env)) return c.json({ error: 'incident war room is not enabled' }, 404);
      let input: unknown;
      try {
        input = await c.req.json();
      } catch {
        return c.json({ error: 'the request body must be JSON' }, 400);
      }
      const parsed = incidentApprovalSchema.safeParse(input);
      if (!parsed.success) {
        return c.json({ error: 'invalid approval', fields: parsed.error.issues.map((i) => i.path.join('.')) }, 400);
      }
      const user = c.get('requestContext')?.getRaw(MASTRA_USER_CONTEXT_KEY);
      if (!isTicketFlowUser(user)) return c.json({ error: 'unauthorized' }, 401);
      try {
        const result = await resumeIncidentRun(c.req.param('runId'), parsed.data, c.get('requestContext'));
        if (!result) return c.json({ error: 'no suspended incident run with that id' }, 404);
        return c.json({ ok: true, ...result });
      } catch (error) {
        const reason = error instanceof Error ? error.name : 'error';
        console.warn(`[ticketflow-agents] incident resume failed [${reason}]`);
        return c.json({ error: 'the incident run could not be resumed', reason }, 502);
      }
    },
  });

  return [runRoute, resumeRoute];
}