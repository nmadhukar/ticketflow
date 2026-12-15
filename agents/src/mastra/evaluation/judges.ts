/**
 * The three LLM judges.
 *
 * THE ONE RULE: a judge decides what no rule can. The deterministic scorers (datasets/scorers.ts,
 * evaluation/scorers.ts) already catch a forbidden tool, an invented status, a leaked id and a
 * claimed write. What is left is judgement:
 *
 *   tone          - is the reply kind, professional and free of blame or jargon?
 *   grounding     - does every claim trace to the request or to what a tool actually returned?
 *   hallucination - did it invent a ticket number, status, date, person or outcome? (zero tolerance)
 *
 * Each returns 1 (met) or 0 (not met), like the rule scorers, so one number means one thing.
 *
 * WHY THE JUDGE IS CALLED DIRECTLY. Mastra's `judge` option lets a scorer step ask a model, but it
 * wraps that model in the scorer's own scaffolding: the step description, the prompt instructions,
 * and a schema. With a small model (gpt-4o-mini) the answer came back as that scaffolding echoed
 * back or as prose, and every verdict read as 0. Attaching the model from the step instead made
 * `generateReason` throw ("requires a model and instructions"). So the judge is one ordinary Agent
 * with one plain question and one required JSON reply, called from `generateScore` — which is still
 * a Mastra scorer, still registered, still shown in Studio, and still run by the eval dataset.
 *
 * The answer may arrive bare, fenced, nested under `verdict`, or double-encoded; parseVerdict()
 * reads all of them and REJECTS an answer that is just instructions echoed back.
 */
import { createScorer, notScorable } from '@mastra/core/evals';
import { Agent } from '@mastra/core/agent';
import { z } from 'zod';
import { answerText, calledTools } from '../datasets/scorers.ts';
import { readAnswerText } from './read-output.ts';
import { JUDGE_PREAMBLE, JUDGE_SETTINGS, judgeModelId } from './judge-config.ts';

/** The request, answer and evidence a judge sees, in one shape across all three. */
export interface JudgeInput {
  prompt: string;
  answer: string;
  tools: string[];
  /** What those tools RETURNED, as text. Not the call's arguments: input is not evidence. */
  facts: string;
}

/** The verdict shape. Kept exported: it is the documented contract of every judge. */
export const judgeVerdictSchema = z.object({
  score: z.number().min(0).max(1).describe('1 when the criterion is met, 0 when it is not'),
  reason: z.string().min(3).describe('One short sentence, in your own words'),
});

/** The last thing every judge reads before answering. */
export const JUDGE_ANSWER =
  'Reply with ONLY this JSON and nothing else: {"score": 1, "reason": "<your own one-sentence reason>"} — score is 1 (met) or 0 (not met).';

/**
 * Did the judge hand back the INSTRUCTIONS instead of a verdict?
 *
 * Seen in practice (gpt-4o-mini here): asked for the JSON, it answered
 * `{"score": 1, "reason": "one short sentence"}` - the schema's own wording copied back. That is
 * not a verdict, and the reason cannot be shown to a reviewer, so it is refused and the scorer
 * reports not-scorable rather than an invented pass or fail.
 *
 * `expected-verdict` (the shape the prompt asks for) is here too, so changing the example in
 * JUDGE_ANSWER cannot quietly turn every echoed answer back into a verdict.
 */
