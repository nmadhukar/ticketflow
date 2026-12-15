import { withStudioRun } from './mcp.ts';

/**
 * Studio lists tools over Mastra's OWN routes, each of which calls listTools on its own:
 *
 *   GET /api/tools                      every agent, every tool
 *   GET /api/agents/:agentId            one agent's detail - INCLUDING its `tools` map, which the
 *                                       Agents page's Tools column counts (agents.js formatAgent)
 *   GET /api/agents                     every agent's detail (same `tools` per row)
 *   GET /api/agents/:agentId/tools      one agent's tools
 *   GET /api/agents/:agentId/tools/:id  one tool's schema
 *
 * None of them is an agent run, so TicketFlow's discovery (`loadRunTools`) would have no run to
 * act for and refuse — "No assistant run on this request", which the Studio UI showed as an empty
 * Tools page and as `-` in the Agents table (its Tools column reads `agent.tools.length`; the
 * detail route returns `{}` when listTools throws). These paths therefore open a run for the
 * request, the same way the agent's chat does (mcp.ts, studioRunUser): as the seeded eval account
 * for each side of the product, through the app's dev-only eval route.
 *
 * Only while MASTRA_STUDIO_NO_AUTH=true (local Studio exclusively; refused in production by
 * config-issues.ts). Everywhere else this is a pass-through, and the tools a run loads are still
 * filtered and authorised by the app as that user.
 */
export function withStudioToolRun(env: NodeJS.ProcessEnv = process.env) {
  return (c: { req: { path: string } }, next: () => Promise<void>) => {
    if (env.MASTRA_STUDIO_NO_AUTH !== 'true') return next();
    // /api/agents/<agent>[/tools[/<toolId>]] names one agent; /api/tools and /api/agents list both.
    const named = /^\/api\/agents\/([^/]+)(?:\/|$)/.exec(c.req.path)?.[1];
    const agentId = named === 'support-assistant' || named === 'ticket-assistant' ? named : undefined;
    return withStudioRun(agentId, next);
  };
}
