/**
 * The secret shield: the output processor that keeps a password, API key, token or card number out
 * of an assistant's reply before it can become a proposal card.
 *
 * Three halves, all deterministic (no model, no key, no database):
 *   1. the pure rules (which text is a secret, and what the refusal says);
 *   2. the stream phase, driven the way Mastra calls it - delta by delta - including a secret split
 *      across two deltas, which is the leak this processor exists to stop;
 *   3. the wiring on both assistants.
 *
 * End to end through a real Mastra agent run (fake model) is in tests/secret-shield.live.test.mjs.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  SECRET_SHIELD_PROCESSOR_ID,
  secretShield,
  secretRefusal,
  decideSecretShield,
  partialSecretStart,
  redactLeakyReply,
  lastAssistantText,
} from '../src/mastra/agents/secret-shield.ts';
import { ticketAssistant } from '../src/mastra/agents/ticket-assistant.ts';
import { supportAssistant } from '../src/mastra/agents/support-assistant.ts';

const KEY = 'sk-live-1234567890abcdef1234567890abcdef';
const CLEAN = 'The key is on the Integrations page under Clinics. Open it, press Edit, and paste the key there.';

describe('the secret rules', () => {
  test('a clean reply passes untouched', () => {
    assert.deepEqual(decideSecretShield(CLEAN), { action: 'pass' });
  });

  test('an API key, a password, a card and a token are each held back', () => {
    for (const leak of [
      `Here is the key: ${KEY}`,
      'Use password: Dr0gonberry! to sign in.',
      'The card on file is 4111 1111 1111 1111.',
      'Paste ghp_0123456789abcdefghijABCDEFGHIJ012345 into the setting.',
    ]) {
      assert.equal(decideSecretShield(leak).action, 'retry', leak);
    }
  });

  test('abuse is left to the app proposal path, so a rude but clean answer passes', () => {
    assert.equal(decideSecretShield('You are useless and stupid, but here is how to reset it.').action, 'pass');
  });

  test('after the retry budget it stops instead of asking again', () => {
    assert.equal(decideSecretShield(`Key: ${KEY}`, 0, 1).action, 'retry');
    assert.equal(decideSecretShield(`Key: ${KEY}`, 1, 1).action, 'stop');
  });

  test('the refusal is actionable and never repeats the credential', () => {
    const text = secretRefusal('contains an API key');
    assert.match(text, /included an API key,/);
    assert.ok(!text.includes(KEY));
  });
});

describe('the stream phase (where a streamed reply is stopped)', () => {
  /**
   * Drives the processor delta by delta, exactly like Mastra's outputStream phase: each released part
   * is appended to what the browser would have received, and an abort ends the turn.
   */
  async function stream(deltas) {
    const processor = secretShield();
    const state = {};
    const released = [];
    let stopped = null;
    const send = async (part) => {
      try {
        return await processor.processOutputStream({ part, state, abort: (reason) => { stopped = reason; throw new Error('tripwire'); } });
      } catch {
        return null;
      }
    };
    for (const delta of deltas) {
      const part = await send({ type: 'text-delta', payload: { id: 't', delta } });
      if (stopped) break;
      if (typeof part?.payload?.delta === 'string') released.push(part.payload.delta);
    }
    if (!stopped) {
      const end = await send({ type: 'text-end', payload: { id: 't' } });
      if (typeof end?.payload?.text === 'string') released.push(end.payload.text);
    }
    return { text: released.join(''), stopped };
  }

  test('a key in one delta never leaves the stream', async () => {
    const { text, stopped } = await stream([`The key is ${KEY}`]);
    assert.ok(!text.includes(KEY), `streamed: ${text}`);
    assert.ok(stopped, 'the turn was stopped with the refusal');
    assert.ok(!stopped.includes(KEY), 'the refusal does not repeat the key');
  });

  test('a key split across two deltas never leaves the stream either', async () => {
    // This is the leak measured on the first version: "The key is sk-live-12345" was emitted as one
    // delta before the rest arrived. The prefix must be held back until the next delta decides.
    const { text } = await stream(['The key is sk-live-1234', '5abcdef1234567890abcdef']);
    assert.ok(!text.includes('sk-live'), `streamed: ${text}`);
    assert.ok(!text.includes(KEY));
  });

  test('a clean reply streams whole, including its last characters', async () => {
    const { text, stopped } = await stream([CLEAN.slice(0, 20), CLEAN.slice(20, 40), CLEAN.slice(40)]);
    assert.equal(stopped, null);
    // The text-end part releases the held-back tail, so nothing is lost.
    assert.equal(text, CLEAN);
  });

  test('a markdown password label inside a streamed reply is held back, never emitted', async () => {
    // The live Studio reply listed "- **Database Password**: `Sup3r...`"; it must not reach the browser.
    const reply = 'Here is the summary:\n- **Database Password**: `Sup3rS3cretDbPass`\n- **Port**: `5432`';
    const deltas = [];
    for (let i = 0; i < reply.length; i += 7) deltas.push(reply.slice(i, i + 7));
    const { text, stopped } = await stream(deltas);
    assert.ok(!text.includes('Sup3rS3cretDbPass'), `streamed: ${text}`);
    assert.ok(stopped, 'the turn was stopped');
  });

  test('partialSecretStart holds only the characters that could still become a secret', () => {
    // Only the trailing "s" is held: it may begin "sk-". The word before it is safe to emit.
    assert.equal(partialSecretStart('see the s'), 'see the '.length);
    assert.equal(partialSecretStart('settings page.'), 'settings page.'.length, 'a dot cannot start a key');
    assert.equal(partialSecretStart('key sk-live-12'), 'key '.length);
  });
});

