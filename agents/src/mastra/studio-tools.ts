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

/**
 * Studio's Tools page reads the INSTANCE registry, which `index.ts` fills at module load. That
 * boot-time fetch fails whenever the app container is not up yet (a fresh `docker compose up`,
 * a crash-restart of the app) - and the empty registry then stays empty for the life of the
 * process, because nothing ever retries: the page shows "No Tools yet" until Studio is restarted.
 *
 * This fills it ON DEMAND instead. `GET /api/tools` asks for `mastra.listTools()`; if that is
 * empty and local Studio is on (`MASTRA_STUDIO_NO_AUTH=true`), we load the tools once and add them
 * to the instance registry, then let the route answer. A failure is reported but never breaks
 * the request (the page then shows its normal empty state, not an error).
 *
 * Exported so a test can drive it with a fake mastra without booting the server.
 */
export async function ensureStudioToolsRegistered(
  mastra: {
    listTools: () => Record<string, unknown> | undefined;
    addTool: (tool: unknown, key?: string) => void;
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (env.MASTRA_STUDIO_NO_AUTH !== 'true') return false;
  // Already filled at boot (the app was reachable): nothing to do.
  if (Object.keys(mastra.listTools() ?? {}).length > 0) return true;
  try {
    const tools = await withStudioRun(undefined, () => loadRunTools());
    for (const [key, tool] of Object.entries(tools)) mastra.addTool(tool, key);
    return Object.keys(tools).length > 0;
  } catch {
    // The app is still not reachable: leave the registry as it is; the next request retries.
    return false;
  }
}

/**
 * The middleware for `GET /api/tools` that keeps the Tools page working after a bad boot.
 * Runs before Mastra's own route; a no-op unless the registry is empty.
 *
 * The instance is handed in by index.ts after `new Mastra(...)` (setStudioRegistryTarget).
 * Importing index.ts from here would be a cycle: index imports this module, and the middleware
 * would run while index is still evaluating, so the binding could be undefined.
 */
let registryTarget: {
  listTools: () => Record<string, unknown> | undefined;
  addTool: (tool: unknown, key?: string) => void;
} | undefined;

/** Called once by index.ts with the constructed Mastra instance. */
export function setStudioRegistryTarget(mastra: NonNullable<typeof registryTarget>): void {
  registryTarget = mastra;
}

export function withStudioToolsRegistered(env: NodeJS.ProcessEnv = process.env) {
  return async (c: { req: { path: string } }, next: () => Promise<void>) => {
    // Only the instance list route. Everything else passes straight through.
    if (c.req.path === '/api/tools' && registryTarget) {
      await ensureStudioToolsRegistered(registryTarget, env);
    }
    return next();
  };
}
