import type { Task } from "@shared/schema";
import { agentForRole, type AssistantAgentId } from "@shared/assistant";
import { normalizeRole } from "../../permissions/roles";
import { isAssistantEnabled } from "../../assistant/config";

/**
 * Structured triage from the Mastra sidecar, for the create-time routing step.
 *
 * WHY THIS EXISTS. The app's own routing path (bedrockIntegration.classifyTicketForRouting) asks the
 * model for JSON inside a prompt, then strips a code fence, JSON.parse()s and coerces fields by hand:
 * a stray sentence before the brace, a quoted "0.8", a "teamId": "3" each throw a good answer away.
 * The sidecar exposes the SAME question with a Zod schema (agents/src/mastra/triage/route.ts), so the
 * answer is an object or an error, never a half-parsed one. This module calls that endpoint for the
 * new ticket and hands the result back to routeTicket, which still owns every decision (confidence
 * gate, live-team check, the write and its side effects).
 *
 * BEST-EFFORT, ALWAYS. It returns null - never throws - whenever the feature is off, the sidecar is
 * unreachable, the model is unkeyed, or the answer is not usable. routeTicket then falls back to its
 * own classifier, so a deployment that never enabled triage behaves exactly as before.
 *
 * OFF unless ASSISTANT_ENABLED is true (the sidecar runs at all) AND MASTRA_TRIAGE_MODEL names a model
 * (the sidecar serves /api/triage). Both are read here, per call, so a ticket never depends on state
 * captured at import.
 */

export const DEFAULT_TRIAGE_AGENT_URL = "http://127.0.0.1:4111";
/** One classification is a single short model call; this is generous, and short enough not to stall a create. */
export const DEFAULT_TRIAGE_TIMEOUT_MS = 8000;

/** The triage object the sidecar returns (agents/src/mastra/triage/schema.ts, triageSchema). */
export interface StructuredTriage {
  category: string;
  priority: string;
  sentiment: string;
  urgencyLevel: number;
  suggestedTags: string[];
  confidence: number;
  reason: string;
  needsHumanTriage: boolean;
  teamId: number | null;
}

/** What routeTicket consumes: the same shape its own classifier returns, plus the triage-only signals. */
export interface TriageRoutingInput {
  teamId: number | null;
  departmentId: number | null;
  confidence: number;
  reason: string;
  /** A person must look first (security/legal/billing dispute/unclear). Routing never auto-assigns then. */
  needsHumanTriage: boolean;
}

export function triageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isAssistantEnabled(env)) return false;
  const model = env.MASTRA_TRIAGE_MODEL?.trim().toLowerCase() ?? "";
  // Mirror the sidecar switch (triage/schema.ts triageModelId): unset, none, off - or a value that is
  // not a provider/model id - means the feature is off, so we never make a call that would 404.
  if (!model || model === "none" || model === "off") return false;
  return /^[a-z0-9-]+(\/[A-Za-z0-9._:-]+)*$/.test(model);
}

function triageAgentUrl(env: NodeJS.ProcessEnv): string {
  // The create-time job runs as staff (an agent's assistant), so the routing decision is asked of the
  // staff agent; the run's agent id only scopes the token/audience, not who is asking.
  return env.ASSISTANT_AGENT_URL?.trim() || DEFAULT_TRIAGE_AGENT_URL;
}

/** The payload the sidecar's triageInputSchema accepts. */
function toTriageRequest(task: Task, teams: Array<{ id: number; name: string; departmentId: number | null }>) {
  return {
    subject: task.title,
    // The customer's own words; never the AI-added "customer suggested this team" hint (routing
    // decides regardless, and the hint is not part of the problem statement).
    body: task.description?.trim() || task.title,
    teams: teams.map((team) => ({ id: team.id, name: team.name, departmentId: team.departmentId })),
  };
}

