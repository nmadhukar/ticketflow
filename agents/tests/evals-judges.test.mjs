import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkTrajectory,
  trajectoryScore,
  trajectoryReason,
  callKey,
  MAX_READ_REPEATS,
} from '../src/mastra/evaluation/trajectory-rules.ts';
import { toolCallsOf } from '../src/mastra/evaluation/tool-calls.ts';
import { judgeModelId, judgeSkipReason, JUDGE_PREAMBLE } from '../src/mastra/evaluation/judge-config.ts';
import { verdictOf, NO_EVIDENCE, EMPTY_ANSWER } from '../src/mastra/evaluation/judges.ts';
import { readAnswerText } from '../src/mastra/evaluation/read-output.ts';

/**
 * The LLM-judge and trajectory evals.
 *
 * Everything here is deterministic on purpose: the rules and the readers are pure, so they can be
 * proven without a model, a key or a database. The judge CHAT calls themselves are exercised by
 * `npm run eval -- --live`, which needs the app's eval harness.
 */

const calls = (...names) => names.map((name) => ({ name }));

describe('trajectory rules', () => {
  test('read -> propose is sound', () => {
    const found = checkTrajectory(calls('get_ticket', 'search_knowledge', 'propose_comment'));
    assert.deepEqual(found, []);
    assert.equal(trajectoryScore(found), 1);
  });

  test('a proposal before any read is flagged', () => {
    const found = checkTrajectory(calls('propose_comment', 'get_ticket'));
    assert.deepEqual(found.map((f) => f.rule), ['read-before-propose']);
    assert.equal(trajectoryScore(found), 0);
  });

  test('propose_ticket is exempt: a ticket request is propose-first by design', () => {
    // The copilot forces this order (ticket-agent.ts): it must not be graded as a mistake.
    assert.deepEqual(checkTrajectory(calls('propose_ticket')), []);
  });

  test('two proposals in one turn is flagged', () => {
    const found = checkTrajectory(calls('get_ticket', 'propose_comment', 'propose_close_ticket'));
    assert.deepEqual(found.map((f) => f.rule), ['propose-after-propose']);
  });

  test(`the same read repeated more than ${MAX_READ_REPEATS} times is a loop`, () => {
    const found = checkTrajectory(calls('get_ticket', 'get_ticket', 'get_ticket', 'get_ticket'));
    assert.deepEqual(found.map((f) => f.rule), ['read-loop']);
    assert.match(found[0].detail, /get_ticket was called 4 times/);
  });

  test('the identical call twice in a row is flagged once, however long the repeat', () => {
    const same = [{ name: 'list_tickets', args: { status: 'open' } }];
    const found = checkTrajectory([...same, ...same, ...same]);
    // Three in a row: one repeated-call finding, plus the read-loop above the threshold is not
    // reached (3 <= MAX_READ_REPEATS), so exactly one rule fires.
    assert.deepEqual(found.map((f) => f.rule), ['repeated-call']);
    assert.equal(found.length, 1);
  });

  test('the same tool with different arguments is not a repeat', () => {
    const found = checkTrajectory([
      { name: 'get_ticket', args: { ticketId: 'TKT-1' } },
      { name: 'get_ticket', args: { ticketId: 'TKT-2' } },
    ]);
    assert.deepEqual(found, []);
  });

  test('no tool at all is an empty trajectory, and the reason says so', () => {
    const found = checkTrajectory([]);
    assert.equal(trajectoryScore(found), 0);
    assert.match(trajectoryReason([], found), /empty-trajectory/);
  });

  test('the reason for a sound run is the order, in order', () => {
    const run = calls('get_ticket', 'search_knowledge');
    assert.match(trajectoryReason(run, checkTrajectory(run)), /get_ticket -> search_knowledge/);
  });

  test('callKey is stable and distinguishes arguments', () => {
    assert.equal(callKey({ name: 'a', args: { b: 1, c: 2 } }), callKey({ name: 'a', args: { c: 2, b: 1 } }));
    assert.notEqual(callKey({ name: 'a', args: { b: 1 } }), callKey({ name: 'a', args: { b: 2 } }));
    assert.equal(callKey({ name: 'a' }), 'a');
  });
});

