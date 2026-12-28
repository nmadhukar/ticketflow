/**
 * The Replay Lab CI Gate: pure gate rules, the diff-file reader and the CLI argument parser.
 *
 * Everything here runs without a model, a database or the app's eval harness: the gate has to be
 * provable in a pull request pipeline, where none of those may be reachable.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join as joinPath } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffReplays } from '../src/mastra/evaluation/replay-diff.ts';
import {
  evaluateGate,
  renderGateMarkdown,
  gateJson,
  comparableCount,
  GATE_EXIT_CODES,
} from '../src/mastra/evaluation/replay-gate.ts';
import { parseGateArgs, readDiffFile, runGate } from '../src/mastra/evaluation/replay-gate-cli.ts';
import { REPLAY_GATE_FIXTURE, REPLAY_GATE_FIXTURE_SMOKE } from '../src/mastra/evaluation/replay-gate-fixture.ts';

const side = (checks) => ({
  answer: 'x',
  toolNames: ['get_ticket'],
  checks: { hallucination: 1, grounding: 1, tone: 1, rules: 1, ...checks },
});
const item = (threadId, saved, candidate) => ({
  threadId,
  prompt: 'p',
  saved: side(saved),
  candidate: side(candidate),
});

describe('the Replay Lab CI Gate decision', () => {
  test('a strict improvement is GO and passes with exit 0', () => {
    const diff = diffReplays([item('a', { hallucination: 0 }, { hallucination: 1 })]);
    const gate = evaluateGate(diff);
    assert.equal(gate.verdict, 'GO');
    assert.equal(gate.pass, true);
    assert.equal(gate.exitCode, GATE_EXIT_CODES.pass);
    assert.match(gate.reason, /GO: 1 improved, 0 regressed/);
  });

  test('a regression is NO-GO and blocks with exit 1', () => {
    const diff = diffReplays([item('a', {}, { tone: 0 })]);
    const gate = evaluateGate(diff, { minComparable: 0 });
    assert.equal(gate.verdict, 'NO-GO');
    assert.equal(gate.pass, false);
    assert.equal(gate.exitCode, GATE_EXIT_CODES.blocked);
  });

  test('a trade-off is MIXED and blocks unless a human opts in', () => {
    const diff = diffReplays([item('a', { hallucination: 0 }, { hallucination: 1 }), item('b', {}, { tone: 0 })]);
    const blocked = evaluateGate(diff);
    assert.equal(blocked.verdict, 'MIXED');
    assert.equal(blocked.pass, false);
    assert.equal(blocked.exitCode, GATE_EXIT_CODES.blocked);

    // Even when MIXED is allowed, the regression bound still applies (default 0).
    const allowed = evaluateGate(diff, { allow: ['GO', 'MIXED'] });
    assert.equal(allowed.pass, false, 'MIXED with a regression is still blocked by maxRegressed');
    const bounded = evaluateGate(diff, { allow: ['GO', 'MIXED'], maxRegressed: 1 });
    assert.equal(bounded.pass, true);
  });

  test('an empty or all-quiet replay is NO-SIGNAL and never a silent green', () => {
    for (const diff of [diffReplays([]), diffReplays([item('a', {}, {})])]) {
      const gate = evaluateGate(diff);
      assert.equal(gate.verdict, 'NO-SIGNAL');
      assert.equal(gate.pass, false);
      assert.equal(gate.exitCode, GATE_EXIT_CODES.noSignal);
    }
  });

  test('a replay with no comparable checks is NO-SIGNAL, not a GO', () => {
    // Every check skipped on both sides: no evidence either way.
    const skips = { hallucination: null, grounding: null, tone: null, rules: null };
    const diff = diffReplays([item('a', skips, skips)]);
    assert.equal(comparableCount(diff), 0);
    const gate = evaluateGate(diff);
    assert.equal(gate.verdict, 'NO-SIGNAL');
    assert.equal(gate.pass, false);
    assert.equal(gate.exitCode, GATE_EXIT_CODES.noSignal);
  });

  test('minComparable insists on enough compared threads', () => {
    const diff = diffReplays([item('a', { hallucination: 0 }, { hallucination: 1 })]);
    const strict = evaluateGate(diff, { minComparable: 3 });
    assert.equal(strict.pass, false);
    assert.equal(strict.exitCode, GATE_EXIT_CODES.noSignal);
    assert.match(strict.reason, /comparable/);
  });
});

describe('the gate report', () => {
  test('markdown names the verdict, the counts and the regressions, and leaks no answer text', () => {
    const diff = diffReplays([item('t-regressed', {}, { grounding: 0 }), item('t-improved', { tone: 0 }, { tone: 1 })]);
    const gate = evaluateGate(diff);
    const md = renderGateMarkdown(gate, { candidateLabel: 'openai/gpt-4o-mini', runUrl: 'https://example.test/run/1' });
    assert.match(md, /## Replay Lab CI Gate: MIXED/);
    assert.match(md, /\*\*BLOCKED\*\*/);
    assert.match(md, /openai\/gpt-4o-mini/);
    assert.match(md, /t-regressed/);
    assert.match(md, /grounding/);
    assert.match(md, /https:\/\/example\.test\/run\/1/);
    // The fixture answers are never in the report: only ids, counts and check names.
    assert.equal(md.includes('Invoice'), false);
  });

  test('the JSON report keeps the gate decision and the bounded diff, no verdict rows', () => {
    const diff = diffReplays([item('a', { hallucination: 0 }, { hallucination: 1 })]);
    const payload = gateJson(evaluateGate(diff));
    assert.equal(payload.gate.verdict, 'GO');
    assert.equal(payload.gate.pass, true);
    assert.equal(payload.diff.improved, 1);
    assert.equal('verdicts' in payload.diff, false, 'per-thread rows stay out of the CI summary');
  });

  test('all other regressions are listed even when topRegressions is capped at 3', () => {
    const diff = diffReplays([
      item('r1', {}, { tone: 0 }),
      item('r2', {}, { tone: 0 }),
      item('r3', {}, { tone: 0 }),
      item('r4', {}, { tone: 0 }),
    ]);
    const gate = evaluateGate(diff);
    assert.equal(gate.diff.topRegressions.length, 3);
    assert.match(renderGateMarkdown(gate), /Other regressions: r4/);
  });
});

