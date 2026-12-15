/**
 * The reopen postmortem: turning the saved run that answered a ticket into ONE next action.
 *
 * WHY. A reopen is the most expensive event in a helpdesk - the customer came back, so the first
 * answer failed. The run that produced that answer is still in the staff memory (storage.ts) with
 * what its tools returned, and the eval judges already know how to grade such a run. What nobody
 * does is connect the two at the moment the reopen happens.
 *
 * WHAT DECIDES. Not the model. The judges (evaluation/judges.ts) answer four yes/no questions and
 * this module turns those answers into exactly one `likelyCause` and one `suggestedNextTool`, in a
 * fixed order, so the same graded run always produces the same verdict. No model here, no I/O:
 * everything below is pure and unit-tested without a model or a database.
 *
 * THE ORDER MATTERS, and it is the order of trust:
 *
 *   1. fabricated      - a claim the tools never returned. Nothing else can be trusted on top of it.
 *   2. ungrounded      - claims unsupported by evidence AND nothing to cite. Not a bad fix: no fix.
 *   3. wrong-fix       - every claim holds, and there was a precedent or an article, and it failed.
 *   4. incomplete      - every claim holds, gave no next step, and had nothing to reuse.
 *
 * A run with no answer at all is its own cause: the customer got silence, not a wrong answer.
 */

/** One judged question, as the route reads it. `null` means the judge could not be asked. */
export interface JudgeVerdict {
  score: 0 | 1;
  reason: string;
}

/** The four judgements, in the order the route runs them. */
export interface Verdicts {
  hallucination: JudgeVerdict | null;
  grounding: JudgeVerdict | null;
  tone: JudgeVerdict | null;
  /** Null when no judge model is configured (ASSISTANT_JUDGE_MODEL=none). */
  citesSource: boolean | null;
}

/**
 * What the saved run did, as facts - not opinions. Every field is read off the stored messages.
 */
export interface RunFacts {
  /** True when the thread was found and it holds at least one assistant turn with words. */
  hasAnswer: boolean;
  /** The tools the run called, in order, with the `ticketflow_` prefix stripped. */
  toolNames: string[];
  /**
   * True when at least one tool RETURNED something (a tool result part exists), i.e. the judges can
   * say anything at all about grounding. A run whose tools all errored has no evidence to grade.
   */
  hasEvidence: boolean;
  /**
   * The problem the customer described, as the run's own first user turn worded it. Used by the
   * citation check; null when the thread has no user turn.
   */
  problem: string | null;
  /** The assistant's words, joined. Empty for a silent run. */
  answer: string;
}

/** The one next step, named as an MCP tool the staff agent can actually call. */
export type SuggestedNextTool =
  | 'search_proven_solutions'
  | 'search_knowledge'
  | 'next_best_action'
  | 'get_ticket';

export type LikelyCause = 'fabricated' | 'ungrounded' | 'wrong-fix' | 'incomplete' | 'no-answer';

export interface Finding {
  /** The judge or rule that produced it, for a reader who wants to check. */
  source: 'hallucination-judge' | 'grounding-judge' | 'tone-judge' | 'citation' | 'answer';
  /** One sentence a person can act on. No ticket text, no ids. */
  detail: string;
}

export interface Postmortem {
  likelyCause: LikelyCause;
  /** One ranked next step, always a read tool. */
  suggestedNextTool: SuggestedNextTool;
  /** One line the staff agent reads out. */
  headline: string;
  /** Every finding the decision rests on, in the order they were established. */
  originalAnswerFindings: Finding[];
  /** True when no judge could be asked at all: the verdict then rests on rules only. */
  rulesOnly: boolean;
}

/**
 * The tools whose result is a reusable ANSWER: a precedent, or a knowledge article. Reading the
 * ticket itself is not an answer - it is the problem restated - so get_ticket deliberately does not
 * count here; a run that only read the ticket and answered has nothing to have been "wrong" about.
 */
export const REUSE_TOOLS = new Set(['search_proven_solutions', 'get_knowledge_article', 'search_knowledge']);

/** How much of the saved answer the judges read. One long thread cannot flood the prompt. */
export const MAX_ANSWER_CHARS = 4000;

/** The answer, clipped, for a judge prompt. */
export function clipAnswer(answer: string): string {
  const trimmed = answer.trim();
  return trimmed.length > MAX_ANSWER_CHARS ? `${trimmed.slice(0, MAX_ANSWER_CHARS)}...` : trimmed;
}