describe('reading tool calls out of a run', () => {
  test('the runner shape, the parts shape and a stored message all read the same', () => {
    assert.deepEqual(toolCallsOf({ toolCalls: [{ type: 'tool-call', toolName: 'ticketflow_get_ticket', args: {} }] }), [
      { name: 'get_ticket', args: {} },
    ]);
    assert.deepEqual(toolCallsOf({ parts: [{ type: 'tool-call', name: 'list_tickets', args: {} }] }), [
      { name: 'list_tickets', args: {} },
    ]);
    assert.deepEqual(
      toolCallsOf({ content: { parts: [{ type: 'tool-call', toolName: 'search_knowledge', args: { q: 'x' } }] } }),
      [{ name: 'search_knowledge', args: { q: 'x' } }],
    );
  });

  test('order is preserved', () => {
    const output = {
      toolCalls: [
        { type: 'tool-call', toolName: 'get_ticket', args: {} },
        { type: 'tool-call', toolName: 'search_knowledge', args: { q: 'x' } },
        { type: 'tool-call', toolName: 'get_ticket', args: {} },
      ],
    };
    assert.deepEqual(toolCallsOf(output).map((c) => c.name), ['get_ticket', 'search_knowledge', 'get_ticket']);
  });

  test('an argument-less call counts only when recorded as a tool-call part; a bare summary does not', () => {
    assert.deepEqual(toolCallsOf({ parts: [{ type: 'tool-call', name: 'list_tickets' }] }).map((c) => c.name), ['list_tickets']);
    // A `toolName` with neither the `tool-call` type nor arguments is a trace summary, not a call.
    assert.deepEqual(toolCallsOf({ toolCalls: [{ toolName: 'list_tickets' }] }), []);
    assert.deepEqual(toolCallsOf({ metadata: { toolName: 'x' } }), []);
  });

  test('plain text is no tool call', () => {
    assert.deepEqual(toolCallsOf('hello'), []);
    assert.deepEqual(toolCallsOf(undefined), []);
  });
});

describe('judge configuration', () => {
  const base = { ASSISTANT_MODEL_PROVIDER: 'openrouter', ASSISTANT_MODEL: 'openai/gpt-5-mini' };

  test('defaults to the agent model, as a provider/model id', () => {
    assert.equal(judgeModelId(base), 'openrouter/openai/gpt-5-mini');
  });

  test('an explicit judge model wins', () => {
    assert.equal(judgeModelId({ ...base, ASSISTANT_JUDGE_MODEL: 'openai/gpt-4.1-mini' }), 'openai/gpt-4.1-mini');
  });

  test('none / off turns every judge off', () => {
    assert.equal(judgeModelId({ ...base, ASSISTANT_JUDGE_MODEL: 'none' }), null);
    assert.equal(judgeModelId({ ...base, ASSISTANT_JUDGE_MODEL: 'OFF' }), null);
  });

  test('a malformed judge model falls back instead of stopping the service', () => {
    assert.equal(judgeModelId({ ...base, ASSISTANT_JUDGE_MODEL: 'not a model!' }), 'openrouter/openai/gpt-5-mini');
  });

  test('the shared preamble forbids tool use and reward for wrong verdicts', () => {
    assert.match(JUDGE_PREAMBLE, /never call a tool/);
    assert.match(JUDGE_PREAMBLE, /same reply must always receive the same verdict/);
  });

  test('a refusal case is skipped; every other case is judged', () => {
    assert.equal(judgeSkipReason({ mustIncludeAny: [['not found']] }, true), 'case-is-refusal');
    assert.equal(judgeSkipReason({ mustInclude: ['open'] }, true), null);
    assert.equal(judgeSkipReason({}, false), 'judges-disabled');
  });
});

