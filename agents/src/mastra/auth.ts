import {
  CompositeAuth,
  MastraAuthProvider,
  SimpleAuth,
  type IMastraAuthProvider,
} from '@mastra/core/server';
import { readAgentSecrets } from './config.ts';
import { verifyAgentToken, type AgentId } from './session-token.ts';

/**
 * Authentication for the Mastra server.
 *
 * TicketFlow's app calls this sidecar for a signed-in user with two headers:
 *
 *   Authorization: Bearer <agent-hop token>   verified here (session-token.ts)
 *   X-TicketFlow-MCP-Session: <MCP-hop token> opaque here: forwarded on every MCP call
 *
 * The user is then the token's subject, for the token's agent and run only. Studio (local
 * development) uses its own static token. Anything else is refused, so reaching this port
 * grants nothing.
 */

/** Mastra's reserved request-context key for the authenticated user. */
export const MASTRA_USER_CONTEXT_KEY = 'mastra__user';
export const MCP_SESSION_HEADER = 'x-ticketflow-mcp-session';
/** Generous for an opaque base64url token; anything longer is not one of ours. */
const MAX_MCP_TOKEN_LENGTH = 2048;

export type AssistantUser =
  | {
      kind: 'ticketflow';
      id: string;
      userId: string;
      agentId: AgentId;
      runId: string;
      /** The MCP-hop token for this request. Replaced in place when renewed. */
      mcp: { token: string };
    }
  | { kind: 'studio'; id: 'studio' };

export function isTicketFlowUser(user: unknown): user is Extract<AssistantUser, { kind: 'ticketflow' }> {
  return !!user && typeof user === 'object' && (user as { kind?: unknown }).kind === 'ticketflow';
}

/** The local Studio user, signed in with MASTRA_STUDIO_TOKEN. Never present in production. */
export function isStudioUser(user: unknown): user is Extract<AssistantUser, { kind: 'studio' }> {
  return !!user && typeof user === 'object' && (user as { kind?: unknown }).kind === 'studio';
}

function rawRequest(request: unknown): Request | undefined {
  if (request instanceof Request) return request;
  const raw = (request as { raw?: unknown } | null)?.raw;
  return raw instanceof Request ? raw : undefined;
}

/** The only agent with saved conversations (staff history). */
export const HISTORY_AGENT_ID: AgentId = 'ticket-assistant';
const THREAD_ID = '[A-Za-z0-9_:.-]{1,200}';

/**
 * The memory routes a staff user's own History needs, and no others: list, read, create (for the
 * app's copilot save), read messages, save messages and delete their threads. Mastra scopes each to
 * the caller (mapUserToResourceId) and refuses another user's thread; renaming or cloning threads
 * stays closed. The app calls these on the user's behalf; the browser never reaches this service.
 */
const HISTORY_ROUTES: Array<[method: string, path: RegExp]> = [
  ['GET', /^\/api\/memory\/threads$/],
  ['GET', new RegExp(`^/api/memory/threads/${THREAD_ID}$`)],
  ['GET', new RegExp(`^/api/memory/threads/${THREAD_ID}/messages$`)],
  ['DELETE', new RegExp(`^/api/memory/threads/${THREAD_ID}$`)],
  // The in-app copilot (Ask AI) runs in the APP process, not here, so its turn is saved into this
  // sidecar's memory by the app after the turn - under the same user:<id> / u:<id>:<thread> keys
  // the History page and the reopen postmortem read. Staff only (isHistoryRoute's agentId), and
  // Mastra's own route scopes the write to the authenticated user's resource.
  ['POST', /^\/api\/memory\/save-messages$/],
  // The same save creates the thread first: POST /api/memory/threads with threadId = u:<user>:<thread>
  // (memory.ts). Staff only, and Mastra sets the resource from the token (effectiveResourceId) - a
  // body naming another resource is refused by Mastra's own route (403). The History page never
  // creates threads; this one does, for the copilot's own conversation only. Renaming/cloning stay
  // closed.
  ['POST', /^\/api\/memory\/threads$/],
];

export function isHistoryRoute(method: string, url: URL): boolean {
  if (url.searchParams.get('agentId') !== HISTORY_AGENT_ID) return false;
  // Matched decoded, as Mastra decodes the :threadId it routes on: the app sends "u%3A<user>%3A<id>".
  // A path that does not decode is refused.
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }
  return HISTORY_ROUTES.some(([m, path]) => m === method.toUpperCase() && path.test(pathname));
}

/**
 * A run of the user's own agent and nothing else under it: POST …/model would change the model
 * for every user, …/tools/:id/execute would skip the agent, and so on.
 */
const RUN_ROUTES = ['stream', 'generate'];

