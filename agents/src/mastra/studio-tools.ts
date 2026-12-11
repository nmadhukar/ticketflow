import { loadRunTools, withStudioRun } from './mcp.ts';

/**
 * Studio's Tools page, local Studio only.
 *
 * The agents declare their tools as a FUNCTION, so a run resolves them and every call is
 * authorised as the signed-in user. Studio's Tools page instead reads the INSTANCE registry,
 * `new Mastra({ tools })`, which this service leaves empty on purpose in production: listing the
 * TicketFlow tools there would advertise (and let Studio execute) endpoints a production instance
 * has no standing access to.
 *
 * Local Studio is the difference: with MASTRA_STUDIO_NO_AUTH=true (docker-compose.studio.yml only,
 * refused in production by config-issues.ts) Studio already opens a run as the seeded eval account
 * to prove the tools (mcp.ts, studioRunUser). This module reuses that same run and returns the very
 * tools the agents would load - `toolFromDefinition` already builds real Mastra ToolActions - so the
 * page lists what the agents can call, and executing one still goes through the app as that user.
 *
 * It returns {} everywhere except local Studio, and never fails startup: any error fetching the
 * tools is returned as a one-line warning and the instance starts with no instance-level tools,
 * exactly as before.
 */
export async function studioToolRegistry(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ tools: Record<string, unknown>; problem?: string }> {
  if (env.MASTRA_STUDIO_NO_AUTH !== 'true') return { tools: {} };
  try {
    // agentId undefined: Studio's page lists both agents' tools, one name per tool.
    const tools = await withStudioRun(undefined, () => loadRunTools());
    // loadRunTools builds each tool with MCPClient.toolFromDefinition, so each is a Mastra tool.
    return { tools: tools as Record<string, unknown> };
  } catch (error) {
    // Never stop startup: the app may still be booting. One line, no secrets.
    const name = error instanceof Error ? error.name : 'Error';
    const problem = `[ticketflow-agents] Studio tool listing unavailable (${name}); the Tools page will be empty until the app is reachable.`;
    console.warn(problem);
    return { tools: {}, problem };
  }
}
