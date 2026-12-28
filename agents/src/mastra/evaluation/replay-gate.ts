/**
 * Replay Lab CI Gate: turn a Replay Lab diff into a machine-readable GO / NO-GO verdict for CI.
 *
 * WHY. The Replay Lab compares a candidate agent (a new model, a new prompt/instruction, a new tool
 * surface) against the saved runs it would replace. A manager reads the verdict in Studio before
 * shipping. The same decision belongs in the pull request pipeline: a prompt or model change is not
 * merged when its replay says the candidate dropped a check, and an all-quiet replay is never a
 * silent green either.
 *
 * PURE. Everything here is deterministic: no model, no storage, no I/O. `replay-diff.ts` decides
 * wins/losses; this module adds what a CI gate needs on top of that decision:
 *
 *   - a pass/fail verdict (GO only for a strict win, NO-SIGNAL is never a pass by default),
 *   - a process exit code (0 pass, 1 blocked, 3 no signal / not run),
 *   - a markdown report a PR comment can carry.
 *
 * The honesty rule matches `replay-diff.ts`: a check skipped on either side is never a loss, and a
 * candidate that buys a gain with a loss is MIXED (a human decides), never GO.
 */
import { decisionOf, type ReplayDiff, type ReplayVerdict } from './replay-diff.ts';

/** What the gate concluded. Kept separate from the diff's raw decision so CI does not parse strings. */
export type GateVerdict = 'GO' | 'NO-GO' | 'MIXED' | 'NO-SIGNAL';

/** The decisions that may pass a gate. The default is the strict replay rule (GO only). */
export const GATE_ALLOWED_PASS: readonly GateVerdict[] = ['GO'];

/** Exit codes: 0 pass, 1 blocked (NO-GO/MIXED), 3 no signal (nothing replayed / no evidence). */
export const GATE_EXIT_CODES = { pass: 0, blocked: 1, noSignal: 3 } as const;

export interface GateOptions {
  /** Decisions that pass. Default: ['GO'] - MIXED always needs a human. */
  allow?: readonly GateVerdict[];
  /** Maximum allowed regressed threads. Default: 0. */
  maxRegressed?: number;
  /** Minimum comparable threads (checks judged on both sides). Default: 1. */
  minComparable?: number;
}

export interface GateResult {
  verdict: GateVerdict;
  /** True only when the verdict is in the allow-list and the bounds are met. */
  pass: boolean;
  /** A one-line machine reason; never contains prompt/answer text. */
  reason: string;
  exitCode: number;
  diff: ReplayDiff;
  allow: GateVerdict[];
  maxRegressed: number;
  minComparable: number;
  comparable: number;
}

/** One check as shown in the report: the last side that judged it, or null if skipped. */
function checkSummary(diff: ReplayDiff): { saved: number | null; candidate: number | null; compared: number } {
  // ReplayDiff intentionally only carries per-thread verdicts; recompute side totals from them is
  // not possible (only pass counts per side are kept), so the table reports the pass totals.
  let saved = 0;
  let candidate = 0;
  let comparableThreads = 0;
  for (const verdict of diff.verdicts) {
    if (verdict.compared > 0) {
      comparableThreads += 1;
      saved += verdict.savedPassed;
      candidate += verdict.candidatePassed;
    }
  }
  return { saved: comparableThreads ? saved : null, candidate: comparableThreads ? candidate : null, compared: comparableThreads };
}

/** Comparable threads: at least one check judged on both sides. */
export function comparableCount(diff: ReplayDiff): number {
  return diff.verdicts.reduce((total, verdict) => total + (verdict.compared > 0 ? 1 : 0), 0);
}

/**
 * Decide whether the diff passes the gate. Pure. `allow` defaults to GO only; MIXED is a block so a
 * trade-off is never merged automatically, and NO-SIGNAL is a block unless a caller opts in (which
 * would make an empty run green, so it is deliberately not the default).
 */
export function evaluateGate(diff: ReplayDiff, options: GateOptions = {}): GateResult {
  const allow = [...(options.allow ?? GATE_ALLOWED_PASS)];
  const maxRegressed = Math.max(0, Math.trunc(options.maxRegressed ?? 0));
  const minComparable = Math.max(0, Math.trunc(options.minComparable ?? 1));
  const comparable = comparableCount(diff);

  // The classification is replay-diff.ts's own rule: the gate never re-words a MIXED trade-off
  // into a GO, and it cannot disagree with what Studio shows a manager.
  const verdict: GateVerdict = decisionOf(diff);
  const allowed = allow.includes(verdict);
  const regressionBound = diff.regressed <= maxRegressed;
  const evidenceBound = comparable >= minComparable;
  const pass = allowed && regressionBound && evidenceBound;

  let reason: string;
  if (verdict === 'NO-SIGNAL') {
    reason =
      diff.total === 0
        ? 'No conversations were replayed: nothing was compared, so this is not a pass.'
        : `No comparable evidence (${comparable} comparable thread(s)); a replay without graded checks cannot pass.`;
  } else if (verdict === 'MIXED') {
    reason = `MIXED: ${diff.improved} improved and ${diff.regressed} regressed - a trade-off needs a human decision.`;
  } else if (!regressionBound) {
    reason = `NO-GO: ${diff.regressed} thread(s) regressed (max allowed ${maxRegressed}).`;
  } else if (!evidenceBound) {
    reason = `Below the gate bounds: ${comparable} comparable thread(s), minimum ${minComparable}.`;
  } else if (!allowed) {
    reason = `${verdict} is not in the allowed decisions (${allow.join(', ')}).`;
  } else {
    reason = `GO: ${diff.improved} improved, ${diff.regressed} regressed, average checks passed ${diff.savedAvg} -> ${diff.candidateAvg}.`;
  }

  const exitCode = pass
    ? GATE_EXIT_CODES.pass
    : verdict === 'NO-SIGNAL' || !evidenceBound
      ? GATE_EXIT_CODES.noSignal
      : GATE_EXIT_CODES.blocked;

  return {
    verdict,
    pass,
    reason,
    exitCode,
    diff,
    allow,
    maxRegressed,
    minComparable,
    comparable,
  };
}

