/**
 * The Replay Lab's DIFF: what changed between the run that was saved and the run a candidate
 * agent would produce today.
 *
 * WHY PURE. Everything here is a function of numbers and strings already decided by the judges and
 * rule scorers (evaluation/judges.ts, datasets/scorers.ts). No model, no storage, no I/O: the same
 * two graded runs always produce the same verdict, which is exactly what a manager comparing two
 * candidates needs to trust. It also makes the whole comparison unit-testable without a database.
 *
 * WHAT A "WIN" IS. Not a fuzzy score: per thread, the candidate is a WIN when it passes strictly
 * more checks than the saved run, a LOSS when it passes strictly fewer, and UNCHANGED otherwise.
 * A check is one of the four judges plus the deterministic rules, each 1 (met) or 0 (not met).
 * Missing verdicts (a judge that could not be asked) are skipped on BOTH sides, never counted as a
 * loss, so an unavailable judge can never turn a good change into a regression.
 *
 * WHAT IT REPORTS. Totals, the net change, and the top regressions and improvements with the
 * thread that caused them so a manager can open the exact conversation in Studio's Traces.
 */

/** The four checks every graded run carries, in a fixed order. */
export const REPLAY_CHECKS = ['hallucination', 'grounding', 'tone', 'rules'] as const;
export type ReplayCheck = (typeof REPLAY_CHECKS)[number];

/** One check's outcome: 1 met, 0 not met, null = not judged (skipped on both sides). */
export type CheckScore = 0 | 1 | null;

/** One thread's grades, for the saved run and for the candidate's replay. */
export interface GradedSide {
  answer: string;
  toolNames: string[];
  checks: Record<ReplayCheck, CheckScore>;
}

export interface ReplayItem {
  /** The saved thread's id (the browser id, without the u:<user>: prefix). */
  threadId: string;
  /** The user's first message, clipped for the list. */
  prompt: string;
  /** The saved run that answered, graded now. */
  saved: GradedSide;
  /** The candidate agent's answer, graded with the same checks. */
  candidate: GradedSide;
}

/** One thread's verdict, plus the checks that moved. */
export interface ReplayVerdict {
  threadId: string;
  outcome: 'improved' | 'regressed' | 'unchanged';
  /** Checks that went 0 -> 1. */
  fixed: ReplayCheck[];
  /** Checks that went 1 -> 0. */
  broke: ReplayCheck[];
  savedPassed: number;
  candidatePassed: number;
  compared: number;
}

export interface ReplayDiff {
  total: number;
  improved: number;
  regressed: number;
  unchanged: number;
  /** Average checks passed per thread, saved vs candidate (comparable threads only). */
  savedAvg: number;
  candidateAvg: number;
  /** Candidate minus saved average. Positive is better. */
  netChange: number;
  /** The regressed items, most checks lost first (at most 3). */
  topRegressions: ReplayVerdict[];
  /** The improved items, most checks gained first (at most 3). */
  topImprovements: ReplayVerdict[];
  /** Every item's verdict, in input order. */
  verdicts: ReplayVerdict[];
  /** One-paragraph summary a manager can read without opening a table. */
  summary: string;
}

/** Checks compared for one thread: those that were judged on BOTH sides. */
export function comparedChecks(saved: GradedSide, candidate: GradedSide): ReplayCheck[] {
  return REPLAY_CHECKS.filter((check) => saved.checks[check] !== null && candidate.checks[check] !== null);
}

/** One thread's verdict from its two graded sides. Pure. */
export function verdictOf(item: ReplayItem): ReplayVerdict {
  const compared = comparedChecks(item.saved, item.candidate);
  const fixed = compared.filter((check) => item.saved.checks[check] === 0 && item.candidate.checks[check] === 1);
  const broke = compared.filter((check) => item.saved.checks[check] === 1 && item.candidate.checks[check] === 0);
  const savedPassed = compared.filter((check) => item.saved.checks[check] === 1).length;
  const candidatePassed = compared.filter((check) => item.candidate.checks[check] === 1).length;
  const outcome: ReplayVerdict['outcome'] =
    candidatePassed > savedPassed ? 'improved' : candidatePassed < savedPassed ? 'regressed' : 'unchanged';
  return {
    threadId: item.threadId,
    outcome,
    fixed,
    broke,
    savedPassed,
    candidatePassed,
    compared: compared.length,
  };
}

/** The whole lab's comparison. Pure: same items in, same diff out. */
export function diffReplays(items: ReplayItem[]): ReplayDiff {
  const verdicts = items.map(verdictOf);
  const improved = verdicts.filter((v) => v.outcome === 'improved');
  const regressed = verdicts.filter((v) => v.outcome === 'regressed');
  const unchanged = verdicts.filter((v) => v.outcome === 'unchanged');

  const byGain = (a: ReplayVerdict, b: ReplayVerdict) => b.candidatePassed - b.savedPassed - (a.candidatePassed - a.savedPassed);
  const byLoss = (a: ReplayVerdict, b: ReplayVerdict) => b.savedPassed - b.candidatePassed - (a.savedPassed - a.candidatePassed);

  const comparable = verdicts.filter((v) => v.compared > 0);
  const savedAvg = comparable.length
    ? comparable.reduce((total, v) => total + v.savedPassed, 0) / comparable.length
    : 0;
  const candidateAvg = comparable.length
    ? comparable.reduce((total, v) => total + v.candidatePassed, 0) / comparable.length
    : 0;
  const netChange = candidateAvg - savedAvg;

  const rounded = (value: number) => Math.round(value * 100) / 100;
  const summary =
    items.length === 0
      ? 'No saved conversations were replayed: nothing to compare.'
      : `Replayed ${items.length} saved conversation(s): ${improved.length} improved, ${regressed.length} regressed, ` +
        `${unchanged.length} unchanged. Average checks passed ${rounded(savedAvg)} -> ${rounded(candidateAvg)} ` +
        `(${netChange >= 0 ? '+' : ''}${rounded(netChange)}).`;

  return {
    total: items.length,
    improved: improved.length,
    regressed: regressed.length,
    unchanged: unchanged.length,
    savedAvg: rounded(savedAvg),
    candidateAvg: rounded(candidateAvg),
    netChange: rounded(netChange),
    topRegressions: [...regressed].sort(byLoss).slice(0, 3),
    topImprovements: [...improved].sort(byGain).slice(0, 3),
    verdicts,
    summary,
  };
}

/**
 * Should this candidate be offered to a manager as a GO? Only when it improves at least one
 * thread, regresses none, and no thread passes FEWER checks. A candidate that trades a loss for a
 * gain is "MIXED" - the manager decides, the summary never calls it a win.
 */
export function decisionOf(diff: ReplayDiff): 'GO' | 'NO-GO' | 'MIXED' | 'NO-SIGNAL' {
  if (diff.total === 0) return 'NO-SIGNAL';
  if (diff.regressed > 0 && diff.improved > 0) return 'MIXED';
  if (diff.regressed > 0) return 'NO-GO';
  if (diff.improved > 0) return 'GO';
  return 'NO-SIGNAL';
}