/** Accept only the fields we rely on, whatever the sidecar added or omitted. */
function parseTriage(value: unknown): StructuredTriage | null {
  if (!value || typeof value !== "object") return null;
  const t = value as Record<string, unknown>;
  if (typeof t.confidence !== "number" || t.confidence < 0 || t.confidence > 1) return null;
  if (typeof t.reason !== "string") return null;
  const teamId = typeof t.teamId === "number" && Number.isInteger(t.teamId) ? t.teamId : null;
  return {
    category: typeof t.category === "string" ? t.category : "other",
    priority: typeof t.priority === "string" ? t.priority : "medium",
    sentiment: typeof t.sentiment === "string" ? t.sentiment : "calm",
    urgencyLevel: typeof t.urgencyLevel === "number" ? t.urgencyLevel : 3,
    suggestedTags: Array.isArray(t.suggestedTags) ? t.suggestedTags.filter((x): x is string => typeof x === "string") : [],
    confidence: t.confidence,
    reason: t.reason,
    needsHumanTriage: t.needsHumanTriage === true,
    teamId,
  };
}

export interface TriageDeps {
  /** Mints the run's tokens (assistant/runs.ts assistantRuns()). Kept injectable for tests. */
  openRun?: (userId: string, agentId: AssistantAgentId) => { runId: string; agentToken: string; mcpToken: string; end: () => void };
  /** Reads the ticket creator's current role, or null when the row is gone. Default: storage.getUser. */
  userRole?: (userId: string) => Promise<string | null>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Ask the sidecar to classify the ticket. Returns null (never throwing) when the feature is off, the
 * sidecar is unreachable, or the answer is unusable - the caller keeps its own routing path.
 */
export async function runStructuredTriage(
  task: Task,
  teams: Array<{ id: number; name: string; departmentId: number | null }>,
  opts: TriageDeps & { env?: NodeJS.ProcessEnv } = {},
): Promise<TriageRoutingInput | null> {
  const env = opts.env ?? process.env;
  if (!triageEnabled(env)) return null;

  const userId = task.createdBy;
  if (!userId) return null;

  // The run is opened as the ticket's CREATOR: the app's run registry re-checks that the user's current
  // role maps to the agent the token names, so the agent id must be the creator's, not a guessed one.
  const role = await (opts.userRole ?? (async (id: string) => (await (await import("../../storage")).storage.getUser(id))?.role ?? null))(userId);
  const agentId = agentForRole(normalizeRole(role));
  if (!agentId) return null;

  // The run must be open in THIS process when the sidecar forwards the MCP token, and only the app
  // can open it (assistant/runs.ts). Imported lazily so modules that only describe routing never
  // touch the secret/config path (the bridge uses the same lazy import).
  let run: { agentToken: string; mcpToken: string; end: () => void };
  try {
    if (opts.openRun) {
      run = opts.openRun(userId, agentId);
    } else {
      const { assistantRuns } = await import("../../assistant/runs");
      const runs = assistantRuns();
      const tokens = runs.start(userId, agentId);
      run = { ...tokens, end: () => runs.end(tokens.runId) };
    }
  } catch {
    return null;
  }

  const fetchImpl = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TRIAGE_TIMEOUT_MS;
  try {
    // Custom apiRoutes mount at the bare path, not under /api (see server/assistant/postmortem.ts).
    const res = await fetchImpl(new URL("/triage", triageAgentUrl(env)), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${run.agentToken}`,
        "X-TicketFlow-MCP-Session": run.mcpToken,
        "content-type": "application/json",
      },
      body: JSON.stringify(toTriageRequest(task, teams)),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // 404 = the sidecar has no triage model on this deployment: a normal "off", not a fault.
    if (!res.ok) return null;
    const body = (await res.json()) as { ok?: boolean; triage?: unknown };
    if (!body || body.ok !== true) return null;
    const triage = parseTriage(body.triage);
    if (!triage) return null;
    const departmentId = triage.teamId === null ? null : (teams.find((t) => t.id === triage.teamId)?.departmentId ?? null);
    return {
      teamId: triage.teamId,
      departmentId,
      confidence: triage.confidence,
      reason: triage.reason,
      needsHumanTriage: triage.needsHumanTriage,
    };
  } catch {
    // Unreachable, timed out, or a body that was not JSON: fall back. Never log the ticket text.
    return null;
  } finally {
    run.end();
  }
}