/** The one workflow a staff run may drive, and only the two calls that START it (never a cancel,
 * a resume of someone else's run, or the workflow list). */
export const DIGEST_WORKFLOW_ID = 'duplicate-cluster-digest';
const digestRoot = `/api/workflows/${DIGEST_WORKFLOW_ID}`;

/** The Incident War Room a staff run may drive: the same starting calls (never a cancel or a
 *  raw resume - resume goes through POST /incident/:runId/resume, which validates the approval). */
export const INCIDENT_WORKFLOW_ID = 'incident-war-room';
const incidentRoot = `/api/workflows/${INCIDENT_WORKFLOW_ID}`;
export function isIncidentWorkflowRoute(method: string, url: URL): boolean {
  return (
    method.toUpperCase() === 'POST' &&
    [`${incidentRoot}/create-run`, `${incidentRoot}/start`, `${incidentRoot}/start-async`].includes(url.pathname)
  );
}

/** POST /api/workflows/duplicate-cluster-digest/{create-run,start,start-async} */
export function isDigestWorkflowRoute(method: string, url: URL): boolean {
  return (
    method.toUpperCase() === 'POST' &&
    [`${digestRoot}/create-run`, `${digestRoot}/start`, `${digestRoot}/start-async`].includes(url.pathname)
  );
}

/** The continuity ledger workflow a staff run may start: the same three starting calls, nothing else. */
export const LEDGER_WORKFLOW_ID = 'ticket-ledger';
const ledgerRoot = `/api/workflows/${LEDGER_WORKFLOW_ID}`;
export function isLedgerWorkflowRoute(method: string, url: URL): boolean {
  return (
    method.toUpperCase() === 'POST' &&
    [`${ledgerRoot}/create-run`, `${ledgerRoot}/start`, `${ledgerRoot}/start-async`].includes(url.pathname)
  );
}

/**
 * The app's signal hop (server/assistant/signals.ts): when a ticket changes while a run is mid-turn,
 * the app sends that run one reminder, so the agent re-reads it instead of answering from a snapshot.
 * It is the user's own agent and the user's own run (the token names both), so it is the same reach
 * as `stream` - nothing new is opened. A body that names anyone else is refused by Mastra itself.
 */
const SIGNAL_ROUTES = ['signals'];

export class TicketFlowSessionAuth extends MastraAuthProvider<AssistantUser> {
  private readonly secrets: string[];

  constructor(secrets: string[]) {
    super({
      name: 'ticketflow-assistant-session',
      // Passed as an option: the base constructor assigns this from its options, which would
      // shadow a subclass method. Memory is scoped to this resource, so it is the isolation.
      mapUserToResourceId: (user: AssistantUser) => (isTicketFlowUser(user) ? `user:${user.userId}` : undefined),
    });
    this.secrets = secrets.filter(Boolean);
  }

  async authenticateToken(token: string, request: Parameters<MastraAuthProvider['authenticateToken']>[1]): Promise<AssistantUser | null> {
    const verified = verifyAgentToken(token, this.secrets);
    if (!verified.ok) return null;
    const mcpToken = rawRequest(request)?.headers.get(MCP_SESSION_HEADER)?.trim();
    // Without its MCP token the run could not call a single tool as this user.
    if (!mcpToken || mcpToken.length > MAX_MCP_TOKEN_LENGTH) return null;
    return {
      kind: 'ticketflow',
      id: `user:${verified.claims.sub}`,
      userId: verified.claims.sub,
      agentId: verified.agentId,
      runId: verified.claims.jti,
      mcp: { token: mcpToken },
    };
  }