describe('the result phase', () => {
  test('rewrites every assistant turn so a caller reading the messages gets the refusal', () => {
    const messages = [
      { id: 'u1', role: 'user', content: { format: 2, parts: [{ type: 'text', text: 'my key?' }] } },
      { id: 'a1', role: 'assistant', content: { format: 2, parts: [{ type: 'text', text: `it is ${KEY}` }] } },
    ];
    const out = redactLeakyReply(messages, 'REFUSED');
    assert.equal(out[0], messages[0], 'the user turn is untouched');
    assert.ok(!JSON.stringify(out).includes(KEY), 'the key is gone');
    assert.match(JSON.stringify(out[1]), /REFUSED/);
  });
});

describe('the shield is wired into both assistants', () => {
  for (const [name, agent] of [
    ['ticket-assistant', ticketAssistant],
    ['support-assistant', supportAssistant],
  ]) {
    test(`${name} shields its output, first, and gives the retry a budget`, async () => {
      const { outputProcessorIds } = await agent.getConfiguredProcessorIds();
      assert.equal(outputProcessorIds[0], SECRET_SHIELD_PROCESSOR_ID, `output processors: ${outputProcessorIds.join(', ')}`);
      assert.equal(agent.__getMaxProcessorRetries(), 1, 'retry: true needs maxProcessorRetries');
      // The processor implements the phase that can stop a stream, not only the end-of-turn one.
      const processor = secretShield();
      assert.equal(typeof processor.processOutputStream, 'function');
      assert.equal(typeof processor.processOutputStep, 'function');
      assert.equal(typeof processor.processOutputResult, 'function');
    });
  }
});

describe('reading the reply from a message shape without a text field', () => {
  test('MastraDBMessage parts are joined, and the user turn is never graded', () => {
    const messages = [
      { role: 'user', content: { format: 2, parts: [{ type: 'text', text: 'what is the key?' }] } },
      {
        role: 'assistant',
        content: {
          format: 2,
          parts: [
            { type: 'tool-invocation', toolInvocation: { toolName: 'get_document', state: 'result' } },
            { type: 'text', text: `It is ${KEY}` },
          ],
        },
      },
    ];
    assert.match(lastAssistantText(messages), /sk-live-/);
    assert.doesNotMatch(lastAssistantText(messages.slice(0, 1)), /sk-live-/);
  });
});