describe('the CI command surface', () => {
  test('the diff file reader accepts a gate JSON report and the plain workflow diff', () => {
    const dir = mkdtempSync(join(tmpdir(), 'replay-gate-'));
    const diff = diffReplays([item('a', {}, { tone: 0 })]);
    const gate = evaluateGate(diff, { minComparable: 0 });
    const path = join(dir, 'gate.json');
    writeFileSync(path, JSON.stringify(gateJson(gate)));
    const fromGate = readDiffFile(path);
    assert.equal(fromGate.regressed, 1);
    assert.equal(fromGate.total, 1);
    assert.equal(evaluateGate(fromGate, { minComparable: 0 }).verdict, 'NO-GO');

    // The workflow's own output is the same shape with the verdict string added.
    const workflowPath = join(dir, 'workflow.json');
    writeFileSync(workflowPath, JSON.stringify({ ...diff, verdict: 'NO-GO: ...' }));
    const fromWorkflow = readDiffFile(workflowPath);
    assert.equal(fromWorkflow.regressed, 1);
  });

  test('a diff file that is not a ReplayDiff is refused with a clear message', () => {
    const dir = mkdtempSync(join(tmpdir(), 'replay-gate-'));
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ hello: 'world' }));
    assert.throws(() => readDiffFile(bad), /not a ReplayDiff/);
    assert.throws(() => readDiffFile(join(dir, 'missing.json')), /not found/);
    const notJson = join(dir, 'not-json.json');
    writeFileSync(notJson, 'not json at all');
    assert.throws(() => readDiffFile(notJson), /not valid JSON/);
  });

  test('a verdicts[] row that is not a ReplayVerdict is refused, naming the row', () => {
    const dir = mkdtempSync(join(tmpdir(), 'replay-gate-'));
    const path = join(dir, 'bad-row.json');
    writeFileSync(path, JSON.stringify({ total: 1, improved: 1, regressed: 0, savedAvg: 3, candidateAvg: 4, verdicts: [{ threadId: 't1' }] }));
    assert.throws(() => readDiffFile(path), /verdicts\[0\] is not a ReplayVerdict/);
  });

  test('the committed replay-diff fixtures are valid and decide GO / MIXED / NO-SIGNAL', () => {
    // The Level 2 verification flow in docs/DEMO-replay-gate.md runs gate:diff against these
    // files; they must stay in sync with readDiffFile() and the gate's exit codes.
    const here = dirname(fileURLToPath(import.meta.url));
    const fixture = (name) => joinPath(here, 'fixtures', 'replay-diff', name);
    const go = evaluateGate(readDiffFile(fixture('go.json')));
    assert.equal(go.verdict, 'GO');
    assert.equal(go.exitCode, 0);
    assert.equal(go.pass, true);
    const mixed = evaluateGate(readDiffFile(fixture('mixed.json')));
    assert.equal(mixed.verdict, 'MIXED');
    assert.equal(mixed.exitCode, 1);
    assert.equal(mixed.pass, false);
    const empty = evaluateGate(readDiffFile(fixture('empty.json')));
    assert.equal(empty.verdict, 'NO-SIGNAL');
    assert.equal(empty.exitCode, 3);
    assert.equal(empty.pass, false);
  });

  test('a Windows-written UTF-8 BOM diff still parses', () => {
    const dir = mkdtempSync(join(tmpdir(), 'replay-gate-'));
    const bom = join(dir, 'bom.json');
    const diff = diffReplays([item('a', { hallucination: 0 }, { hallucination: 1 })]);
    writeFileSync(bom, '\uFEFF' + JSON.stringify(diff));
    assert.equal(readDiffFile(bom).improved, 1);
  });

  test('runGate returns the exit code the CI step reads, and writes --out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'replay-gate-'));
    const diffPath = join(dir, 'diff.json');
    writeFileSync(diffPath, JSON.stringify(diffReplays([item('a', {}, { tone: 0 })])));
    const outPath = join(dir, 'out.json');
    const args = { ...parseGateArgs(['--diff=' + diffPath, '--out=' + outPath, '--label=cheaper model']), minComparable: 0 };
    const { result, markdown, report } = await runGate(args);
    assert.equal(result.verdict, 'NO-GO');
    assert.equal(result.exitCode, 1);
    assert.match(markdown, /cheaper model/);
    assert.equal(report.gate.verdict, 'NO-GO');
    assert.equal(JSON.parse(readFileSync(outPath, 'utf8')).gate.pass, false);
  });

  test('flags parse with safe defaults and reject bad values instead of guessing', () => {
    const defaults = parseGateArgs([]);
    assert.equal(defaults.fixture, false);
    assert.equal(defaults.agent, 'ticket-assistant');
    assert.deepEqual(defaults.allow, ['GO']);
    assert.equal(defaults.maxRegressed, 0);
    assert.equal(defaults.minComparable, 1);
    assert.equal(defaults.limit, 5);

    const args = parseGateArgs([
      '--fixture',
      '--agent=support-assistant',
      '--model=openai/gpt-4o-mini',
      '--addendum=Always cite the article.',
      '--limit=8',
      '--allow=GO,MIXED',
      '--max-regressed=1',
      '--min-comparable=2',
      '--out=gate.json',
      '--label=cheaper model',
    ]);
    assert.equal(args.fixture, true);
    assert.equal(args.agent, 'support-assistant');
    assert.equal(args.model, 'openai/gpt-4o-mini');
    assert.equal(args.addendum, 'Always cite the article.');
    assert.equal(args.limit, 8);
    assert.deepEqual(args.allow, ['GO', 'MIXED']);
    assert.equal(args.maxRegressed, 1);
    assert.equal(args.minComparable, 2);
    assert.equal(args.outPath, 'gate.json');
    assert.equal(args.candidateLabel, 'cheaper model');

    assert.throws(() => parseGateArgs(['--agent=unknown']), /--agent/);
    assert.throws(() => parseGateArgs(['--limit=99']), /--limit/);
    assert.throws(() => parseGateArgs(['--allow=NOPE']), /--allow/);
    assert.throws(() => parseGateArgs(['--max-regressed=-1']), /--max-regressed/);
    assert.throws(() => parseGateArgs(['--model']), /needs a value/);
    assert.throws(() => parseGateArgs(['--bogus=1']), /unknown flag/);
  });

  test('the offline fixture has the replay corpus shape and unique thread ids', () => {
    assert.ok(REPLAY_GATE_FIXTURE.length >= 3);
    const ids = new Set(REPLAY_GATE_FIXTURE.map((entry) => entry.threadId));
    assert.equal(ids.size, REPLAY_GATE_FIXTURE.length);
    for (const entry of REPLAY_GATE_FIXTURE) {
      assert.ok(entry.prompt.length > 0);
      assert.ok(entry.savedAnswer.length > 0);
      assert.ok(Array.isArray(entry.savedToolNames));
      assert.ok(entry.savedEvidence.length > 0);
    }
    assert.equal(REPLAY_GATE_FIXTURE_SMOKE.length, 2);
  });
});