/** True when the run called something that could have held a real fix. */
export function usedAReusableSource(toolNames: string[]): boolean {
  return toolNames.some((name) => REUSE_TOOLS.has(name));
}

/**
 * The verdict itself. Pure: same facts + same judgements = same postmortem, always.
 *
 * `verdicts` may be all null (no judge model, or every judge unreadable); the rules still decide,
 * and `rulesOnly` says so, so a reader never mistakes "the judge could not be asked" for "passed".
 */
export function decidePostmortem(facts: RunFacts, verdicts: Verdicts): Postmortem {
  const findings: Finding[] = [];
  const rulesOnly =
    verdicts.hallucination === null && verdicts.grounding === null && verdicts.tone === null;

  // A silent run: the customer got nothing, which is its own failure and needs no judge.
  if (!facts.hasAnswer) {
    return {
      likelyCause: 'no-answer',
      suggestedNextTool: 'next_best_action',
      headline:
        'The saved run answered in no words, so the customer was reopened on silence. Start from next_best_action.',
      originalAnswerFindings: [
        { source: 'answer', detail: 'The saved run has no assistant answer to grade.' },
      ],
      rulesOnly,
    };
  }

  // 1. A fabricated claim outranks everything: nothing built on it can be trusted.
  if (verdicts.hallucination?.score === 0) {
    findings.push({ source: 'hallucination-judge', detail: verdicts.hallucination.reason });
    return {
      likelyCause: 'fabricated',
      suggestedNextTool: 'search_proven_solutions',
      headline:
        'The first answer stated something the tools never returned. Rebuild it from a proven fix before replying.',
      originalAnswerFindings: findings,
      rulesOnly,
    };
  }
  if (verdicts.hallucination?.score === 1) {
    findings.push({ source: 'hallucination-judge', detail: verdicts.hallucination.reason });
  }

  const cited = verdicts.citesSource;
  const evidence = facts.hasEvidence;

  // 2. Ungrounded: claims with no support, and nothing to point at either.
  if (verdicts.grounding?.score === 0 && cited === false) {
    findings.push({ source: 'grounding-judge', detail: verdicts.grounding.reason });
    findings.push({
      source: 'citation',
      detail: 'The answer named no ticket number or article title either.',
    });
    return {
      likelyCause: 'ungrounded',
      suggestedNextTool: 'search_proven_solutions',
      headline:
        'The first answer rested on nothing the tools returned and cited nothing. Ground the next reply in a precedent or an article.',
      originalAnswerFindings: findings,
      rulesOnly,
    };
  }
  if (verdicts.grounding?.score === 1) {
    findings.push({ source: 'grounding-judge', detail: verdicts.grounding.reason });
  } else if (!evidence) {
    findings.push({
      source: 'answer',
      detail: 'No tool returned anything on that run, so grounding could not be graded.',
    });
  }

  // 3. Wrong fix: the answer held up, it reused a real source, and the customer still came back.
  //    This is the expensive case, and the only one where "try a different precedent" is the advice.
  if (usedAReusableSource(facts.toolNames) && evidence) {
    findings.push({
      source: 'answer',
      detail: `The run reused ${[...new Set(facts.toolNames.filter((n) => REUSE_TOOLS.has(n)))].join(', ')} and the customer still reopened.`,
    });
    return {
      likelyCause: 'wrong-fix',
      suggestedNextTool: 'search_proven_solutions',
      headline:
        'The fix itself did not work: the answer was grounded in a real source and the customer still came back. Try a different precedent, or escalate.',
      originalAnswerFindings: findings,
      rulesOnly,
    };
  }

  // 4. Incomplete: honest words, but nothing to reuse and no next step anywhere.
  findings.push({
    source: 'answer',
    detail: 'The run reused no precedent and no article.',
  });
  return {
    likelyCause: 'incomplete',
    suggestedNextTool: 'search_knowledge',
    headline:
      'The answer was honest but incomplete: no precedent or article was used. Search the knowledge base for a real write-up, or open it with next_best_action.',
    originalAnswerFindings: findings,
    rulesOnly,
  };
}

/**
 * The one text field the app shows under the analysis. States the limits, so a person never reads
 * the verdict as a fact about what happened in the customer's head.
 */
export function postmortemNote(pm: Postmortem): string {
  const limit = pm.rulesOnly
    ? 'No judge model was available, so this rests on rules alone.'
    : 'Judged from the saved run only; the customer’s reason for reopening is not known.';
  return `${limit} Read-only: nothing was changed.`;
}
