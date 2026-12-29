import { registerApiRoute } from '@mastra/core/server';
import { createAssistantAuth } from './auth.ts';
import { assistantReadiness } from './readiness.ts';
import { withStudioToolRun } from './studio-run.ts';
import { withStudioToolsRegistered } from './studio-tools.ts';
import { createTriageRoute } from './triage/route.ts';
import { createPostmortemRoute } from './postmortem/route.ts';
import { createLedgerRoute } from './ledger/route.ts';
import { createIncidentRoute } from './incident/route.ts';

/** A usable port from the environment, or the fallback. Never throws on junk. */
function readPort(raw: string | undefined, fallback: number): number {
  const value = Number.parseInt((raw ?? '').trim(), 10);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : fallback;
}

/** Options for the Mastra HTTP server; kept apart from index.ts so tests can read them. */
export function createServerConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    // 0.0.0.0 inside the container (Dockerfile); the port is never published.
    host: env.MASTRA_HOST || '127.0.0.1',
    studioHost: 'localhost',
    studioProtocol: 'http' as const,
    // 4111 by default. MASTRA_PORT lets a second copy (the plain `agents` service beside the
    // Studio one) listen on its own port instead of racing the other for the same one: whichever
    // started last used to win the host's 4111 mapping, so Studio sometimes showed the wrong
    // service. Nothing else reads it, and an unset value behaves exactly as before.
    port: readPort(env.MASTRA_PORT, 4111),
    // Local Studio only: MASTRA_STUDIO_NO_AUTH=true turns the server's auth off so the Studio UI
    // can read agents, tools, datasets and traces. It is refused in production (config-issues.ts)
    // and the port is never published outside the studio compose file, so this cannot reach a
    // deployed service. Without it, the app's own tokens are the only way in.
    ...(env.MASTRA_STUDIO_NO_AUTH === 'true' ? {} : { auth: createAssistantAuth(env) }),
    // The app calls this service server to server and Studio is served from its own origin, so
    // no cross-origin browser request is answered. With auth and no cors option Mastra would
    // reflect any Origin with credentials.
    cors: false as const,
    middleware: [
      // Studio's tool reads: GET /api/agents/:agentId (Agent detail, Tools column), GET /api/tools and
      // the single tool's schema are answered by Mastra's own routes but list tools OUTSIDE any agent
      // run, so TicketFlow's discovery would have no run to act for and listTools would throw (the
      // detail route then answers {} and the Agents table shows "-"). This makes a run for the
      // duration of the request (studio-run.ts), before those routes answer. A middleware path ends
      // in '*': '/api/tools/*' does not match the bare /api/tools itself.
      // The Tools page's list: the instance registry is filled at boot, and a boot that found the
      // app unreachable left it empty forever. This refills it on the first request instead.
      { path: '/api/tools', handler: withStudioToolsRegistered(env) },
      { path: '/api/tools/*', handler: withStudioToolRun(env) },
      // The Agents page's own reads: the list (GET /api/agents) and one agent's detail
      // (GET /api/agents/:agentId, whose `tools` map the Tools column counts). Without these the
      // detail route's listTools threw and returned {}, so the Tools column read "-" for every row.
      { path: '/api/agents', handler: withStudioToolRun(env) },
      { path: '/api/agents/*', handler: withStudioToolRun(env) },
      // The Agents page ALSO reads each row's detail: GET /api/agents/:agentId (no trailing segment).
      // Mastra's path matcher treats '/api/agents/*' as one-or-more segments, so the detail route was
      // never reached by the middleware above: its listTools threw "No assistant run on this
      // request", answered tools: {}, and the Agents table showed no tool count (the "Tools" column
      // was blank). One exact path per registered agent closes that gap permanently.
      ...['support-assistant', 'ticket-assistant', 'triage-agent'].map((agentId) => ({
        path: `/api/agents/${agentId}`,
        handler: withStudioToolRun(env),
      })),
      // Studio's MCP Servers page: the server list (GET /api/mcp/v0/servers) and one server's tools
      // (GET /api/mcp/:serverId/tools, GET /api/mcp/:serverId/tools/:toolId, resources) read the
      // remote tool catalogue OUTSIDE any agent run. Without a run the proxy's MCP discovery refused
      // ("No assistant run on this request") and the page listed the server with no tools. The
      // middleware opens the run for the request exactly as the Agents routes do.
      { path: '/api/mcp', handler: withStudioToolRun(env) },
      { path: '/api/mcp/*', handler: withStudioToolRun(env) },
    ],
    apiRoutes: [
      // Readiness, beside Mastra's own /health (liveness). Status and setting names only.
      registerApiRoute('/ready', {
        method: 'GET',
        requiresAuth: false,
        handler: async (c) => {
          const readiness = await assistantReadiness(env);
          return c.json(readiness, readiness.status === 'ready' ? 200 : 503);
        },
      }),
      // Structured triage (triage/route.ts). 404 unless MASTRA_TRIAGE_MODEL names a keyed model.
      createTriageRoute(env),
      // The reopen postmortem (postmortem/route.ts): grade the saved run that answered a ticket and
      // name one next action. 404 unless staff history is on AND a judge model is configured.
      createPostmortemRoute(env),
      // The staff-internal continuity ledger (ledger/route.ts): POST /ledger updates one ticket's
      // case file, GET /ledger reads it. Both 404 unless ASSISTANT_LEDGER_ENABLED=true.
      ...createLedgerRoute(env),
      // The Incident War Room (incident/route.ts): POST /incident runs it (suspends for approval),
      // POST /incident/:runId/resume continues after a manager's approve/reject. Same switch.
      ...createIncidentRoute(env),
    ],
  };
}
