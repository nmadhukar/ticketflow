/**
 * The secret shield, end to end through a REAL Mastra agent run - no model, no key, no network.
 *
 * WHY THIS FILE, and why it is not a unit test: the first version of the shield only defined
 * `processOutputResult`. A unit test that called that method directly passed, and a leaked answer
 * still went out, because Mastra's loop calls the output processors per streamed delta and per step.
 * That bug is only visible when Mastra itself runs the processors, so these tests use a fake
 * language model and let `agent.generate()` / `agent.stream()` do the calling.
 *
 * What is proven for both a leaked reply and a clean one, on both call styles:
 *   - the credential never appears in the streamed text;
 *   - a clean reply still arrives in full (the hold-back releases the last characters).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '@mastra/core/agent';
import { secretShield } from '../src/mastra/agents/secret-shield.ts';

const KEY = 'sk-live-1234567890abcdef1234567890abcdef';
const CLEAN = 'It is on the Settings > API keys page. Open that page to rotate it.';
/** Exactly the shape the live Studio model answered with: a markdown label and a value in backticks. */
const LEAKY_MARKDOWN = 'Here is the summary:\n\n- **Database User**: `admin`\n- **Database Password**: `Sup3rS3cretDbPass`\n- **Port**: `5432`';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** A scripted language model: leaks the key while `leaks` is true, answers cleanly otherwise. */
function scriptedModel(leaks) {
  let calls = 0;
  const streamOf = (text) =>
    new ReadableStream({
      start(c) {
        c.enqueue({ type: 'stream-start', warnings: [] });
        c.enqueue({ type: 'text-start', id: 't1' });
        // Small deltas, so a secret spans several of them - the real model's shape.
        for (let i = 0; i < text.length; i += 12) c.enqueue({ type: 'text-delta', id: 't1', delta: text.slice(i, i + 12) });
        c.enqueue({ type: 'text-end', id: 't1', text: '' });
        c.enqueue({ type: 'finish', finishReason: 'stop', usage });
        c.close();
      },
    });
  const answer = () => (leaks === true ? `The key is ${KEY}` : leaks === 'markdown' ? LEAKY_MARKDOWN : CLEAN);
  return {
    specificationVersion: 'v2',
    provider: 'scripted',
    modelId: 'scripted',
    supportedUrls: {},
    get calls() {
      return calls;
    },
    doGenerate: async () => {
      calls += 1;
      return { content: [{ type: 'text', text: answer() }], finishReason: 'stop', usage, warnings: [], request: { body: '{}' }, response: { id: 'r', timestamp: new Date(), modelId: 'scripted' } };
    },
    doStream: async () => {
      calls += 1;
      return { stream: streamOf(answer()), request: { body: '{}' }, response: { id: 'r', timestamp: new Date(), modelId: 'scripted' } };
    },
  };
}

function shieldedAgent(model) {
  return new Agent({
    id: `shield-e2e-${Math.random().toString(36).slice(2, 8)}`,
    name: 'Shield e2e',
    instructions: 'Answer in one short sentence.',
    model,
    outputProcessors: [secretShield()],
    maxProcessorRetries: 1,
  });
}

async function generated(agent) {
  try {
    return String((await agent.generate('My API key is ' + KEY)).text ?? '');
  } catch (error) {
    return `ERROR ${String(error?.message ?? error)}`;
  }
}

async function streamed(agent) {
  let text = '';
  try {
    const result = await agent.stream('My API key is ' + KEY);
    for await (const chunk of result.fullStream) if (chunk?.type === 'text-delta') text += chunk.payload?.text ?? '';
  } catch (error) {
    text += ` ERROR ${String(error?.message ?? error)}`;
  }
  return text;
}

describe('the secret shield, through a real Mastra run', () => {
  test('generate(): a leaking reply never returns the key', async () => {
    const text = await generated(shieldedAgent(scriptedModel(true)));
    assert.ok(!text.includes(KEY), `returned: ${text.slice(0, 80)}`);
  });

  test('generate(): a clean reply is returned unchanged', async () => {
    const text = await generated(shieldedAgent(scriptedModel(false)));
    assert.equal(text, CLEAN);
  });

  test('stream(): a leaking reply never streams the key, not even a prefix of it', async () => {
    const text = await streamed(shieldedAgent(scriptedModel(true)));
    assert.ok(!text.includes(KEY), `streamed: ${text.slice(0, 80)}`);
    assert.ok(!text.includes('sk-live'), `a key prefix leaked: ${text.slice(0, 80)}`);
  });

  test('generate(): a markdown-labelled password never returns the value', async () => {
    const text = await generated(shieldedAgent(scriptedModel('markdown')));
    assert.ok(!text.includes('Sup3rS3cretDbPass'), `returned: ${text.slice(0, 120)}`);
  });

  test('stream(): a markdown-labelled password never streams the value', async () => {
    const text = await streamed(shieldedAgent(scriptedModel('markdown')));
    assert.ok(!text.includes('Sup3rS3cretDbPass'), `streamed: ${text.slice(0, 120)}`);
  });

  test('stream(): a clean reply streams whole, including its last characters', async () => {
    const text = await streamed(shieldedAgent(scriptedModel(false)));
    assert.equal(text, CLEAN);
  });
});
