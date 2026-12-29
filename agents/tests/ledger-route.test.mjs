/**
 * The continuity ledger route's contract and the workflow's deterministic parsing.
 *
 * What is proven without a model, a store or the network:
 *   - /ledger is off (404) unless ASSISTANT_LEDGER_ENABLED=true, exactly as if it did not exist;
 *   - a bad body gets 400 with field paths only, never an echoed value;
 *   - a caller with no signed-in TicketFlow run gets 401;
 *   - the tool-result parser and row mappers (commentsFromTicket / historyFromRows) read the app's
 *     shapes and ignore junk.
 * The model hop and the memory write are covered by ledger-rules.test.mjs (the pure gate) and the
 * Studio demo (docs/DEMO-ledger.md).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createLedgerRoute } from '../src/mastra/ledger/route.ts';
import { __setLedgerRunnerForTests } from '../src/mastra/ledger/run.ts';
import { ledgerEnabled, ledgerRetentionDays } from '../src/mastra/ledger/config.ts';
import { ledgerRequestInput } from '../src/mastra/ledger/schema.ts';
import { readToolJson, commentsFromTicket, historyFromRows } from '../src/mastra/workflows/ticket-ledger-workflow.ts';
import { ledgerModelId, describeLedgerModel } from '../src/mastra/ledger/agent.ts';

/** Calls the route handler with a fake context: body + requestContext + json recorder. */
async function call(handler, { body = '{}', requestContext = undefined, query = {} } = {}) {
  let status = 200;
  let payload;
  const c = {
    req: {
      json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
      query: (name) => query[name],
    },
    get: (key) => (key === 'requestContext' ? requestContext : undefined),
    json: (value, code = 200) => {
      status = code;
      payload = value;
      return payload;
    },
  };
  await handler(c);
  return { status, payload };
}

function routeHandler(env) {
  // registerApiRoute returns the route definitions (path, method, handler) without a server.
  return createLedgerRoute(env).find((route) => route.method === 'POST').handler;
}

function readHandler(env) {
  return createLedgerRoute(env).find((route) => route.method === 'GET').handler;
}

const runContext = { user: { kind: 'ticketflow' } };
const fakeContext = { getRaw: (key) => (key === 'mastra__user' ? runContext.user : undefined) };

