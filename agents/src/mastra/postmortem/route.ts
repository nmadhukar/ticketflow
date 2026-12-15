/**
 * POST /postmortem - why did this ticket come back, asked of the run that closed it.
 *
 * THE PATH IS BARE, NOT /api/postmortem. Custom apiRoutes are registered at `route.path` with no
 * prefix (deployer registerCustomApiRoutes: this.app[method](route.path)), unlike the built-in
 * routes, which are mounted at `${apiPrefix}${path}`. /api/postmortem is a plain 404.
 *
 * The app sends the thread it wants analysed, as ONE staff run (its agent token names that user;
 * auth.ts opens only this route for it). The route:
 *
 *   1. reads the saved run out of the staff memory (postmortem/run.ts) - or says "no saved run";
 *   2. asks the SAME judges the eval harness uses (evaluation/judges.ts) - same instructions, same
 *      prompts, same askJudge/parseVerdict. There is no prompt in this file;
 *   3. hands the verdicts to the pure rules (postmortem/rules.ts), which pick ONE next action.
 *
 * WHY NOT A SCORER. A scorer grades a run for a reviewer in Studio. This has to answer at the moment
 * a ticket comes back, in one hop, in a shape the app's card can draw - so it reuses the judge
 * primitives and the rule that turns a grade into advice, and adds nothing to the judges themselves.
 *
 * OFF UNLESS IT CAN BE HONEST. No staff history means no saved run to read, so the route is off
 * without it. A judge model is optional: when none is configured the three judge verdicts are null
 * and `decidePostmortem` still decides from the stored run with `rulesOnly: true`, which the note
 * states plainly ("No judge model was available, so this rests on rules alone"). A rules-only
 * verdict is honest - it never pretends to be a judged pass - so staff history alone is enough.
 *
 * WHO. The caller is the run's user, taken from `requestContext` (Mastra's auth puts it there, the
 * same key mcp.ts reads). The memory is asked for that user's own thread only, so the route can no
 * more read another person's conversation than their History page can.
 *
 * PRIVACY. No ticket text and no answer text is returned. The response is a cause, a tool name, one
 * headline and the judges' own one-line reasons.
 */
import { registerApiRoute } from '@mastra/core/server';
import { z } from 'zod';
import { staffHistoryEnabled } from '../config.ts';
import { staffMemory } from '../storage.ts';
import { MASTRA_USER_CONTEXT_KEY, isTicketFlowUser } from '../auth.ts';
import {
  GROUNDING_INSTRUCTIONS,
  HALLUCINATION_INSTRUCTIONS,
  TONE_INSTRUCTIONS,
  askJudge,
  groundingPrompt,
  hallucinationPrompt,
  tonePrompt,
  type JudgeInput,
} from '../evaluation/judges.ts';
import { judgeModelId } from '../evaluation/judge-config.ts';
import { loadSavedRun, NO_SAVED_RUN } from './run.ts';
import { decidePostmortem, postmortemNote, type JudgeVerdict } from './rules.ts';

const THREAD_ID = /^[A-Za-z0-9_-]{1,120}$/;

export const postmortemInputSchema = z
  .object({
    threadId: z.string().trim().min(1).max(120).describe('The saved conversation to analyse'),
  })
  .strict();

export type PostmortemInput = z.infer<typeof postmortemInputSchema>;

/** True when this deployment has staff history: a saved run to read. A judge model is optional -
 * when none is configured the route still decides from the stored run with `rulesOnly: true`.
 */
export function isPostmortemEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return staffHistoryEnabled(env);
}

/**
 * Does the answer cite a ticket number or an article? A deterministic rule, deliberately not a
 * judge: it is the same test scorer `resolution-quality` makes, and it costs nothing.
 */
export function citesASource(answer: string): boolean {
  return /TKT-\d{4}-\d+/.test(answer) || /\barticle\b/i.test(answer);
}

/**
 * One judged question, through the existing judge plumbing. Null when there is no model or no
 * readable verdict - which the rules treat as "not asked", never as a pass.
 */
export async function grade(
  model: string | null,
  instructions: string,
  promptFor: (input: JudgeInput) => string,
  input: JudgeInput,
): Promise<JudgeVerdict | null> {
  if (!model) return null;
  const verdict = await askJudge(model, instructions, promptFor(input));
  // askJudge already retried and parsed (parseVerdict); null is "could not be asked", never a pass.
  return verdict ? { score: verdict.score >= 0.5 ? 1 : 0, reason: verdict.reason } : null;
}

export function createPostmortemRoute(env: NodeJS.ProcessEnv = process.env) {
  // The bare path; see the header for why it is not '/api/postmortem'.
  return registerApiRoute('/postmortem', {
    method: 'POST',
    handler: async (c) => {
      if (!isPostmortemEnabled(env)) return c.json({ error: 'postmortem is not enabled' }, 404);

      let input: unknown;
      try {
        input = await c.req.json();
      } catch {
        return c.json({ error: 'the request body must be JSON' }, 400);
      }
      const parsed = postmortemInputSchema.safeParse(input);
      if (!parsed.success) {
        // Field paths only: a bad request must never echo a request value back.
        return c.json({ error: 'invalid postmortem request', fields: parsed.error.issues.map((i) => i.path.join('.')) }, 400);
      }
      const { threadId } = parsed.data;
      if (!THREAD_ID.test(threadId)) return c.json({ error: 'invalid postmortem request', fields: ['threadId'] }, 400);

      const user = c.get('requestContext')?.getRaw(MASTRA_USER_CONTEXT_KEY);
      if (!isTicketFlowUser(user)) return c.json({ error: 'unauthorized' }, 401);

      const run = await loadSavedRun(staffMemory, user.userId, threadId);
      if (!run.available) return c.json({ available: false, unavailable: NO_SAVED_RUN });

      const model = judgeModelId(env);
      const judgeInput: JudgeInput = {
        prompt: run.facts.problem ?? '',
        answer: run.answer,
        tools: run.facts.toolNames,
        facts: run.evidence,
      };
      // Three independent questions about ONE stored run: ask them at once, not in sequence.
      const [hallucination, grounding, tone] = await Promise.all([
        grade(model, HALLUCINATION_INSTRUCTIONS, hallucinationPrompt, judgeInput),
        grade(model, GROUNDING_INSTRUCTIONS, groundingPrompt, judgeInput),
        grade(model, TONE_INSTRUCTIONS, tonePrompt, judgeInput),
      ]);

      const postmortem = decidePostmortem(run.facts, {
        hallucination,
        grounding,
        tone,
        citesSource: citesASource(run.answer),
      });

      return c.json({ available: true, ...postmortem, note: postmortemNote(postmortem) });
    },
  });
}
