import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import { listStudioTools, listStudioToolsFor } from '../src/mastra/tool-listing.ts';

/**
 * The shape Studio's Tools page needs: an agent whose tools are a FUNCTION (as both TicketFlow
 * agents declare them) must answer listTools with the tools themselves. Before this, Mastra called
 * that function and then called its RESULT, so every page load ended in
 * "TypeError: tools is not a function" and the page listed nothing.
 */
const fakeAgent = (tools) => Object.assign(Object.create(Agent.prototype), { tools });

test('lists the tools of an agent that declares them as a function', async () => {
  const tools = { ticketflow_get_ticket: { id: 'get_ticket' } };
  const agent = listStudioTools(fakeAgent(() => Promise.resolve(tools)));
  assert.deepEqual(await agent.listTools(), tools);
});

test('accepts a tool source that returns another function (one call only)', async () => {
  const tools = { ticketflow_whoami: { id: 'whoami' } };
  let calls = 0;
  const source = () => {
    calls += 1;
    return Promise.resolve(calls === 1 ? () => Promise.resolve(tools) : null);
  };
  assert.deepEqual(await listStudioTools(fakeAgent(source)).listTools(), tools);
  assert.equal(calls, 1);
});

test('leaves an agent that already has an object of tools alone', async () => {
  // A real agent with object tools: Mastra's own listTools resolves them (a bare stand-in cannot:
  // its private fields belong to instances the constructor made). Only the function case differs.
  const agent = new Agent({ id: 'object-tools', name: 'Object tools', instructions: 'x', model: 'openai/gpt-4o-mini', tools: {} });
  const direct = await agent.listTools();
  assert.deepEqual(await listStudioTools(agent).listTools(), direct);
});

test('covers every agent at once', async () => {
  const agents = listStudioToolsFor({ a: fakeAgent(() => Promise.resolve({ a: 1 })), b: fakeAgent(() => Promise.resolve({ b: 2 })) });
  assert.deepEqual(await agents.a.listTools(), { a: 1 });
  assert.deepEqual(await agents.b.listTools(), { b: 2 });
});