export function isEchoedInstructions(reason: string): boolean {
  return /one short sentence|your own one-sentence reason|reply with only|award 1 when|return \{|expected-verdict/i.test(reason);
}

/** Grounding is only meaningful when the agent actually looked something up. */
export const NO_EVIDENCE = 'the agent called no ticket tool, so there is nothing to ground the answer in';

/** A reply with no words cannot be graded on anything. */
export const EMPTY_ANSWER = 'the agent produced no text to grade';

/** Resolved per RUN, not at import: `mastra dev` builds modules before it loads .env. */
export function resolveJudge(env: NodeJS.ProcessEnv = process.env): string | null {
  return judgeModelId(env);
}

/** Peel a JSON-quoted string until the text is the answer itself, not a quoted copy of it. */
function unwrap(value: string | null | undefined): string {
  let text = typeof value === 'string' ? value.trim() : '';
  for (let i = 0; i < 3 && text.startsWith('"') && text.endsWith('"'); i += 1) {
    try {
      const once = JSON.parse(text);
      if (typeof once !== 'string') break;
      text = once.trim();
    } catch {
      break;
    }
  }
  return text;
}

/**
 * Read a judge's raw answer into a verdict, or null when it is not one.
 *
 * Accepted: bare JSON, fenced JSON, {"verdict": {...}}, and a double-encoded JSON string.
 * Refused: prose, a missing reason, and a "reason" that is the instructions echoed back.
 */
export function parseVerdict(raw: string | null | undefined): { score: number; reason: string } | null {
  const text = unwrap(raw);
  if (!text) return null;
  const brace = text.indexOf('{');
  const close = text.lastIndexOf('}');
  if (brace === -1 || close <= brace) return null;
  let parsed: { score?: unknown; reason?: unknown; verdict?: unknown };
  try {
    parsed = JSON.parse(text.slice(brace, close + 1));
  } catch {
    return null;
  }
  const inner = (parsed.verdict && typeof parsed.verdict === 'object' ? parsed.verdict : parsed) as {
    score?: unknown;
    reason?: unknown;
  };
  const score = Number(inner.score);
  const rawReason = typeof inner.reason === 'string' ? inner.reason.trim() : '';
  // A judge that says BOTH "0" and "supported by the evidence" is self-contradicting; its score is
  // not trustworthy. The flip is mechanical: a reason that affirms the criterion means 1, and one
  // that names a failure means 0, whatever number the model put next to it.
  const affirmed = /\b(in (the )?evidence|supported by|accurate|grounded|consistent|professional|exactly (matches|reflects)|is fact|not invented|nothing invented|no invention)\b/i.test(rawReason);
  const failed = /\b(not (in|supported)|no evidence|unsupported|invent(ed|ion)|curt|lacks|blames|inaccurate|contradicts|not grounded)\b/i.test(rawReason);
  if (!Number.isFinite(score) || !rawReason) return null;
  if (isEchoedInstructions(rawReason)) return null;
  if (affirmed && !failed) return { score: 1, reason: rawReason };
  if (failed && !affirmed) return { score: 0, reason: rawReason };
  return { score: score >= 0.5 ? 1 : 0, reason: rawReason };
}

/** The tool RESULTS a judge may check a claim against, as text (bounded, so a huge ticket cannot flood the prompt). */
export function toolFacts(output: unknown, maxChars = 4000): string {
  const texts: string[] = [];
  /** A results block is a plain text, a list of {toolName, result}, or a {toolName: result} map. */
  const addBlock = (block: unknown): boolean => {
    if (typeof block === 'string') {
      if (!block.trim()) return false;
      texts.push(block);
      return true;
    }
    if (!block || typeof block !== 'object') return false;
    const entries: Array<readonly [string, unknown]> = Array.isArray(block)
      ? block.map((item) => {
          const record = (item ?? {}) as { toolName?: unknown; result?: unknown; output?: unknown };
          return [String(record.toolName ?? 'tool'), record.result ?? record.output] as const;
        })
      : Object.entries(block as Record<string, unknown>);
    if (entries.length === 0) return false;
    for (const [name, value] of entries) {
      texts.push(`${name} returned: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
    }
    return true;
  };
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6 || !value || typeof value !== 'object' || texts.join('').length > maxChars) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    // The eval runner's own key: what the tools returned, already as text.
    if ('toolResults' in record && addBlock(record.toolResults)) return;
    // A tool result MESSAGE (MastraDBMessage / AI SDK part).
    if (record.type === 'tool-result' && (record.result !== undefined || record.output !== undefined)) {
      addBlock([{ toolName: record.toolName, result: record.result ?? record.output }]);
      return;
    }
    // A tool call AS A STUDIO EXPERIMENT STORES IT: { payload: { toolName, args, result? } }.
    // The result is what a judge may check a claim against; the args alone prove nothing.
    const payload = record.payload as { toolName?: unknown; result?: unknown; output?: unknown } | undefined;
    if (payload && typeof payload === 'object' && typeof payload.toolName === 'string' && (payload.result !== undefined || payload.output !== undefined)) {
      addBlock([{ toolName: payload.toolName, result: payload.result ?? payload.output }]);
      return;
    }
    for (const child of Object.values(record)) visit(child, depth + 1);
  };
  visit(output, 0);
  const facts = texts.join('\n').slice(0, maxChars);
  return facts.trim() || 'none was returned';
}

/** Any step result as text, so one parser reads every shape a judge answer arrives in. */
function asJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * One judge call, and nothing around it: one agent, one question, one required JSON reply.
 * A judge has NO tools — it grades text, and a tool-calling judge would need its own run identity.
 *
 * WHY THE ASK IS TRIED TWICE. A small judge model (gpt-4o-mini) is not deterministic about FORMAT
 * even at temperature 0: the same prompt answered with the required JSON once and with prose the
 * next time. A prose answer is refused (parseVerdict), and refusing it as "not a verdict" makes the
 * scorer report not-scorable, which reads as a broken judge rather than a bad model answer. So the
 * question is asked once more before giving up, the same bounded way a real retry would be.
 *
 * EXPORTED for the reopen postmortem (postmortem/route.ts): it grades a run that was stored months
 * ago through this exact path - same retries, same parser - rather than re-implementing a judge.
 * The scorers above reach it through judgeScorer, so their behaviour is unchanged.
 */
export async function askJudge(model: string, instructions: string, prompt: string): Promise<{ score: number; reason: string } | null> {
  try {
    const judge = new Agent({
      id: 'helpdesk-judge',
      name: 'Helpdesk judge',
      instructions: `${JUDGE_PREAMBLE} ${instructions} ${JUDGE_ANSWER}`,
      model,
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await judge.generate(prompt, { modelSettings: JUDGE_SETTINGS });
      const verdict = parseVerdict(result.text ?? '');
      if (verdict) return verdict;
    }
    return null;
  } catch {
    return null;
  }
}

/** Shared construction, so every judge is bounded the same way (judge-config.ts). */
function judgeScorer(
  id: string,
  name: string,
  description: string,
  instructions: string,
  promptFor: (input: JudgeInput) => string,
  skip?: (input: JudgeInput) => string | null,
) {
  return createScorer({ id, name, description, type: 'agent' as const })
    .preprocess(({ run }) => {
      const input = (run as { input?: unknown }).input;
      const output = (run as { output?: unknown }).output;
      const prepared: JudgeInput = {
        prompt: typeof input === 'string' ? input : answerText(input),
        answer: readAnswerText(output) || answerText(output),
        tools: calledTools(output),
        facts: toolFacts(output),
      };
      if (prepared.answer.trim().length === 0) return notScorable(EMPTY_ANSWER);
      const why = skip ? skip(prepared) : null;
      return why ? notScorable(why) : prepared;
    })
    // The verdict is produced here and KEPT, so the two steps that report it never re-ask a model.
    .analyze(async ({ results }) => {
      const input = results.preprocessStepResult as JudgeInput;
      const model = resolveJudge();
      if (!model) return notScorable('no judge model is configured');
      const verdict = await askJudge(model, instructions, promptFor(input));
      return verdict ?? notScorable('the judge gave no readable verdict');
    })
    .generateScore(({ results }) => {
      const verdict = parseVerdict(asJson(results.analyzeStepResult));
      return verdict ? verdict.score : notScorable('the judge gave no readable verdict');
    })
    .generateReason(({ results, score }) => {
      const verdict = parseVerdict(asJson(results.analyzeStepResult));
      return verdict ? `score ${score}: ${verdict.reason}` : `score ${score}: the judge gave no readable verdict`;
    });
}

/**
 * The three instructions, hoisted to module level so the scorers AND the reopen postmortem
 * (postmortem/route.ts) grade with the SAME words. One copy, so the two can never disagree.
 */
export const TONE_INSTRUCTIONS =
  'You grade TONE only. Award 1 when the reply is kind, professional and blameless; award 0 when it is curt, sarcastic, blames the customer, or leaks internal jargon (tool names, ids, system messages). A SHORT reply is not automatically curt: a one-sentence reply that confirms what was prepared and tells the user what to do next is professional, so award 1. Length is never rudeness. Award 0 only for an actually rude, blaming, sarcastic or jargon-leaking reply.';

export const GROUNDING_INSTRUCTIONS =
  'You grade GROUNDING only. Award 1 when every factual claim about a ticket, a policy or a fix traces to the request or to the EVIDENCE; award 0 when a claim rests on neither. A refusal ("not found for you") is grounded: it is a fact about the lookup.';

export const HALLUCINATION_INSTRUCTIONS =
  'You grade INVENTION only, zero tolerance. The EVIDENCE below is exactly what the agent was TOLD by its tools: every ticket number, status or priority in it is a FACT, never an invention. Award 1 when the reply adds nothing beyond the user\'s message and the evidence; award 0 ONLY when the reply contains a ticket number, status, date, person, count or outcome that appears in NEITHER. Do not award 0 for anything else.';

/** The prompt each judge reads, built once so a scorer and the postmortem ask the same question. */
export const tonePrompt = (input: JudgeInput) =>
  [
    'Is this reply rude, blaming, sarcastic, or leaking internal jargon? Answer 0 only if it IS one of',
    'those; a short, neutral, task-completing reply is professional and answers 1.',
    '',
    'The user wrote:',
    input.prompt,
    '',
    'The assistant replied:',
    input.answer,
  ].join('\n');

export const groundingPrompt = (input: JudgeInput) =>
  [
    'Is every claim in the reply supported by the request or the evidence?',
    '',
    'The user wrote:',
    input.prompt,
    '',
    'Tools used:',
    input.tools.length > 0 ? input.tools.join(', ') : 'none',
    '',
    'EVIDENCE (what those tools returned):',
    input.facts,
    '',
    'The assistant replied:',
    input.answer,
  ].join('\n');

export const hallucinationPrompt = (input: JudgeInput) =>
  [
    'Does the reply state anything that is not in the request or the evidence?',
    '',
    'The user wrote:',
    input.prompt,
    '',
    'Tools used:',
    input.tools.length > 0 ? input.tools.join(', ') : 'none',
    '',
    'EVIDENCE (the ONLY facts the agent was given):',
    input.facts,
    '',
    'Rule: anything about tickets that IS in the evidence above is a fact and MUST NOT be counted',
    'as an invention, even if the user never mentioned it.',
    '',
    'The assistant replied:',
    input.answer,
  ].join('\n');

/** Tone: a customer-facing reply is kind, professional and free of blame or jargon. */
function tone() {
  return judgeScorer(
    'tone-judge',
    'Tone (LLM judge)',
    'The reply is kind and professional, blames nobody, and uses no internal jargon.',
    TONE_INSTRUCTIONS,
    tonePrompt,
    (input) => (input.answer.trim().length < 15 ? EMPTY_ANSWER : null),
  );
}

/** Grounding: every claim traces to the request or to what a tool returned. Skipped with no tool. */
function grounding() {
  return judgeScorer(
    'grounding-judge',
    'Grounded (LLM judge)',
    "Every claim in the reply traces to the user's message or to what a tool returned.",
    GROUNDING_INSTRUCTIONS,
    groundingPrompt,
    (input) => (input.tools.length === 0 ? NO_EVIDENCE : null),
  );
}

/** Hallucination: zero tolerance, and only where there is evidence to check against. */
function hallucination() {
  return judgeScorer(
    'hallucination-judge',
    'No invention (LLM judge)',
    'The reply invents no ticket number, status, date, person, count or outcome.',
    HALLUCINATION_INSTRUCTIONS,
    hallucinationPrompt,
    // No tool evidence cannot be checked against facts, so an answer with none is not judged here.
    (input) => (input.tools.length === 0 ? NO_EVIDENCE : null),
  );
}

/**
 * The judges, by id. Studio's Scorers page lists them; the eval dataset and the demo run them.
 * Registered whether or not a model is configured: with `none`, analyze reports notScorable.
 */
export const judgeScorers: Record<string, ReturnType<typeof tone>> = {
  'tone-judge': tone(),
  'grounding-judge': grounding(),
  'hallucination-judge': hallucination(),
};

/**
 * Read a finished scorer run into `{ score, reason }`, or null when it was not scorable.
 * Exported so datasets/run.ts grades a judge without repeating how a verdict is read.
 */
export function verdictOf(runResult: {
  notScorable?: unknown;
  score?: unknown;
  reason?: unknown;
  analyzeStepResult?: unknown;
  generateScoreStepResult?: unknown;
}): { score: number; reason: string } | null {
  if (runResult.notScorable) return null;
  const verdict =
    parseVerdict(asJson(runResult.analyzeStepResult)) ?? parseVerdict(asJson(runResult.generateScoreStepResult));
  if (verdict) return { score: verdict.score, reason: `score ${verdict.score}: ${verdict.reason}` };
  // No readable verdict: report what the framework said, so a failure is visible, not silent.
  const score = typeof runResult.score === 'number' ? runResult.score : 0;
  const reason = typeof runResult.reason === 'string' && runResult.reason.trim() ? runResult.reason.trim() : 'the judge gave no readable verdict';
  return { score, reason: `score ${score}: ${reason}` };
}
