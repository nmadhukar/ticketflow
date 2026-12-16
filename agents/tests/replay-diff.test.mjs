import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decisionOf, diffReplays, verdictOf, comparedChecks } from '../src/mastra/evaluation/replay-diff.ts';

const side = (checks) => ({ answer: 'x', toolNames: ['get_ticket'], checks: { hallucination: 1, grounding: 1, tone: 1, rules: 1, ...checks } });
const item = (threadId, saved, candidate) => ({ threadId, prompt: 'p', saved: side(saved), candidate: side(candidate) });

test('a thread that fixes a check is improved; one that breaks a check is regressed', () => {
  const improved = verdictOf(item('t1', { hallucination: 0 }, { hallucination: 1 }));
  assert.equal(improved.outcome, 'improved');
  assert.deepEqual(improved.fixed, ['hallucination']);
  const regressed = verdictOf(item('t2', {}, { grounding: 0 }));
  assert.equal(regressed.outcome, 'regressed');
  assert.deepEqual(regressed.broke, ['grounding']);
});

test('a check skipped on either side is not compared and cannot cause a loss', () => {
  const skippedBoth = item('t1', { grounding: null }, { grounding: null });
  assert.deepEqual(comparedChecks(skippedBoth.saved, skippedBoth.candidate), ['hallucination', 'tone', 'rules']);
  assert.equal(verdictOf(skippedBoth).outcome, 'unchanged');

  const skippedSavedOnly = item('t2', { grounding: null }, { grounding: 1 });
  assert.equal(verdictOf(skippedSavedOnly).outcome, 'unchanged');
  assert.equal(verdictOf(skippedSavedOnly).compared, 3);
});

test('diff counts wins, losses and unchanged, and averages only comparable threads', () => {
  const diff = diffReplays([
    item('a', { hallucination: 0 }, { hallucination: 1 }), // improved
    item('b', {}, { tone: 0 }), // regressed
    item('c', {}, {}), // unchanged
    item('d', { grounding: null, hallucination: null, tone: null, rules: null }, { grounding: null, hallucination: null, tone: null, rules: null }), // nothing compared
  ]);
  assert.equal(diff.total, 4);
  assert.equal(diff.improved, 1);
  assert.equal(diff.regressed, 1);
  assert.equal(diff.unchanged, 2);
  assert.equal(diff.topRegressions[0].threadId, 'b');
  assert.equal(diff.topImprovements[0].threadId, 'a');
  // 3 comparable threads: saved 3+4+4=11 -> 3.67, candidate 4+3+4=11 -> 3.67
  assert.equal(diff.savedAvg, 3.67);
  assert.equal(diff.candidateAvg, 3.67);
  assert.equal(diff.netChange, 0);
});

test('decision: GO only with an improvement and no regression; MIXED when both', () => {
  assert.equal(decisionOf(diffReplays([])), 'NO-SIGNAL');
  assert.equal(decisionOf(diffReplays([item('a', {}, {})])), 'NO-SIGNAL');
  assert.equal(decisionOf(diffReplays([item('a', { hallucination: 0 }, { hallucination: 1 })])), 'GO');
  assert.equal(decisionOf(diffReplays([item('a', {}, { tone: 0 })])), 'NO-GO');
  assert.equal(
    decisionOf(diffReplays([item('a', { hallucination: 0 }, { hallucination: 1 }), item('b', {}, { tone: 0 })])),
    'MIXED',
  );
});

test('regressions are ordered by checks lost, improvements by checks gained', () => {
  const diff = diffReplays([
    item('one-loss', {}, { tone: 0 }),
    item('two-loss', {}, { tone: 0, rules: 0 }),
    item('one-gain', { tone: 0 }, { tone: 1 }),
    item('two-gain', { tone: 0, grounding: 0 }, { tone: 1, grounding: 1 }),
  ]);
  assert.deepEqual(diff.topRegressions.map((v) => v.threadId), ['two-loss', 'one-loss']);
  assert.deepEqual(diff.topImprovements.map((v) => v.threadId), ['two-gain', 'one-gain']);
});

import { ownerOfThread } from '../src/mastra/evaluation/replay-lab.ts';

test('ownerOfThread reads the user from the stored u:<user>: thread id or the user:<user> resource', () => {
  assert.equal(ownerOfThread({ id: 'u:user-123:reopen-abc', resourceId: 'user:user-123' }), 'user-123');
  assert.equal(ownerOfThread({ id: 'reopen-abc', resourceId: 'user:user-456' }), 'user-456');
  assert.equal(ownerOfThread({ id: 'u:a-b-c:thread', resourceId: null }), 'a-b-c');
  // Not a staff conversation: a dataset experiment / triage thread has no user scope.
  assert.equal(ownerOfThread({ id: 'dataset-1', resourceId: 'dataset:1' }), null);
  assert.equal(ownerOfThread({ id: '', resourceId: null }), null);
});