describe('the ledger route switch', () => {
  test('is off by default and only on with ASSISTANT_LEDGER_ENABLED=true', () => {
    assert.equal(ledgerEnabled({}), false);
    assert.equal(ledgerEnabled({ ASSISTANT_LEDGER_ENABLED: 'yes' }), false);
    assert.equal(ledgerEnabled({ ASSISTANT_LEDGER_ENABLED: 'true' }), true);
  });

  test('retention defaults to 30 days and accepts 1-365', () => {
    assert.equal(ledgerRetentionDays({}), 30);
    assert.equal(ledgerRetentionDays({ LEDGER_RETENTION_DAYS: '14' }), 14);
    assert.equal(ledgerRetentionDays({ LEDGER_RETENTION_DAYS: '0' }), 30);
    assert.equal(ledgerRetentionDays({ LEDGER_RETENTION_DAYS: '999' }), 30);
  });

  test('the model defaults to the staff model and LEDGER_MODEL_ID overrides it', () => {
    const env = { ASSISTANT_MODEL: 'meta-llama/llama-3.3-70b-instruct' };
    assert.equal(ledgerModelId(env), 'openrouter/meta-llama/llama-3.3-70b-instruct');
    assert.equal(ledgerModelId({ ...env, LEDGER_MODEL_ID: 'openai/gpt-4o-mini' }), 'openai/gpt-4o-mini');
    // A malformed override is ignored rather than silently switching to a paid/broken model.
    assert.equal(ledgerModelId({ ...env, LEDGER_MODEL_ID: 'bad model!' }), 'openrouter/meta-llama/llama-3.3-70b-instruct');
  });

  test('LEDGER_MODEL_ID takes OpenRouter ids in every form the repo uses', () => {
    const env = { ASSISTANT_MODEL: 'openai/gpt-4o-mini', ASSISTANT_MODEL_PROVIDER: 'openai' };
    // explicit provider/vendor/model - kept as-is, no double prefix
    assert.equal(ledgerModelId({ ...env, LEDGER_MODEL_ID: 'openrouter/openai/gpt-4o-mini' }), 'openrouter/openai/gpt-4o-mini');
    assert.equal(ledgerModelId({ ...env, LEDGER_MODEL_ID: 'openrouter/deepseek/deepseek-chat' }), 'openrouter/deepseek/deepseek-chat');
    // a bare vendor/model gets the configured provider prefixed (the ASSISTANT_MODEL_FALLBACK rule)
    assert.equal(ledgerModelId({ ...env, LEDGER_MODEL_ID: 'deepseek/deepseek-chat' }), 'openai/deepseek/deepseek-chat');
    assert.equal(
      ledgerModelId({ ...env, ASSISTANT_MODEL_PROVIDER: 'openrouter', LEDGER_MODEL_ID: 'deepseek/deepseek-chat' }),
      'openrouter/deepseek/deepseek-chat',
    );
    // the provider default is openrouter: a bare vendor model works without setting the provider
    assert.equal(ledgerModelId({ LEDGER_MODEL_ID: 'deepseek/deepseek-chat' }), 'openrouter/deepseek/deepseek-chat');
    assert.equal(ledgerModelId({ LEDGER_MODEL_ID: 'openrouter/openai/gpt-4o-mini' }), 'openrouter/openai/gpt-4o-mini');
    // the troubleshooting line names the resolved model (never a key)
    assert.match(describeLedgerModel({ LEDGER_MODEL_ID: 'openrouter/openai/gpt-4o-mini' }), /openrouter\/openai\/gpt-4o-mini/);
    // openai/gpt-4o-mini is an explicit openai provider, not a vendor model
    assert.equal(ledgerModelId({ ...env, LEDGER_MODEL_ID: 'openai/gpt-4o-mini' }), 'openai/gpt-4o-mini');
  });
});

