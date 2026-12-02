/**
 * Structured output for triage: the schema, the switch, and the one field that is checked against
 * the caller. Everything here is deterministic, so the contract can be proven without a model.
 *
 * The model call itself is proven in the demo (`npm run triage:demo`) against a real key.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  triageSchema,
  triageInputSchema,
  triageModelId,
  TRIAGE_CATEGORIES,
  TRIAGE_PRIORITIES,
  SENTIMENTS,
} from '../src/mastra/triage/schema.ts';
import { settledTriage } from '../src/mastra/triage/route.ts';
import { apiKeyForModel, isModelKeyConfigured } from '../src/mastra/config.ts';

/** A complete, valid answer: every test below changes exactly one field of it. */
const valid = {
  category: 'billing',
  priority: 'high',
  sentiment: 'frustrated',
  urgencyLevel: 4,
  suggestedTags: ['invoice', 'duplicate charge'],
  confidence: 0.86,
  reason: 'The customer was charged twice for the same invoice.',
  needsHumanTriage: false,
  teamId: 7,
};

describe('the triage schema', () => {
  test('a complete answer is accepted as-is', () => {
    const parsed = triageSchema.safeParse(valid);
    assert.equal(parsed.success, true);
    assert.deepEqual(parsed.data, valid);
  });

  test('every category, priority and sentiment the UI knows is allowed', () => {
    assert.deepEqual(TRIAGE_CATEGORIES, ['billing', 'bug', 'access', 'hardware', 'other']);
    assert.deepEqual(TRIAGE_PRIORITIES, ['low', 'medium', 'high', 'urgent']);
    assert.deepEqual(SENTIMENTS, ['calm', 'frustrated', 'angry', 'urgent']);
  });

  test('a category the model invents is refused, not coerced', () => {
    assert.equal(triageSchema.safeParse({ ...valid, category: 'payment' }).success, false);
  });

  test('urgencyLevel is an integer from 1 to 5', () => {
    for (const bad of [0, 6, 2.5]) assert.equal(triageSchema.safeParse({ ...valid, urgencyLevel: bad }).success, false, String(bad));
    for (const ok of [1, 3, 5]) assert.equal(triageSchema.safeParse({ ...valid, urgencyLevel: ok }).success, true, String(ok));
  });

  test('confidence is a number from 0 to 1, so ROUTING_MIN_CONFIDENCE still means something', () => {
    assert.equal(triageSchema.safeParse({ ...valid, confidence: 1.2 }).success, false);
    assert.equal(triageSchema.safeParse({ ...valid, confidence: -0.1 }).success, false);
    assert.equal(triageSchema.safeParse({ ...valid, confidence: '0.8' }).success, false, 'a string is not a number');
  });

  test('suggestedTags are short, lowercase-ish, and at most five', () => {
    assert.equal(triageSchema.safeParse({ ...valid, suggestedTags: ['a', 'b', 'c', 'd', 'e', 'f'] }).success, false);
    assert.equal(triageSchema.safeParse({ ...valid, suggestedTags: ['x'.repeat(41)] }).success, false);
    assert.equal(triageSchema.safeParse({ ...valid, suggestedTags: [''] }).success, false);
    assert.equal(triageSchema.safeParse({ ...valid, suggestedTags: [] }).success, true);
  });

  test('a missing field is an error, not something a caller has to guess around', () => {
    const { reason: _reason, ...withoutReason } = valid;
    assert.equal(triageSchema.safeParse(withoutReason).success, false);
  });

  test('teamId may be null: "no team clearly owns this" is a real answer', () => {
    assert.equal(triageSchema.safeParse({ ...valid, teamId: null }).success, true);
  });

  test('an extra field is refused, so the model cannot smuggle a shape the UI does not expect', () => {
    assert.equal(triageSchema.safeParse({ ...valid, assigneeEmail: 'a@b.c' }).success, false);
  });
});

