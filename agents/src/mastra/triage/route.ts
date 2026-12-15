/**
 * POST /triage - the structured triage endpoint (the BARE path; see postmortem/route.ts for why
 * custom apiRoutes are not under /api).
 *
 * The whole feature is one agent.generate() call with a schema, so there is nothing to parse and
 * nothing to repair: the reply is either an object that matches triageSchema or an error that names
 * what was wrong. That is the point of the change - the app's own path asks for JSON in a prompt
 * and then strips, parses and coerces it (server/services/ai/bedrockIntegration.ts).
 *
 * OFF unless MASTRA_TRIAGE_MODEL names a model. When off, the route answers 404 exactly as if it
 * did not exist, so a deployment that never opted in has no new reachable surface.
 *
 * AUTH: the route is registered through Mastra's apiRoutes, so the instance auth (auth.ts) decides
 * who may call it. In production that is a signed-in app run (Bearer agent token); locally, Studio's
 * token. Nothing here trusts the caller for anything else: the teams it may name are the ones the
 * CALLER passes, and a teamId is validated against that list before it is returned.
 */
import { registerApiRoute } from '@mastra/core/server';
import { isModelKeyConfigured } from '../config.ts';
import { triageAgents, triageInputSchema, triageMemory, triageModelId, triageSchema, type TriageResult } from './schema.ts';

/** The model the agent runs with, or null when the feature is off or unkeyed. */
function usableModel(env: NodeJS.ProcessEnv): string | null {
  const model = triageModelId(env);
  if (!model) return null;
  // Without a key the call would fail for every ticket; answer as if the feature were off.
  return isModelKeyConfigured(model, env) ? model : null;
}

/**
 * The reply, with the one field that needs checking against something outside the model. A teamId
 * the caller did not offer is a model inventing an id: it is dropped, not trusted and not thrown
 * away, because the rest of the classification is still useful.
 */
export function settledTriage(result: TriageResult, teams: Array<{ id: number }>): TriageResult & { teamId: number | null } {
  const known = teams.some((team) => team.id === result.teamId);
  return { ...result, teamId: known ? result.teamId : null };
}

export function createTriageRoute(env: NodeJS.ProcessEnv = process.env) {
  // The bare path; /api/triage is a plain 404 (built-in routes alone get the /api prefix).
  return registerApiRoute('/triage', {
    method: 'POST',
    handler: async (c) => {
      const model = usableModel(env);
      const agent = triageAgents['triage-agent'];
      if (!model || !agent) return c.json({ error: 'triage is not enabled' }, 404);

      let input: unknown;
      try {
        input = await c.req.json();
      } catch {
        return c.json({ error: 'the request body must be JSON' }, 400);
      }
      const parsed = triageInputSchema.safeParse(input);
      if (!parsed.success) {
        // Field paths only, never the submitted text: a bad request must not echo a ticket body.
        return c.json({ error: 'invalid triage request', fields: parsed.error.issues.map((i) => i.path.join('.')) }, 400);
      }
      const { subject, body, teams } = parsed.data;

      const prompt = [
        `Subject: ${subject}`,
        '',
        body,
        '',
        teams.length > 0
          ? `Teams you may name (use the exact id, or null): ${teams.map((t) => `${t.id}=${t.name}`).join(', ')}`
          : 'No team list was given: return teamId null.',
      ].join('\n');

      try {
        const result = await agent.generate(prompt, {
          // A classifier, not a writer: same ticket, same object.
          modelSettings: { temperature: 0 },
          structuredOutput: { schema: triageSchema },
          // One thread PER CLASSIFICATION, so two tickets are never the same conversation and the
          // memory records this ticket's classification on its own. `runId`/`thread` are optional
          // in Mastra, but passing them makes the trail in Studio readable and bounded.
          ...(triageMemory
            ? { memory: { thread: `triage-${crypto.randomUUID()}`, resource: 'ticketflow-triage' } }
            : {}),
        });
        const triaged = settledTriage(result.object as TriageResult, teams);
        return c.json({ ok: true, model, triage: triaged });
      } catch (error) {
        // The model was unreachable, rate limited, or answered something the schema refused. The
        // caller (the app) keeps its own routing path; it needs the reason, not a stack trace.
        const reason = error instanceof Error ? error.name : 'error';
        console.warn(`[ticketflow-agents] triage failed [${reason}]`);
        return c.json({ error: 'triage could not classify this ticket', reason }, 502);
      }
    },
  });
}
