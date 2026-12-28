/**
 * The Replay Lab CI Gate command.
 *
 *   node --experimental-strip-types --no-warnings --env-file=.env src/mastra/evaluation/replay-gate-cli.ts
 *   node ... replay-gate-cli.ts --fixture            # offline corpus, still replays a live candidate
 *   node ... replay-gate-cli.ts --diff=file.json     # grade an already-computed ReplayDiff (no model)
 *   node ... replay-gate-cli.ts --model=openai/gpt-4o-mini --limit=8 --agent=ticket-assistant
 *   node ... replay-gate-cli.ts --allow=GO,MIXED --max-regressed=1 --min-comparable=2
 *
 * The command has two halves:
 *
 *   1. Collect a ReplayDiff. Either from a saved Replay Lab workflow output (`--diff`), or by running
 *      the same pure diff over a real replay of the saved corpus (`--fixture` for the bounded offline
 *      corpus, otherwise the newest saved staff threads).
 *   2. Apply the gate rules (replay-gate.ts) and print a markdown report + JSON summary. Exit code 0
 *      is PASS, 1 is BLOCKED (a regression or MIXED trade-off), 3 is NO-SIGNAL (nothing comparable).
 *
 * The environment must name the candidate's model/key exactly as the sidecar does. Nothing here
 * writes a ticket: the replay runs read-only tools as the seeded eval account (replay-lab.ts).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { decisionOf, diffReplays, type ReplayDiff, type ReplayVerdict } from './replay-diff.ts';
import { evaluateGate, gateJson, renderGateMarkdown, GATE_EXIT_CODES, type GateResult } from './replay-gate.ts';
import { loadReplayCorpus, runReplayLab, DEFAULT_REPLAY_THREADS, MAX_REPLAY_THREADS } from './replay-lab.ts';
import { Memory } from '@mastra/memory';
import { PostgresStore } from '@mastra/pg';
import { staffMemory } from '../storage.ts';
import { STORAGE_SCHEMA } from '../config.ts';
import { REPLAY_GATE_FIXTURE, REPLAY_GATE_FIXTURE_SMOKE } from './replay-gate-fixture.ts';


/** CLI flags, parsed from argv (no dependency). Every flag has an explicit default. */
export interface GateCliArgs {
  diffPath?: string;
  outPath?: string;
  fixture: boolean;
  smoke: boolean;
  agent: 'ticket-assistant' | 'support-assistant';
  model?: string;
  addendum?: string;
  userId?: string;
  limit: number;
  allow: Array<'GO' | 'NO-GO' | 'MIXED' | 'NO-SIGNAL'>;
  maxRegressed: number;
  minComparable: number;
  candidateLabel?: string;
  help: boolean;
}

type ReplayItem = import('./replay-diff.ts').ReplayItem;

const AGENTS = new Set(['ticket-assistant', 'support-assistant']);
const VERDICTS = new Set(['GO', 'NO-GO', 'MIXED', 'NO-SIGNAL']);

/** Parse flags. A bad value is a clear error, not a silent fallback. Pure, exported for tests. */
export function parseGateArgs(argv: string[]): GateCliArgs {
  const args: GateCliArgs = {
    fixture: false,
    smoke: false,
    agent: 'ticket-assistant',
    limit: DEFAULT_REPLAY_THREADS,
    allow: ['GO'],
    maxRegressed: 0,
    minComparable: 1,
    help: false,
  };
  const value = (raw: string | undefined, flag: string): string => {
    if (raw === undefined || raw.startsWith('--')) throw new Error(`${flag} needs a value`);
    return raw;
  };
  for (const token of argv) {
    if (token === '--help' || token === '-h') args.help = true;
    else if (token === '--fixture') args.fixture = true;
    else if (token === '--smoke') args.smoke = true;
    else if (token.startsWith('--diff=')) args.diffPath = value(token.slice('--diff='.length), '--diff');
    else if (token.startsWith('--out=')) args.outPath = value(token.slice('--out='.length), '--out');
    else if (token.startsWith('--agent=')) {
      const agent = value(token.slice('--agent='.length), '--agent');
      if (!AGENTS.has(agent)) throw new Error(`--agent must be ticket-assistant or support-assistant, got "${agent}"`);
      args.agent = agent as GateCliArgs['agent'];
    } else if (token.startsWith('--model=')) args.model = value(token.slice('--model='.length), '--model');
    else if (token.startsWith('--addendum=')) args.addendum = value(token.slice('--addendum='.length), '--addendum');
    else if (token.startsWith('--user=')) args.userId = value(token.slice('--user='.length), '--user');
    else if (token.startsWith('--limit=')) {
      const n = Number(value(token.slice('--limit='.length), '--limit'));
      if (!Number.isInteger(n) || n < 1 || n > MAX_REPLAY_THREADS) throw new Error(`--limit must be 1-${MAX_REPLAY_THREADS}`);
      args.limit = n;
    } else if (token.startsWith('--allow=')) {
      const list = value(token.slice('--allow='.length), '--allow')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (list.length === 0 || list.some((v) => !VERDICTS.has(v))) throw new Error('--allow takes a comma list of GO, NO-GO, MIXED, NO-SIGNAL');
      args.allow = list as GateCliArgs['allow'];
    } else if (token.startsWith('--max-regressed=')) {
      const n = Number(value(token.slice('--max-regressed='.length), '--max-regressed'));
      if (!Number.isInteger(n) || n < 0) throw new Error('--max-regressed must be a non-negative integer');
      args.maxRegressed = n;
    } else if (token.startsWith('--min-comparable=')) {
      const n = Number(value(token.slice('--min-comparable='.length), '--min-comparable'));
      if (!Number.isInteger(n) || n < 0) throw new Error('--min-comparable must be a non-negative integer');
      args.minComparable = n;
    } else if (token.startsWith('--label=')) args.candidateLabel = value(token.slice('--label='.length), '--label');
    else if (
      ['--diff', '--out', '--agent', '--model', '--addendum', '--user', '--limit', '--allow', '--max-regressed', '--min-comparable', '--label'].includes(token)
    ) {
      throw new Error(`${token} needs a value`);
    } else if (token.startsWith('--')) throw new Error(`unknown flag ${token.split('=')[0]}`);
  }
  return args;
}

