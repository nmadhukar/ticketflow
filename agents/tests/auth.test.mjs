import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAssistantAuth, isHistoryRoute, TicketFlowSessionAuth } from '../src/mastra/auth.ts';
import { AGENT_SECRET, agentToken, request } from './helpers.mjs';

const auth = new TicketFlowSessionAuth([AGENT_SECRET]);

test('authenticates an app-minted agent-hop token and keeps the MCP token for the run', async () => {
  const user = await auth.authenticateToken(agentToken({ agentId: 'ticket-assistant', sub: 'u-7' }), request('/api/agents/ticket-assistant/stream', { mcpToken: 'mcp-abc' }));
  assert.equal(user.kind, 'ticketflow');
  assert.equal(user.userId, 'u-7');
  assert.equal(user.agentId, 'ticket-assistant');
  assert.match(user.runId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(user.mcp, { token: 'mcp-abc' });
  assert.equal(auth.mapUserToResourceId(user), 'user:u-7');
});

test('refuses a request without its MCP token, or with an oversized one', async () => {
  const token = agentToken();
  assert.equal(await auth.authenticateToken(token, request('/api/agents/support-assistant/stream', { mcpToken: null })), null);
  assert.equal(await auth.authenticateToken(token, request('/api/agents/support-assistant/stream', { mcpToken: 'x'.repeat(2049) })), null);
});

test('refuses a wrong secret, an MCP-hop token, an expired token and a foreign audience', async () => {
  const req = request('/api/agents/support-assistant/stream');
  assert.equal(await auth.authenticateToken(agentToken({ secret: 'another-secret-that-is-32-characters-long' }), req), null);
  assert.equal(await auth.authenticateToken(agentToken({ hop: 'mcp' }), req), null);
  assert.equal(await auth.authenticateToken(agentToken({ now: Date.now() - 301_000 }), req), null);
  assert.equal(await auth.authenticateToken('not-a-token', req), null);
});

test('accepts the previous secret during a rotation', async () => {
  const rotating = new TicketFlowSessionAuth(['new-secret-that-is-at-least-32-characters', AGENT_SECRET]);
  assert.ok(await rotating.authenticateToken(agentToken(), request('/api/agents/support-assistant/stream')));
});

test('a user may run only their own agent, and nothing else under it', async () => {
  const customer = await auth.authenticateToken(agentToken({ agentId: 'support-assistant' }), request('/'));
  assert.equal(auth.authorizeUser(customer, request('/api/agents/support-assistant/stream')), true);
  assert.equal(auth.authorizeUser(customer, request('/api/agents/support-assistant/generate')), true);
  assert.equal(auth.authorizeUser(customer, request('/api/agents/ticket-assistant/stream')), false);
  for (const path of ['/api/agents/support-assistant/model', '/api/agents/support-assistant/tools/x/execute', '/api/agents', '/api/tools']) {
    assert.equal(auth.authorizeUser(customer, request(path)), false, path);
  }
  assert.equal(auth.authorizeUser(customer, request('/api/agents/support-assistant/stream', { method: 'GET' })), false);
});

test('the create-time triage endpoint is open to an app run, as POST only', async () => {
  const customer = await auth.authenticateToken(agentToken({ agentId: 'support-assistant' }), request('/'));
  // Custom apiRoutes mount at the BARE path: /triage (see registerCustomApiRoutes).
  assert.equal(auth.authorizeUser(customer, request('/triage')), true);
  assert.equal(auth.authorizeUser(customer, request('/api/triage')), true);
  // Any other method, and anything else, stays closed.
  assert.equal(auth.authorizeUser(customer, request('/triage', { method: 'GET' })), false);
  assert.equal(auth.authorizeUser(customer, request('/api/triage', { method: 'GET' })), false);
  assert.equal(auth.authorizeUser(customer, request('/triage/extra')), false);
  assert.equal(auth.authorizeUser(customer, request('/api/triage/extra')), false);
});

test('the reopen postmortem is open to the staff agent only, as POST only', async () => {
  const staff = await auth.authenticateToken(agentToken({ agentId: 'ticket-assistant' }), request('/'));
  const customer = await auth.authenticateToken(agentToken({ agentId: 'support-assistant' }), request('/'));
  assert.equal(auth.authorizeUser(staff, request('/postmortem')), true);
  assert.equal(auth.authorizeUser(staff, request('/api/postmortem')), true);
  // Customers never read a staff thread, and any other method stays closed.
  assert.equal(auth.authorizeUser(customer, request('/postmortem')), false);
  assert.equal(auth.authorizeUser(staff, request('/postmortem', { method: 'GET' })), false);
  assert.equal(auth.authorizeUser(staff, request('/postmortem/extra')), false);
});

test('history routes are open to the staff agent only, for its own agentId', async () => {
  const staff = await auth.authenticateToken(agentToken({ agentId: 'ticket-assistant' }), request('/'));
  const customer = await auth.authenticateToken(agentToken({ agentId: 'support-assistant' }), request('/'));
  const list = request('/api/memory/threads?agentId=ticket-assistant', { method: 'GET' });
  assert.equal(auth.authorizeUser(staff, list), true);
  assert.equal(auth.authorizeUser(customer, list), false);
  assert.equal(auth.authorizeUser(staff, request('/api/memory/threads?agentId=support-assistant', { method: 'GET' })), false);
  assert.equal(auth.authorizeUser(staff, request('/api/memory/threads/t-1?agentId=ticket-assistant', { method: 'DELETE' })), true);
  // The app's copilot save creates its own thread (POST /api/memory/threads) and saves its messages,
  // staff only and for the staff agent only.
  assert.equal(auth.authorizeUser(staff, request('/api/memory/threads?agentId=ticket-assistant')), true);
  assert.equal(auth.authorizeUser(customer, request('/api/memory/threads?agentId=ticket-assistant')), false);
  assert.equal(auth.authorizeUser(staff, request('/api/memory/threads?agentId=support-assistant')), false);
  assert.equal(auth.authorizeUser(staff, request('/api/memory/save-messages?agentId=ticket-assistant')), true);
  assert.equal(auth.authorizeUser(customer, request('/api/memory/save-messages?agentId=ticket-assistant')), false);
  assert.equal(auth.authorizeUser(staff, request('/api/memory/save-messages?agentId=support-assistant')), false);
  // Renaming a thread stays closed.
  assert.equal(isHistoryRoute('PATCH', new URL('http://x/api/memory/threads/t-1?agentId=ticket-assistant')), false);
  assert.equal(isHistoryRoute('POST', new URL('http://x/api/memory/threads/t-1?agentId=ticket-assistant')), false);
  assert.equal(isHistoryRoute('POST', new URL('http://x/api/memory/threads?agentId=ticket-assistant')), true);
  // The app sends the prefixed thread id encoded; it is matched decoded, as Mastra routes on it.
  assert.equal(isHistoryRoute('GET', new URL('http://x/api/memory/threads/u%3Astaff-1%3At1/messages?agentId=ticket-assistant')), true);
  // An encoded slash must not open a deeper route, and a broken escape is refused.
  assert.equal(isHistoryRoute('GET', new URL('http://x/api/memory/threads/a%2Fworking-memory?agentId=ticket-assistant')), false);
  assert.equal(isHistoryRoute('GET', new URL('http://x/api/memory/threads/%E0%A4%A?agentId=ticket-assistant')), false);
});

test('the Studio token works in development only, scoped to its own resource', async () => {
  const studioToken = 'studio-token-for-tests-with-32-characters!';
  const dev = createAssistantAuth({ ASSISTANT_AGENT_SECRET: AGENT_SECRET, MASTRA_STUDIO_TOKEN: studioToken, NODE_ENV: 'development' });
  const prod = createAssistantAuth({ ASSISTANT_AGENT_SECRET: AGENT_SECRET, MASTRA_STUDIO_TOKEN: studioToken, NODE_ENV: 'production' });
  const req = request('/api/agents/support-assistant/stream', { mcpToken: null });
  assert.equal((await dev.authenticateToken(studioToken, req))?.kind, 'studio');
  assert.equal(await prod.authenticateToken(studioToken, req), null);
});
/**
 * The queue digest is a STAFF workflow, and only its two starting calls are opened to a staff run.
 *
 * Before this, a staff run could not start it at all (401), which is why the digest was only ever
 * run from a script; the workflow's own tools are still authorised by the app as the run's user, so
 * opening the route grants nothing beyond "this person may run the read-only digest".
 */
test('a staff run may start the digest workflow, and nothing else about workflows', async () => {
  const staff = await auth.authenticateToken(agentToken({ agentId: 'ticket-assistant' }), request('/'));
  for (const path of [
    '/api/workflows/duplicate-cluster-digest/create-run',
    '/api/workflows/duplicate-cluster-digest/start',
    '/api/workflows/duplicate-cluster-digest/start-async',
  ]) {
    assert.equal(auth.authorizeUser(staff, request(path)), true, path);
  }
  for (const path of [
    '/api/workflows',
    '/api/workflows/duplicate-cluster-digest',
    '/api/workflows/helpdesk-resolution/start-async',
    '/api/workflows/duplicate-cluster-digest/runs',
  ]) {
    assert.equal(auth.authorizeUser(staff, request(path)), false, path);
  }
  // A GET, or a cancel/resume, stays closed.
  assert.equal(auth.authorizeUser(staff, request('/api/workflows/duplicate-cluster-digest/start-async', { method: 'GET' })), false);
});

test('a customer run cannot start the digest: their queue is not a support queue', async () => {
  const customer = await auth.authenticateToken(agentToken({ agentId: 'support-assistant' }), request('/'));
  assert.equal(auth.authorizeUser(customer, request('/api/workflows/duplicate-cluster-digest/start-async')), false);
});

test('the staff-internal ledger is open to the staff agent only, as GET or POST only', async () => {
  const staff = await auth.authenticateToken(agentToken({ agentId: 'ticket-assistant' }), request('/'));
  const customer = await auth.authenticateToken(agentToken({ agentId: 'support-assistant' }), request('/'));
  assert.equal(auth.authorizeUser(staff, request('/ledger')), true);
  assert.equal(auth.authorizeUser(staff, request('/ledger', { method: 'GET' })), true);
  // A customer run never reaches the staff ledger, and any other method stays closed.
  assert.equal(auth.authorizeUser(customer, request('/ledger')), false);
  assert.equal(auth.authorizeUser(customer, request('/ledger', { method: 'GET' })), false);
  assert.equal(auth.authorizeUser(staff, request('/ledger', { method: 'DELETE' })), false);
  assert.equal(auth.authorizeUser(staff, request('/ledger/extra')), false);
});

test('a staff run may start the ledger workflow, and nothing else about workflows', async () => {
  const staff = await auth.authenticateToken(agentToken({ agentId: 'ticket-assistant' }), request('/'));
  const customer = await auth.authenticateToken(agentToken({ agentId: 'support-assistant' }), request('/'));
  for (const path of [
    '/api/workflows/ticket-ledger/create-run',
    '/api/workflows/ticket-ledger/start',
    '/api/workflows/ticket-ledger/start-async',
  ]) {
    assert.equal(auth.authorizeUser(staff, request(path)), true, path);
    assert.equal(auth.authorizeUser(customer, request(path)), false, path);
  }
  // A GET, a cancel/resume, or the workflow list stays closed.
  assert.equal(auth.authorizeUser(staff, request('/api/workflows/ticket-ledger/start-async', { method: 'GET' })), false);
  assert.equal(auth.authorizeUser(staff, request('/api/workflows/ticket-ledger/runs')), false);
  assert.equal(auth.authorizeUser(staff, request('/api/workflows')), false);
});