/** A tiny helper so report rows can name the checks that moved in a stable order. */
function movement(v: ReplayVerdict): string {
  const parts: string[] = [];
  if (v.broke.length) parts.push(`- ${v.broke.join(', ')}`);
  if (v.fixed.length) parts.push(`+ ${v.fixed.join(', ')}`);
  return parts.join(' ');
}

/** Markdown report for a PR comment / CI summary. Deterministic, bounded (top 3 each side). */
export function renderGateMarkdown(result: GateResult, meta: { candidateLabel?: string; runUrl?: string } = {}): string {
  const { diff } = result;
  const label = meta.candidateLabel?.trim() || 'candidate';
  const lines: string[] = [];
  lines.push(`## Replay Lab CI Gate: ${result.verdict}`);
  lines.push('');
  lines.push(result.pass ? '**PASS** - safe to ship.' : '**BLOCKED** - do not ship.');
  lines.push('');
  lines.push(`- **Candidate:** ${label}`);
  lines.push(`- **Reason:** ${result.reason}`);
  lines.push(`- **Threads:** ${diff.total} total, ${diff.improved} improved, ${diff.regressed} regressed, ${diff.unchanged} unchanged (${result.comparable} comparable)`);
  lines.push(`- **Average checks passed:** ${diff.savedAvg} -> ${diff.candidateAvg} (net ${diff.netChange >= 0 ? '+' : ''}${diff.netChange})`);
  lines.push(`- **Allowed decisions:** ${result.allow.join(', ')}; max regressed ${result.maxRegressed}`);
  if (meta.runUrl) lines.push(`- **Run:** ${meta.runUrl}`);
  lines.push('');

  const table = (title: string, rows: ReplayVerdict[]) => {
    if (rows.length === 0) return;
    lines.push(`### ${title}`);
    lines.push('');
    lines.push('| Thread | Outcome | Saved passed | Candidate passed | Changes |');
    lines.push('|---|---|---:|---:|---|');
    for (const row of rows) {
      lines.push(`| ${row.threadId} | ${row.outcome} | ${row.savedPassed} | ${row.candidatePassed} | ${movement(row) || '-'} |`);
    }
    lines.push('');
  };
  table('Top regressions', diff.topRegressions);
  table('Top improvements', diff.topImprovements);

  // Every remaining regression is still listed so a blocked gate never hides one.
  const listed = new Set([...diff.topRegressions, ...diff.topImprovements].map((v) => v.threadId));
  const hiddenRegressions = diff.verdicts.filter((v) => v.outcome === 'regressed' && !listed.has(v.threadId));
  if (hiddenRegressions.length > 0) {
    lines.push(`Other regressions: ${hiddenRegressions.map((v) => `${v.threadId} (${v.broke.join(', ')})`).join('; ')}`);
    lines.push('');
  }

  const cs = checkSummary(diff);
  if (cs.saved !== null && cs.candidate !== null) {
    lines.push(`Across ${cs.compared} comparable thread(s): saved passed ${cs.saved}, candidate passed ${cs.candidate}.`);
    lines.push('');
  }
  lines.push('_Generated by the Replay Lab CI Gate. No ticket was read or written by this report._');
  return `${lines.join('\n')}\n`;
}

/** JSON report shape for the CLI: exact diff + gate decision, bounded to what CI needs. */
export interface GateJsonReport {
  gate: {
    verdict: GateVerdict;
    pass: boolean;
    reason: string;
    exitCode: number;
    allow: GateVerdict[];
    maxRegressed: number;
    minComparable: number;
    comparable: number;
  };
  diff: {
    total: number;
    improved: number;
    regressed: number;
    unchanged: number;
    savedAvg: number;
    candidateAvg: number;
    netChange: number;
    summary: string;
    topRegressions: ReplayVerdict[];
    topImprovements: ReplayVerdict[];
  };
}

export function gateJson(result: GateResult): GateJsonReport {
  return {
    gate: {
      verdict: result.verdict,
      pass: result.pass,
      reason: result.reason,
      exitCode: result.exitCode,
      allow: result.allow,
      maxRegressed: result.maxRegressed,
      minComparable: result.minComparable,
      comparable: result.comparable,
    },
    diff: {
      total: result.diff.total,
      improved: result.diff.improved,
      regressed: result.diff.regressed,
      unchanged: result.diff.unchanged,
      savedAvg: result.diff.savedAvg,
      candidateAvg: result.diff.candidateAvg,
      netChange: result.diff.netChange,
      summary: result.diff.summary,
      topRegressions: result.diff.topRegressions,
      topImprovements: result.diff.topImprovements,
    },
  };
}