describe('the /ledger route guard paths', () => {
  test('answers 404 when the feature is off, exactly as if the route did not exist', async () => {
    const { status, payload } = await call(routeHandler({}));
    assert.equal(status, 404);
    assert.deepEqual(payload, { error: 'ledger is not enabled' });
  });

  test('a bad body is 400 with field paths only - never the submitted value echoed back', async () => {
    const env = { ASSISTANT_LEDGER_ENABLED: 'true' };
    const { status, payload } = await call(routeHandler(env), { body: JSON.stringify({ ticketId: 'not-a-ticket' }) });
    assert.equal(status, 400);
    assert.equal(payload.error, 'invalid ledger request');
    assert.deepEqual(payload.fields, ['ticketId']);
    assert.equal(JSON.stringify(payload).includes('not-a-ticket'), false);
  });

  test('a non-JSON body is 400', async () => {
    const env = { ASSISTANT_LEDGER_ENABLED: 'true' };
    const handler = routeHandler(env);
    let status = 200;
    let payload;
    const c = {
      req: { json: async () => { throw new SyntaxError('bad json'); } },
      get: () => undefined,
      json: (value, code = 200) => { status = code; payload = value; return payload; },
    };
    await handler(c);
    assert.equal(status, 400);
    assert.equal(payload.error, 'the request body must be JSON');
  });

  test('a caller with no TicketFlow run user gets 401', async () => {
    const env = { ASSISTANT_LEDGER_ENABLED: 'true' };
    const noUser = { getRaw: () => undefined };
    const { status, payload } = await call(routeHandler(env), { body: JSON.stringify({ ticketId: 151 }), requestContext: noUser });
    assert.equal(status, 401);
    assert.deepEqual(payload, { error: 'unauthorized' });
    // A Studio user is not a TicketFlow run either.
    const studio = { getRaw: () => ({ kind: 'studio', id: 'studio' }) };
    const studioCall = await call(routeHandler(env), { body: JSON.stringify({ ticketId: 151 }), requestContext: studio });
    assert.equal(studioCall.status, 401);
  });

  test('the request schema takes a numeric id or a ticket number, nothing else', () => {
    assert.equal(ledgerRequestInput.safeParse({ ticketId: 151 }).success, true);
    assert.equal(ledgerRequestInput.safeParse({ ticketId: 'TKT-2026-0151' }).success, true);
    assert.equal(ledgerRequestInput.safeParse({ ticketId: 'TKT-2026-0151', extra: 1 }).success, false);
    assert.equal(ledgerRequestInput.safeParse({ ticketId: '151' }).success, false, 'a numeric string is not an id');
    assert.equal(ledgerRequestInput.safeParse({ ticketId: 0 }).success, false);
    assert.equal(ledgerRequestInput.safeParse({}).success, false);
  });

  test('GET /ledger is off (404) when the switch is off, 401 without a run user, 400 on a bad query', async () => {
    const off = await call(readHandler({}), { query: { ticketId: '151' }, requestContext: fakeContext });
    assert.equal(off.status, 404);
    const env = { ASSISTANT_LEDGER_ENABLED: 'true' };
    const anon = await call(readHandler(env), { query: { ticketId: '151' } });
    assert.equal(anon.status, 401);
    const bad = await call(readHandler(env), { query: { ticketId: 'abc' }, requestContext: fakeContext });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.payload.fields, ['ticketId']);
    // No store in a unit test: an existing ticket with no ledger answers "no ledger", never an empty ok.
    const none = await call(readHandler(env), { query: { ticketId: '151' }, requestContext: fakeContext });
    assert.equal(none.status, 200);
    assert.deepEqual(none.payload, { available: false, unavailable: 'no ledger' });
  });

  test('a signed-in staff run gets the workflow result back as { ok: true, ... }', async () => {
    const env = { ASSISTANT_LEDGER_ENABLED: 'true' };
    const ledger = {
      version: 1, ticketNumber: 'TKT-2026-0151', ticketId: 151, updatedAt: '2026-12-09T10:00:00.000Z',
      lastEventId: 4, summary: 'Export times out.', currentHypothesis: null, nextBestStep: null,
      openQuestions: [], triedAndFailed: [], timeline: [],
    };
    let seen;
    __setLedgerRunnerForTests(async (ticketId, requestContext) => {
      seen = { ticketId, requestContext };
      return { ticketId: 151, ticketNumber: 'TKT-2026-0151', changed: true, ledger };
    });
    try {
      const { status, payload } = await call(routeHandler(env), { body: JSON.stringify({ ticketId: 'TKT-2026-0151' }), requestContext: fakeContext });
      assert.equal(status, 200);
      assert.equal(payload.ok, true);
      assert.equal(payload.changed, true);
      assert.equal(payload.ledger.ticketNumber, 'TKT-2026-0151');
      assert.equal(seen.ticketId, 'TKT-2026-0151');
      assert.equal(seen.requestContext, fakeContext, 'the caller\'s run context is what authorises the tool reads');
    } finally {
      __setLedgerRunnerForTests(null);
    }
  });

  test('a workflow failure is a 502 with the error type only, never a stack trace or ticket text', async () => {
    const env = { ASSISTANT_LEDGER_ENABLED: 'true' };
    __setLedgerRunnerForTests(async () => { throw new TypeError('get_ticket returned no ticket for TKT-2026-9999'); });
    try {
      const { status, payload } = await call(routeHandler(env), { body: JSON.stringify({ ticketId: 9999 }), requestContext: fakeContext });
      assert.equal(status, 502);
      assert.equal(payload.error, 'the ledger could not be updated');
      assert.equal(payload.reason, 'TypeError');
      assert.equal(JSON.stringify(payload).includes('TKT-2026-9999'), false);
    } finally {
      __setLedgerRunnerForTests(null);
    }
  });
});

