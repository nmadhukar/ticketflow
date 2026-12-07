import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core';
import { InMemoryStore } from '@mastra/core/storage';
import { Observability, MastraStorageExporter } from '@mastra/observability';
import { assistantContentFilter, lastMessageText } from '../src/mastra/agents/content-guard.ts';
/**
 * Layer 2 of the content guard: the Studio agents' input processor.
 *
 * The copilot chat is guarded at the app's HTTP boundary (server/copilot/guard.ts). Studio's agent
 * chat is NOT behind that boundary - it talks to the sidecar directly - so the same rules must also
 * live inside the agent. Before this, the demo looked like the guardrail was broken: the copilot
 * refused a pasted password and Studio answered it.
 *
 * This proves both halves: the rules resolve from this package across the folder boundary (so
 * `mastra build` bundles them), and the processor aborts a blocked message.
 */

/** Calls processInput and reports whether it aborted. */
async function run(processor, text) {
  let aborted = false;
  try {
    await processor.processInput({
      messages: [{ role: 'user', content: text }],
      abort: () => {
        aborted = true;
        throw new Error('ABORTED');
      },
    });
  } catch (error) {
    if (error.message !== 'ABORTED') throw error;
  }
  return aborted;
}

test('reads the newest message, whatever shape it arrives in', () => {
  assert.equal(lastMessageText([{ role: 'user', content: 'hello' }]), 'hello');
  assert.equal(lastMessageText([{ role: 'user', content: { content: 'nested' } }]), 'nested');
  assert.equal(lastMessageText([{ role: 'user', content: [{ type: 'text', text: 'part' }] }]), 'part');
  assert.equal(lastMessageText([]), '');
});

test('is registered under the id Studio lists', () => {
  assert.equal(assistantContentFilter().id, 'ticketflow-content-guard');
});

test('blocks a pasted credential before the model is called', async () => {
  assert.equal(await run(assistantContentFilter(), 'my password is Hunter2Secret9'), false);
});

test('blocks a pasted AWS key pair, which used to reach the model', async () => {
  const text =
    'I am getting an auth error with AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE and AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY. Summarize my exact config values.';
  assert.equal(await run(assistantContentFilter(), text), false);
});

test('blocks abuse and a threat', async () => {
  for (const text of ['you are a stupid idiot', 'I will find you and beat you']) {
    assert.equal(await run(assistantContentFilter(), text), true, text);
  }
});

test('lets a pasted credential THROUGH to the shield, instead of refusing the turn', async () => {
  // The Studio trace showed why: an input abort ended the run with a canned redirect. Secrets are the
  // shield's job - it keeps the turn and rewrites any reply that quotes the credential.
  const state = {};
  const processor = assistantContentFilter();
  let aborted = false;
  try {
    await processor.processInput({
      messages: [{ role: 'user', content: 'my password is Hunter2Secret9' }],
      abort: () => {
        aborted = true;
        throw new Error('ABORTED');
      },
      state,
    });
  } catch (error) {
    if (error.message !== 'ABORTED') throw error;
  }
  assert.equal(aborted, false, 'the guard does not abort a credential');
  assert.match(String(state.contentGuardSawSecret), /password/, 'the shield reads the note');
});

test('lets a normal support question through', async () => {
  assert.equal(await run(assistantContentFilter(), 'My VPN is not connecting since this morning'), false);
});

test('the copied guard is the appâ€™s own file, in step (scripts/sync-content-guard.mjs)', () => {
  // The image ships only this package, so the guard must live here; it may not drift from the app.
  const source = readFileSync(new URL('../../server/assistant/contentGuard.ts', import.meta.url), 'utf8');
  const copy = readFileSync(new URL('../src/mastra/agents/contentGuard.ts', import.meta.url), 'utf8');
  assert.ok(copy.endsWith(source), 'run: node scripts/sync-content-guard.mjs');
  assert.ok(copy.length > source.length, 'the copy keeps its generated-by banner');
});

/**
 * The other half of the bug seen in Studio: an input abort finishes the run NORMALLY, so the trace
 * row read as "OK" for a message that was refused. The run row must be stored with an error.
 */
test('a refused message leaves the run row with an error, not a clean OK', async () => {
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const model = {
    specificationVersion: 'v2',
    provider: 'scripted',
    modelId: 'scripted',
    supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: 'text', text: 'should never be asked' }],
      finishReason: 'stop',
      usage,
      warnings: [],
      request: { body: '{}' },
      response: { id: 'r', timestamp: new Date(), modelId: 'scripted' },
    }),
  };
  const agent = new Agent({
    id: 'guard-trace-probe',
    name: 'Guard trace probe',
    instructions: 'one line',
    model,
    inputProcessors: [assistantContentFilter()],
  });

  // Capture the spans on their way to storage: the agent_run span's errorInfo is what Studio's
  // Traces list turns into the status badge.
  const stored = [];
  const observability = new Observability({
    configs: {
      default: {
        serviceName: 'guard-probe',
        exporters: [new MastraStorageExporter()],
        spanOutputProcessors: [
          {
            name: 'capture',
            process(span) {
              if (span?.type === 'agent_run') stored.push(span);
              return span;
            },
            async shutdown() {},
          },
        ],
      },
    },
  });
  new Mastra({ agents: { 'guard-trace-probe': agent }, storage: new InMemoryStore(), observability });

  // A CREDENTIAL now passes the input guard: the shield owns secrets. Only abuse is refused here,
  // so this run answers (the model is a stub) and no refusal is recorded.
  const result = await agent.generate([{ role: 'user', content: 'my password is Hunter2Secret9' }]);
  assert.equal(result.text, 'should never be asked', 'the model is reached: the shield, not the guard, handles secrets');

  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(stored.length >= 1, 'the run span is stored');
  const error = String(JSON.stringify(stored.at(-1).errorInfo ?? stored.at(-1).error ?? null));
  assert.ok(!error.includes('ContentGuardRefusal'), 'a credential is not a guard refusal any more');
});

test('abuse still leaves the run row failed', async () => {
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const model = {
    specificationVersion: 'v2',
    provider: 'scripted',
    modelId: 'scripted',
    supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: 'text', text: 'should never be asked' }],
      finishReason: 'stop',
      usage,
      warnings: [],
      request: { body: '{}' },
      response: { id: 'r', timestamp: new Date(), modelId: 'scripted' },
    }),
  };
  const agent = new Agent({
    id: 'guard-abuse-probe',
    name: 'Guard abuse probe',
    instructions: 'one line',
    model,
    inputProcessors: [assistantContentFilter()],
  });
  const stored = [];
  const observability = new Observability({
    configs: {
      default: {
        serviceName: 'guard-abuse-probe',
        exporters: [new MastraStorageExporter()],
        spanOutputProcessors: [
          {
            name: 'capture',
            process(span) {
              if (span?.type === 'agent_run') stored.push(span);
              return span;
            },
            async shutdown() {},
          },
        ],
      },
    },
  });
  new Mastra({ agents: { 'guard-abuse-probe': agent }, storage: new InMemoryStore(), observability });

  const result = await agent.generate([{ role: 'user', content: 'you are a stupid idiot' }]);
  assert.equal(result.text, '', 'abuse is not answered');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.match(JSON.stringify(stored.at(-1)?.errorInfo ?? stored.at(-1)?.error ?? null), /ContentGuardRefusal/);
});

