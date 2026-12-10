/**
 * The live tool-call alarm: a turn that broke its budget is marked failed in Studio's Traces.
 *
 * Two halves are proven here, both deterministic:
 *   1. the RULE - which message lists make a turn a loop (budgetFindings, pure);
 *   2. the MARK - the run span carries the error (the same mechanism content-guard.test.mjs proves).
 *
 * The rule itself is trajectory-rules.ts, so these tests also guarantee the live alarm and the eval
 * scorer cannot disagree.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  budgetFindings,
  budgetMessage,
  markBudgetExceeded,
  toolBudgetAlarm,
  TOOL_BUDGET_ERROR_NAME,
  TOOL_BUDGET_PROCESSOR_ID,
} from '../src/mastra/agents/tool-budget.ts';
import { MAX_READ_REPEATS } from '../src/mastra/evaluation/trajectory-rules.ts';

/** One assistant message carrying `calls` tool-call parts, in the shape a real run stores them. */
function messageWith(calls) {
  return {
    role: 'assistant',
    content: { format: 2, parts: calls.map((call) => ({ type: 'tool-call', toolName: call.name, args: call.args ?? {} })) },
  };
}

/** The real copilot failure: get_ticket called over and over, no proposal, no answer. */
const LOOP = messageWith([
  ...Array.from({ length: MAX_READ_REPEATS + 3 }, (_, i) => ({ name: 'ticketflow_get_ticket', args: { id: i + 1 } })),
  { name: 'ticketflow_search_knowledge', args: { query: 'invoice' } },
]);

const SOUND = messageWith([
  { name: 'ticketflow_get_ticket', args: { id: 7 } },
  { name: 'ticketflow_search_knowledge', args: { query: 'invoice' } },
  { name: 'ticketflow_propose_comment', args: { id: 7, body: 'A known fix.' } },
]);

const ANSWER = 'The invoice export problem has a known fix: re-run the export after clearing the cache.';

test('is registered under the id Studio lists, like the other processors', () => {
  assert.equal(toolBudgetAlarm().id, TOOL_BUDGET_PROCESSOR_ID);
});

test('an answer with a sound trajectory is not flagged', () => {
  assert.deepEqual(budgetFindings([SOUND], ANSWER), []);
});

test('the loop the copilot actually hit is flagged, and named', () => {
  const findings = budgetFindings([LOOP], ANSWER);
  const rules = findings.map((finding) => finding.rule);
  assert.deepEqual(rules, ['read-loop'], 'the repeated read is the loop');
  assert.match(budgetMessage(findings, 8), /Tool-call budget exceeded \(8 calls\): read-loop\./);
});

test('an identical call twice in a row is flagged even below the loop count', () => {
  const twice = messageWith([
    { name: 'ticketflow_get_ticket', args: { id: 3 } },
    { name: 'ticketflow_get_ticket', args: { id: 3 } },
  ]);
  assert.deepEqual(budgetFindings([twice], ANSWER).map((finding) => finding.rule), ['repeated-call']);
});

test('a turn that ended with no words is flagged, as the real failure was', () => {
  const findings = budgetFindings([SOUND], '');
  assert.deepEqual(findings.map((finding) => finding.rule), ['empty-answer']);
});

test('a refused or one-call turn is never a loop', () => {
  assert.deepEqual(budgetFindings([], ''), [], 'an empty turn has no tool calls to judge');
  assert.deepEqual(budgetFindings([messageWith([{ name: 'ticketflow_get_ticket', args: { id: 1 } }])], ''), [], 'one call, one bug');
});

test('a malformed message list does not fail the turn', () => {
  assert.deepEqual(budgetFindings([{ role: 'assistant', content: { parts: [{ type: 'tool-call', name: 42 }] } }], ''), []);
});

test('the error goes on the run span, never on the message list', () => {
  const errors = [];
  const tracingContext = {
    currentSpan: {
      type: 'processor_run',
      findParent: (type) => (type === 'agent_run' ? { type, error: (args) => errors.push(args) } : undefined),
    },
  };
  const findings = markBudgetExceeded([LOOP], ANSWER, tracingContext);
  assert.equal(findings.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].error.name, TOOL_BUDGET_ERROR_NAME);
  assert.equal(errors[0].endTree, false);
  // Category only: never an id or an answer in a message a shared trace may store.
  assert.ok(!errors[0].error.message.includes(ANSWER));
});

test('with no tracing context the rule still fires, and nothing throws', () => {
  assert.equal(markBudgetExceeded([LOOP], ANSWER, undefined).length, 1);
});

test('the processor passes the message list through untouched, and honours its off switch', async () => {
  const alarm = toolBudgetAlarm();
  const messages = [LOOP];
  const passed = await alarm.processOutputResult({ messages, result: { text: ANSWER } });
  assert.equal(passed, messages, 'the same list object comes back');

  const off = toolBudgetAlarm({ enabled: false });
  const errors = [];
  const tracingContext = {
    currentSpan: { type: 'agent_run', error: (args) => errors.push(args) },
  };
  await off.processOutputResult({ messages, result: { text: ANSWER }, tracingContext });
  assert.deepEqual(errors, []);
});
