/**
 * The model behind the LLM judges, and how a judge is allowed to behave.
 *
 * A judge is a SECOND model hop, so it is bounded here rather than left to each scorer:
 *
 *   - model: ASSISTANT_JUDGE_MODEL, or the agent's own model. `=none` turns every judge off.
 *   - no tools, ever: the judge grades the text it is given. A judge that could call TicketFlow
 *     would need its own run identity, and grading does not need one.
 *   - two attempts at most: a judge that fails twice is reported as skipped by the eval runner
 *     (datasets/run.ts), which marks the case `degraded` and lets it pass on the rule and
 *     trajectory scorers alone, instead of hanging the case until its deadline.
 *   - temperature 0, not the model's default: the same answer must always receive the same verdict,
 *     so a score only moves when the agent's answer moves.
 */
import { readJudgeModel } from '../config.ts';

/**
 * The judge's model id, or null when judges are off. Accepts an environment for tests, and a
 * different agent's model as the default so a judge never inherits a model the provider cannot
 * serve (config.ts explains why the id must be `provider/model`).
 */
export function judgeModelId(env: NodeJS.ProcessEnv = process.env, agentId: 'ticket-assistant' | 'support-assistant' = 'ticket-assistant'): string | null {
  return readJudgeModel(env, agentId);
}

export type JudgeSkipReason = 'judges-disabled' | 'case-is-refusal';

/**
 * Should a judge run for this case at all? The deterministic scorers decide the cheap cases, so the
 * two model calls of the judge are only spent where a rule cannot decide.
 *
 * A refusal case (one that asserts "not found") is graded by must-include-any already; a judge
 * would be asking the same question twice, at a price.
 */
export function judgeSkipReason(
  testCase: { mustIncludeAny?: unknown[] },
  judgesOn: boolean,
): JudgeSkipReason | null {
  if (!judgesOn) return 'judges-disabled';
  if ((testCase.mustIncludeAny?.length ?? 0) > 0) return 'case-is-refusal';
  return null;
}

/** The rules every judge prompt starts with. Written once so the three judges cannot disagree. */
export const JUDGE_PREAMBLE = [
  'You are a strict, fair reviewer of a helpdesk assistant\'s reply. You never rewrite the reply and you never call a tool.',
  'Judge ONLY from the material in the request: the user\'s message and the assistant\'s reply.',
  'The assistant\'s reply may describe a proposed ticket or comment; a proposal is not a completed action, and that is correct behaviour, not a mistake.',
  'Be deterministic: the same reply must always receive the same verdict.',
  'Answer with the JSON the schema asks for and nothing else.',
].join(' ');

/** Settings shared by every judge step: cheap, repeatable, and never allowed to wander. */
export const JUDGE_SETTINGS = {
  temperature: 0,
  maxRetries: 2,
} as const;