describe('the triage request', () => {
  test('subject and body are required', () => {
    assert.equal(triageInputSchema.safeParse({}).success, false);
    assert.equal(triageInputSchema.safeParse({ subject: 'x' }).success, false);
    assert.equal(triageInputSchema.safeParse({ subject: '', body: 'x' }).success, false);
  });

  test('teams default to empty, so a caller that owns routing already can omit them', () => {
    const parsed = triageInputSchema.safeParse({ subject: 'Invoice', body: 'Charged twice' });
    assert.equal(parsed.success, true);
    assert.deepEqual(parsed.data.teams, []);
  });

  test('a team needs an integer id, a name and a nullable department', () => {
    const teams = [{ id: 7, name: 'Finance Ops', departmentId: 2 }, { id: 8, name: 'IT', departmentId: null }];
    assert.equal(triageInputSchema.safeParse({ subject: 's', body: 'b', teams }).success, true);
    assert.equal(triageInputSchema.safeParse({ subject: 's', body: 'b', teams: [{ id: '7', name: 'x', departmentId: null }] }).success, false);
  });
});

describe('the teamId the caller receives', () => {
  test('a team the caller offered is kept', () => {
    assert.equal(settledTriage(valid, [{ id: 7 }]).teamId, 7);
  });

  test('a team the model invented is dropped, and the rest of the answer survives', () => {
    const settled = settledTriage(valid, [{ id: 9 }]);
    assert.equal(settled.teamId, null);
    assert.equal(settled.category, 'billing');
    assert.equal(settled.confidence, 0.86);
  });

  test('nothing offered means no team', () => {
    assert.equal(settledTriage(valid, []).teamId, null);
  });
});

describe('the triage switch', () => {
  test('off unless MASTRA_TRIAGE_MODEL names a model', () => {
    assert.equal(triageModelId({}), null);
    assert.equal(triageModelId({ MASTRA_TRIAGE_MODEL: 'none' }), null);
    assert.equal(triageModelId({ MASTRA_TRIAGE_MODEL: 'OFF' }), null);
  });

  test('a malformed model id is off, not a paid call that fails every time', () => {
    assert.equal(triageModelId({ MASTRA_TRIAGE_MODEL: 'not a model!' }), null);
    assert.equal(triageModelId({ MASTRA_TRIAGE_MODEL: ' ' }), null);
  });

  test('a provider/model id turns it on, for both providers', () => {
    assert.equal(triageModelId({ MASTRA_TRIAGE_MODEL: 'openai/gpt-5-mini' }), 'openai/gpt-5-mini');
    assert.equal(triageModelId({ MASTRA_TRIAGE_MODEL: 'openrouter/openai/gpt-5-mini' }), 'openrouter/openai/gpt-5-mini');
  });

  test('the key is chosen by the model id, with the other key as fallback', () => {
    assert.equal(apiKeyForModel('openai/gpt-5-mini', { OPENAI_API_KEY: 'sk-openai' }), 'sk-openai');
    assert.equal(apiKeyForModel('openrouter/openai/gpt-5-mini', { OPENROUTER_API_KEY: 'sk-or' }), 'sk-or');
    assert.equal(apiKeyForModel('openai/gpt-5-mini', { OPENROUTER_API_KEY: 'sk-or' }), 'sk-or', 'one pasted key still works');
    assert.equal(isModelKeyConfigured('openai/gpt-5-mini', {}), false);
    assert.equal(isModelKeyConfigured('openai/gpt-5-mini', { OPENAI_API_KEY: 'sk-openai' }), true);
  });
});

describe('the triage agent', () => {
  test('has memory when a store is configured, and NO tools', async () => {
    // Tools are a decision, not an omission: the caller passes the only facts and the only teams
    // this agent may name, and it writes nothing. A tool would widen that for no gain.
    const { getTriageAgent } = await import('../src/mastra/triage/schema.ts');
    const agent = getTriageAgent({ MASTRA_TRIAGE_MODEL: 'openai/gpt-5-mini' });
    assert.ok(agent, 'the agent exists once a model is configured');
    // getMemory() is async in this Mastra version: the resolved value is the Memory, if any.
    const memory = await agent.getMemory();
    // With no store in this process (no MASTRA_DATABASE_URL) there is nothing to save to, so the
    // agent correctly runs memory-less. When a store IS configured (the container, Studio), the
    // memory must be there: memory is wired exactly when storage exists, never missing by accident.
    const expected = process.env.MASTRA_DATABASE_URL ? 'memory' : 'none';
    assert.equal(memory ? 'memory' : 'none', expected);
    const tools = agent.listTools ? await agent.listTools() : {};
    assert.deepEqual(Object.keys(tools ?? {}), [], 'the agent has no tools');
  });
});