/** Read a ReplayDiff from a file: the JSON the workflow's `--out` writes, or the report's `diff` object. */
export function readDiffFile(path: string): ReplayDiff {
  if (!existsSync(path)) throw new Error(`diff file not found: ${path}`);
  // PowerShell's Set-Content can write a UTF-8 BOM; a diff saved from Windows must still parse.
  const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  let parsed: Partial<ReplayDiff> & { diff?: Partial<ReplayDiff> };
  try {
    parsed = JSON.parse(raw) as Partial<ReplayDiff> & { diff?: Partial<ReplayDiff> };
  } catch {
    throw new Error(`diff file is not valid JSON: ${path}`);
  }
  const candidate = parsed.diff ?? parsed;
  if (
    typeof candidate.total !== 'number' ||
    typeof candidate.improved !== 'number' ||
    typeof candidate.regressed !== 'number' ||
    typeof candidate.savedAvg !== 'number' ||
    typeof candidate.candidateAvg !== 'number'
  ) {
    throw new Error('diff file is not a ReplayDiff: expected total, improved, regressed, savedAvg and candidateAvg');
  }
  // A file may carry only the summary fields. Rebuild an empty verdicts list, enough for the gate,
  // but keep whatever the workflow stored.
  const verdicts = Array.isArray(candidate.verdicts) ? (candidate.verdicts as ReplayDiff['verdicts']) : [];
  // Each verdict row is what `comparableCount` reads (`compared`), and the report renders its
  // outcome/check lists. A row missing those is a broken diff, not a row to skip silently: fail
  // with the row index so the author fixes the fixture instead of reading a confusing NO-SIGNAL.
  verdicts.forEach((row, index) => {
    const v = row as Partial<ReplayVerdict>;
    if (
      typeof v.threadId !== 'string' ||
      typeof v.outcome !== 'string' ||
      !Array.isArray(v.fixed) ||
      !Array.isArray(v.broke) ||
      typeof v.savedPassed !== 'number' ||
      typeof v.candidatePassed !== 'number' ||
      typeof v.compared !== 'number'
    ) {
      throw new Error(
        `diff file verdicts[${index}] is not a ReplayVerdict: expected threadId, outcome, fixed[], broke[], savedPassed, candidatePassed and compared`,
      );
    }
  });
  const topRegressions = Array.isArray(candidate.topRegressions) ? candidate.topRegressions : [];
  const topImprovements = Array.isArray(candidate.topImprovements) ? candidate.topImprovements : [];
  return {
    total: candidate.total,
    improved: candidate.improved,
    regressed: candidate.regressed,
    unchanged: typeof candidate.unchanged === 'number' ? candidate.unchanged : 0,
    savedAvg: candidate.savedAvg,
    candidateAvg: candidate.candidateAvg,
    netChange: typeof candidate.netChange === 'number' ? candidate.netChange : candidate.candidateAvg - candidate.savedAvg,
    topRegressions,
    topImprovements,
    verdicts,
    summary: typeof candidate.summary === 'string' ? candidate.summary : '',
  };
}