  authorizeUser(user: AssistantUser, request: Parameters<MastraAuthProvider['authorizeUser']>[1]): boolean {
    if (!isTicketFlowUser(user)) return false;
    const raw = rawRequest(request);
    if (!raw) return false;
    const url = new URL(raw.url);
    const method = raw.method.toUpperCase();
    const agentRoot = `/api/agents/${user.agentId}`;
    if (method === 'POST' && RUN_ROUTES.some((route) => url.pathname === `${agentRoot}/${route}`)) {
      return true;
    }
    if (method === 'POST' && SIGNAL_ROUTES.some((route) => url.pathname === `${agentRoot}/${route}`)) {
      return true;
    }
    // The queue digest workflow (workflows/duplicate-cluster-workflow.ts): a STAFF run may start it,
    // and nothing else about workflows is opened. The digest only reads, as this person, and its own
    // steps call the tools with this run's context - so the app's visibility rule still decides what
    // it can see. A customer run is refused here: its queue is not a support queue.
    if (user.agentId === HISTORY_AGENT_ID && isDigestWorkflowRoute(method, url)) return true;
    // The continuity ledger workflow (workflows/ticket-ledger-workflow.ts): a STAFF run may start
    // the ledger update for a ticket, nothing else about workflows. Same rule as the digest.
    if (user.agentId === HISTORY_AGENT_ID && isLedgerWorkflowRoute(method, url)) return true;
    // The Incident War Room (incident/route.ts): staff only, POST on /incident (start) or
    // /incident/:runId/resume (approval), plus the workflow's starting calls. The route answers
    // 404 while the shared ledger switch is off, so this opens no door an operator did not open.
    if (
      user.agentId === HISTORY_AGENT_ID &&
      raw.method.toUpperCase() === 'POST' &&
      (url.pathname === '/incident' ||
        url.pathname === '/api/incident' ||
        /^\/(?:api\/)?incident\/[^/]+\/resume$/.test(url.pathname))
    ) {
      return true;
    }
    if (user.agentId === HISTORY_AGENT_ID && isIncidentWorkflowRoute(method, url)) return true;
    // The create-time structured triage endpoint (triage/route.ts). The app calls it for a new ticket
    // as the signed-in user; the agent token it presents already names that user and run. The route
    // itself refuses with 404 when MASTRA_TRIAGE_MODEL is unset, so this only opens a closed door
    // that an opted-in deployment means to open.
    // Custom apiRoutes mount at the bare path: /triage, not /api/triage (registerCustomApiRoutes
    // registers this.app[method](route.path) without the /api prefix).
    if (raw.method.toUpperCase() === 'POST' && (url.pathname === '/triage' || url.pathname === '/api/triage')) {
      return true;
    }
    // The reopen postmortem (postmortem/route.ts): the staff agent grades the saved run behind one
    // ticket. Staff only (it reads a staff thread), POST only, and the route itself answers 404 when
    // history or the judge model is off - so this opens no door an operator did not open.
    // Same bare-path rule as /triage: the route mounts at /postmortem. /api/postmortem is kept for
    // callers that predate this fix; it is unreachable, so letting it through costs nothing.
    if (
      user.agentId === HISTORY_AGENT_ID &&
      raw.method.toUpperCase() === 'POST' &&
      (url.pathname === '/postmortem' || url.pathname === '/api/postmortem')
    ) {
      return true;
    }
    // The staff-internal continuity ledger (ledger/route.ts): staff only, POST (update) or GET
    // (read) only, and the route itself answers 404 while ASSISTANT_LEDGER_ENABLED is off. It
    // reads the ticket as this run's user through the app's own MCP tools, so the app's visibility
    // rule still decides what it sees. The POST also runs the workflow as the AI system user's run.
    if (
      user.agentId === HISTORY_AGENT_ID &&
      ['POST', 'GET'].includes(raw.method.toUpperCase()) &&
      (url.pathname === '/ledger' || url.pathname === '/api/ledger')
    ) {
      return true;
    }
    return user.agentId === HISTORY_AGENT_ID && isHistoryRoute(raw.method, url);
  }
}

/**
 * CompositeAuth takes no options, so a composite is subclassed to allow the Studio user.
 *
 * Its own authorizeUser delegates to the provider that authenticated the user, and SimpleAuth's
 * default refuses every route: with a correct MASTRA_STUDIO_TOKEN, local Studio still got 401 on
 * every page. A Studio user exists only when that token is configured, it is never configured in
 * production (config-issues.ts refuses it), and it is still scoped to its own memory resource
 * (mapUserToResourceId above), so allowing it here grants exactly the local Studio it was made for.
 */
class AssistantAuth extends CompositeAuth {
  override async authorizeUser(user: unknown, request: Parameters<IMastraAuthProvider['authorizeUser']>[1]): Promise<boolean> {
    if (isStudioUser(user)) return true;
    return super.authorizeUser(user, request);
  }
}

export function createAssistantAuth(env: NodeJS.ProcessEnv = process.env): CompositeAuth {
  const providers: IMastraAuthProvider[] = [new TicketFlowSessionAuth(readAgentSecrets(env))];
  const studioToken = env.MASTRA_STUDIO_TOKEN?.trim();
  // server-config.ts refuses a Studio token in production and a weak one anywhere.
  if (studioToken && env.NODE_ENV !== 'production') {
    providers.push(
      new SimpleAuth<AssistantUser>({
        tokens: { [studioToken]: { kind: 'studio', id: 'studio' } },
        // Without a resource Mastra leaves memory unfiltered, so the Studio token could list,
        // read and delete every user's saved conversations. Its own resource limits it.
        mapUserToResourceId: () => 'studio',
      }),
    );
  }
  return new AssistantAuth(providers);
}