describe('reading the app tools\' JSON', () => {
  const mcpResult = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

  test('reads an MCP tool result ({ content: [{ text: "{...}" }] })', () => {
    const parsed = readToolJson(mcpResult({ id: 151, ticketNumber: 'TKT-2026-0151', title: 'Invoice export fails' }));
    assert.deepEqual(parsed, { id: 151, ticketNumber: 'TKT-2026-0151', title: 'Invoice export fails' });
  });

  test('finds the JSON in a nested tool result and ignores non-JSON text parts', () => {
    const chunk = {
      content: [{ type: 'text', text: 'note before' }, { type: 'text', text: '{"id":7,"ticketNumber":"TKT-2026-0007"}' }],
    };
    assert.deepEqual(readToolJson(chunk), { id: 7, ticketNumber: 'TKT-2026-0007' });
    assert.equal(readToolJson({ content: [{ type: 'text', text: 'not json at all' }] }), null);
    assert.equal(readToolJson(null), null);
  });

  test('commentsFromTicket reads the app comment shape and skips junk rows', () => {
    const rows = commentsFromTicket({
      comments: [
        { id: 3, content: 'Still timing out.', createdAt: '2026-12-02T10:00:00.000Z', user: { firstName: 'Ada', lastName: 'Lovelace' } },
        { id: 4, content: 'Tried the template again.', createdAt: '2026-12-03T10:00:00.000Z', user: {} },
        { id: 'nope', content: 'ignored' },
      ],
    });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].id, 3);
    assert.equal(rows[0].actor, 'Ada Lovelace');
    assert.equal(rows[0].at, '2026-12-02T10:00:00.000Z');
    assert.equal(rows[1].actor, 'system', 'a user with no name falls back to system');
  });

  test('historyFromRows reads the app history shape into a readable change line', () => {
    const rows = historyFromRows([
      { id: 2, action: 'updated', field: 'status', oldValue: 'open', newValue: 'in_progress', createdAt: '2026-12-01T09:00:00.000Z', user: { firstName: 'Ada', lastName: 'Lovelace' } },
      { id: 3, createdAt: 'bad date' },
      { nope: true },
    ]);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].id, 2);
    assert.match(rows[0].text, /status: open → in_progress/);
    assert.equal(rows[0].actor, 'Ada Lovelace');
    assert.equal(rows[1].at, new Date(0).toISOString(), 'an unreadable date becomes the epoch, not a crash');
  });
});

describe('apply-ledger short-circuits when there is nothing new to record', () => {
  // The workflow steps are driven directly with a fake tool reader, so no MCP, no DB, no model.
  const fakeTicket = (over = {}) => ({
    id: 1,
    ticketNumber: 'TKT-2099-0001',
    title: 'VPN drops',
    description: 'VPN drops hourly',
    status: 'open',
    priority: 'medium',
    category: 'bug',
    comments: [],
    ...over,
  });
  const fakeHistory = (history = []) => ({ history });
  const mcp = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

  test('a ticket with no comments and no history makes no model call and writes no ledger', async () => {
    const workflow = await import('../src/mastra/workflows/ticket-ledger-workflow.ts');
    const { __setLedgerToolReaderForTests } = await import('../src/mastra/digest-tools.ts');
    __setLedgerToolReaderForTests(async (toolName) => (toolName === 'get_ticket' ? mcp(fakeTicket()) : mcp(fakeHistory([]))));
    let modelCalled = false;
    const { __setLedgerAgentFactoryForTests } = await import('../src/mastra/ledger/agent.ts');
    __setLedgerAgentFactoryForTests(() => {
      modelCalled = true;
      throw new Error('the model must not be called when the delta is empty');
    });
    try {
      const read = await workflow.readTicket.execute({ inputData: { ticketId: 1 } });
      const extracted = await workflow.extractEvent.execute({ inputData: read });
      assert.equal(extracted.empty, true);
      const applied = await workflow.applyLedger.execute({ inputData: extracted });
      assert.equal(modelCalled, false, 'no model call on an empty delta');
      assert.equal(applied.update, null);
      assert.equal(applied.failed, false);
      const validated = await workflow.validateLedgerStep.execute({ inputData: applied });
      assert.equal(validated.ledger, null, 'a first build with no rows creates no ledger');
      assert.equal(validated.changed, false);
      const written = await workflow.writeLedger.execute({ inputData: validated });
      assert.equal(written.changed, false);
      assert.equal(written.ledger, null);
      assert.equal(written.ticketNumber, 'TKT-2099-0001');
    } finally {
      __setLedgerToolReaderForTests(null);
      __setLedgerAgentFactoryForTests(null);
    }
  });
});