/** Run the live Replay Lab (a real candidate model, read-only tools) over the chosen corpus. */
async function liveDiff(args: GateCliArgs): Promise<{ diff: ReplayDiff; corpus: number }> {
  let items: ReplayItem[];
  if (args.fixture) {
    const corpus = args.smoke ? REPLAY_GATE_FIXTURE_SMOKE : REPLAY_GATE_FIXTURE;
    items = await runReplayLab(corpus, candidateConfig(args), args.agent);
  } else {
    const corpus = await loadReplayCorpus(replayMemory(), args.userId, args.limit);
    if (corpus.length === 0) {
      console.warn('[replay-gate] no saved conversations found: run with --fixture for the offline corpus, or seed staff history.');
      return { diff: diffReplays([]), corpus: 0 };
    }
    items = await runReplayLab(corpus, candidateConfig(args), args.agent);
  }
  return { diff: diffReplays(items), corpus: items.length };
}

/** The store to read saved threads from. `staffMemory` is off unless staff history is on; a
 * deployment that only has MASTRA_DATABASE_URL can pass REPLAY_MEMORY=1 to build a small store. */
function replayMemory(): Memory | undefined {
  if (process.env.REPLAY_MEMORY !== '1') return staffMemory;
  const url = process.env.MASTRA_DATABASE_URL?.trim();
  if (!url) return undefined;
  return new Memory({
    storage: new PostgresStore({ id: 'ticketflow-replay-gate', connectionString: url, schemaName: STORAGE_SCHEMA, max: 2 }),
    options: { lastMessages: 20, generateTitle: false },
  });
}

function candidateConfig(args: GateCliArgs) {
  return {
    ...(args.addendum ? { instructionAddendum: args.addendum } : {}),
    ...(args.model ? { model: args.model } : {}),
  };
}

function printHelp(): void {
  console.log(
    [
      'Replay Lab CI Gate',
      '',
      'Usage: replay-gate-cli.ts [flags]',
      '  --fixture                   use the bounded offline corpus (still runs the candidate model)',
      '  --smoke                     with --fixture: first 2 items only',
      '  --diff=FILE                 grade an existing Replay Lab diff JSON (no model, no database)',
      '  --out=FILE                  write the JSON report to FILE',
      '  --agent=ID                  ticket-assistant (default) or support-assistant',
      '  --model=PROVIDER/MODEL      candidate model override (e.g. openai/gpt-4o-mini)',
      '  --addendum=TEXT             appended instruction text for the candidate',
      '  --user=ID                   read saved threads for this user (default: newest across all)',
      '  --limit=N                   saved threads to replay, 1-20 (default 5)',
      '  --allow=GO,MIXED            decisions that pass (default GO only)',
      '  --max-regressed=N           allowed regressed threads (default 0)',
      '  --min-comparable=N          minimum comparable threads (default 1)',
      '  --label=TEXT                candidate label in the report',
      '',
      'Exit: 0 PASS, 1 BLOCKED, 3 NO-SIGNAL',
    ].join('\n'),
  );
}

export type GateReport = ReturnType<typeof gateJson> & { decision: ReturnType<typeof decisionOf> };

export async function runGate(args: GateCliArgs): Promise<{ result: GateResult; markdown: string; report: GateReport }> {
  let diff: ReplayDiff;
  if (args.diffPath) {
    diff = readDiffFile(args.diffPath);
  } else {
    const live = await liveDiff(args);
    diff = live.diff;
  }

  const gate: GateResult = evaluateGate(diff, {
    allow: args.allow,
    maxRegressed: args.maxRegressed,
    minComparable: args.minComparable,
  });
  const label = args.candidateLabel || [args.model, args.addendum ? 'custom instructions' : ''].filter(Boolean).join(' + ') || 'current candidate';
  const markdown = renderGateMarkdown(gate, {
    candidateLabel: label,
    ...(process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? { runUrl: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` }
      : {}),
  });
  const report: GateReport = { ...gateJson(gate), decision: decisionOf(diff) };
  if (args.outPath) writeFileSync(args.outPath, JSON.stringify(report, null, 2));
  return { result: gate, markdown, report };
}

async function main(): Promise<void> {
  const args = parseGateArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  const { result, markdown, report } = await runGate(args);
  console.log(markdown);
  console.log(`REPLAY_GATE_RESULT=${JSON.stringify(report.gate)}`);
  process.exitCode = result.exitCode;
}

// Only run when invoked directly (the tests import the pure helpers above, and import this file
// without loading the sidecar's env-checking index).
const invokedDirectly = process.argv[1]?.replace(/\\/g, '/').endsWith('/src/mastra/evaluation/replay-gate-cli.ts');
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`replay-gate: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = GATE_EXIT_CODES.blocked;
  });
}
