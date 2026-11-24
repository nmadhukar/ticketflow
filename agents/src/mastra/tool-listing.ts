import { Agent } from '@mastra/core/agent';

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

  // Kept where it is, on the prototype: the override only adds the function case, so every other
  // path Mastra takes (its tool cache, object tools) still goes through the core's own code.
  type ListTools = (options?: { requestContext?: unknown }) => Promise<Record<string, unknown>>;
  const original = listTools as ListTools;
  (agent as unknown as { listTools: ListTools }).listTools = async (options = {}) => {
    const source = toolSource();
    // Mastra's own resolution (its tool cache included) for an agent whose tools are an object.
    if (!source) return original.call(agent, options);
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


