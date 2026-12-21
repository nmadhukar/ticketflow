import { Agent } from '@mastra/core/agent';
import { toolsForAgent } from './mcp.ts';

/**
 * Studio's Tools page, made to list TicketFlow's tools.
 *
 * The agents declare their tools as a FUNCTION (`tools: () => toolsForAgent(...)`), because a tool
 * is only discovered while a run exists. Studio's Tools page (GET /api/tools) instead asks every
 * registered agent for `agent.listTools()`, which resolves that function with NO request and NO
 * second call, and `loadRunTools` — already holding the function's value — asks again:
 *
 *   TypeError: tools is not a function      (Mastra's own providers, in Agent.listTools)
 *   → "Failed to fetch" in the Studio UI, so the page showed no tools at all.
 *
 * A function has no `Object.keys`, so that is the one shape to fix: call the agent's own tool
 * source the way Mastra does (`this.tools()`), accept both a list and a function coming back, and
 * let the agent's cache hold the result. Composed, per-instance, in index.ts after the agents exist,
 * so nothing else about an agent (its instructions, processors, memory, model) changes.
 *
 * THE AGENT IS NAMED TOO. Studio's listing routes (GET /api/agents, GET /api/agents/:agentId,
 * GET /api/agents/:agentId/tools) do not go through `listTools` at all: Mastra calls the agent's
 * raw `tools` source (`formatAgentList -> Agent.loadRunTools`), with no RequestContext and no agent
 * argument. `loadRunTools` therefore could not tell which Studio account to open a run for and
 * threw "No assistant run on this request" — the Agents table's Tools column showed "-" and the
 * Tools page was empty. The agent's tool source is wrapped here so every call carries its own
 * agent id (toolsForAgent / the AsyncLocalStorage in mcp.ts), whichever route made the call.
 *
 * Studio only lists what the LOCAL Studio is allowed to discover; every call is still authorised by
 * the app as the eval user (mcp.ts, studioRunUser). In production no Studio token exists, no caller
 * lists tools, and this changes nothing.
 */
export function listStudioTools<T extends Agent>(agent: T): T {
  const listTools = (agent as unknown as { listTools?: () => Promise<Record<string, unknown>> }).listTools;
  if (!listTools) return agent;

  /** The agent's tool source as the agent itself sees it; `undefined` when it is not a function. */
  const toolSource = (): (() => Promise<unknown>) | undefined => {
    const tools = (agent as unknown as { tools?: unknown }).tools;
    return typeof tools === 'function' ? (tools as () => Promise<unknown>) : undefined;
  };

  // Every listing call names the agent, so loadRunTools opens the right Studio run even when
  // Mastra reached the tool source directly (the raw `tools` function), not through listTools.
  // Marked once, so wrapping the same agent twice cannot nest its calls.
  const agentId = (agent as unknown as { id?: string }).id;
  if (agentId === 'ticket-assistant' || agentId === 'support-assistant') {
    const ownTools = (agent as unknown as { tools?: unknown }).tools;
    if (typeof ownTools === 'function' && !('__studioListing' in ownTools)) {
      const wrapped = (() => toolsForAgent(agentId, () => ownTools())) as unknown as (() => Promise<unknown>) & { __studioListing?: true };
      wrapped.__studioListing = true;
      (agent as unknown as { tools: unknown }).tools = wrapped;
    }
  }

  // Kept where it is, on the prototype: the override only adds the function case, so every other
  // path Mastra takes (its tool cache, object tools) still goes through the core's own code.
  type ListTools = (options?: { requestContext?: unknown }) => Promise<Record<string, unknown>>;
  const originalListTools = listTools as ListTools;
  (agent as unknown as { listTools: ListTools }).listTools = async (options = {}) => {
    const source = toolSource();
    // Mastra's own resolution (its tool cache included) for an agent whose tools are an object.
    if (!source) return originalListTools.call(agent, options);
    // Mastra calls the function once and then calls its RESULT; the second call would fail, so
    // the value it has already produced is returned instead.
    const resolved = await source();
    if (typeof resolved !== 'function') return resolved as Record<string, unknown>;
    const value = await resolved();
    if (typeof value !== 'function') return value as Record<string, unknown>;
    throw new Error('TicketFlow tool discovery returned another function instead of tools.');
  };

  return agent;
}

/** Every registered agent, so a new one on Studio's page cannot come back unlisted. */
export function listStudioToolsFor(agents: Record<string, Agent>): Record<string, Agent> {
  return Object.fromEntries(Object.entries(agents).map(([id, agent]) => [id, listStudioTools(agent)]));
}