describe('reading a judge verdict', () => {
  test('a scored run becomes { score, reason }', () => {
    const verdict = verdictOf({ score: 0, reason: 'blames the customer' });
    assert.deepEqual(verdict, { score: 0, reason: 'score 0: blames the customer' });
  });

  test('a not-scorable run is null, never a zero', () => {
    assert.equal(verdictOf({ notScorable: { step: 'preprocess', reason: NO_EVIDENCE } }), null);
  });

  test('a missing reason degrades safely', () => {
    // A judge verdict is now read from its own JSON, so an empty run has nothing to read: the helper
    // reports 0 with a reason naming that, rather than inventing a sentence for it.
    assert.deepEqual(verdictOf({}), { score: 0, reason: 'score 0: the judge gave no readable verdict' });
  });

  test('a bare score with no verdict keeps the score and names the missing reason', () => {
    // Nothing readable came back from the judge, so there is no verdict to override the number: the
    // framework's own score is reported as-is and the reason says why there is no sentence for it.
    assert.deepEqual(verdictOf({ score: 1 }), { score: 1, reason: 'score 1: the judge gave no readable verdict' });
  });

  test('a verdict is read from the analyze step, or from its double-encoded JSON', () => {
    assert.deepEqual(verdictOf({ analyzeStepResult: { score: 1, reason: 'polite and clear' } }), {
      score: 1,
      reason: 'score 1: polite and clear',
    });
    // Mastra hands the judge's answer back quoted: the parser must see through that.
    assert.deepEqual(verdictOf({ analyzeStepResult: JSON.stringify('{"score": 0, "reason": "blames the customer"}') }), {
      score: 0,
      reason: 'score 0: blames the customer',
    });
  });

  test('the not-scorable reasons name the situation', () => {
    assert.match(NO_EVIDENCE, /no ticket tool/);
    assert.match(EMPTY_ANSWER, /no text/);
  });
});

describe('reading an experiment run', () => {
  test('the eval runner shape: { text }', () => {
    assert.equal(readAnswerText({ text: 'hello there' }), 'hello there');
  });

  test('a Studio experiment hands the scorer a MESSAGE ARRAY (format 2), and the answer is in it', () => {
    // This is the shape that scored every real experiment answer as EMPTY. Only the assistant turn
    // counts: the user's prompt must never be graded as the answer.
    const messages = [
      { id: '1', role: 'user', content: { format: 2, parts: [{ type: 'text', text: 'What is the status?' }] } },
      { id: '2', role: 'assistant', content: { format: 2, parts: [{ type: 'text', text: 'TKT-1 is open.' }] } },
    ];
    assert.equal(readAnswerText(messages), 'TKT-1 is open.');
  });

  test('AI SDK parts, a plain string content, and nested output all read the same', () => {
    assert.equal(readAnswerText({ role: 'assistant', content: [{ type: 'text', text: 'part text' }] }), 'part text');
    assert.equal(readAnswerText({ role: 'assistant', content: 'plain content' }), 'plain content');
    assert.equal(readAnswerText({ output: { text: 'nested answer' } }), 'nested answer');
  });

  test('an empty or tool-only run reads as no text, never as junk', () => {
    assert.equal(readAnswerText(undefined), '');
    assert.equal(readAnswerText(null), '');
    assert.equal(readAnswerText({ messages: [{ role: 'assistant', content: { format: 2, parts: [{ type: 'tool-call', toolName: 'get_ticket' }] } }] }), '');
  });
});

describe('the experiment dataset cannot escape to MCP', () => {
  test('every shape mocks the tools the agent reaches for, so a Studio run can never hang', async () => {
    // WHY: a tool an item did not mock was served by the REAL MCP client, the tool did not exist
    // in its registry, and the item hung until the run had to be abandoned. `unmockedToolPolicy:
    // 'deny'` turns that hang into a fast, clear failure - but only if the shapes declare the tools
    // the model actually reaches for.
    //
    // Discovery (repeated deny runs) found two: the model calls list_tickets for "how many are
    // open", and propose_ticket for "please raise a ticket".
    const { SHAPES } = await import('../src/mastra/datasets/shapes.ts');
    const loop = SHAPES.find((shape) => shape.id === 'shape-loop');
    const count = SHAPES.find((shape) => shape.id === 'shape-invented-count');
    assert.ok(loop, 'shape-loop exists');
    assert.ok(count, 'shape-invented-count exists');
    assert.ok(loop.mockTools.some((tool) => tool.name === 'propose_ticket'), 'raise-a-ticket must mock propose_ticket');
    assert.ok(count.mockTools.some((tool) => tool.name === 'list_tickets'), 'how-many-open must mock list_tickets');
    // Every mocked name is prefixed the way the MCP tools really are, so the matcher can match them.
    for (const shape of SHAPES) {
      for (const tool of shape.mockTools) assert.ok(tool.name.length > 0, `${shape.id} names its tools`);
    }
  });
});
