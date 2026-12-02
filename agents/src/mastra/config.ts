import type { AgentId } from './session-token.ts';

/**
 * Sidecar settings, read from the environment. Validation that must stop the service lives in
 * server-config.ts (agentsConfigIssues); this file only parses.
 */

/** The model providers this sidecar supports, and the key each one needs. */
export const PROVIDER_KEYS = {
  openrouter: 'OPENROUTER_API_KEY',
  openai: 'OPENAI_API_KEY',
} as const;
export type ModelProvider = keyof typeof PROVIDER_KEYS;

/**
 * The key for a model id, falling back to the other provider's key when it is the only one set (the
 * rule server/services/ai/modelProvider.ts already applies): one pasted key still works.
 */
export function apiKeyForModel(modelId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const provider: ModelProvider = modelId.includes('/') && !/^(gpt-|chatgpt-|o[1-9]([-.]|$))/i.test(modelId) ? 'openrouter' : 'openai';
  const own = trimmed(env, PROVIDER_KEYS[provider]);
  const other = trimmed(env, PROVIDER_KEYS[provider === 'openai' ? 'openrouter' : 'openai']);
  return own || other || undefined;
}

/** True when some key would answer a call to this model. Never returns the key itself. */
export function isModelKeyConfigured(modelId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return apiKeyForModel(modelId, env) !== undefined;
}

export const DEFAULT_PROVIDER: ModelProvider = 'openrouter';
/** The provider's own model id (OpenRouter: "vendor/model"). */
export const DEFAULT_MODEL = 'openai/gpt-5-mini';
export const MODEL_FORMAT = /^[a-z0-9-]+(\/[A-Za-z0-9._:-]+)*$/;

/** Per-agent model overrides; unset means ASSISTANT_MODEL. */
export const AGENT_MODEL_SETTINGS: Record<AgentId, string> = {
  'support-assistant': 'ASSISTANT_SUPPORT_MODEL',
  'ticket-assistant': 'ASSISTANT_STAFF_MODEL',
};

/** Local development default: the app's internal listener on this machine. */
const DEV_MCP_URL = 'http://127.0.0.1:5100/internal/mcp';

function trimmed(env: NodeJS.ProcessEnv, name: string): string {
  return env[name]?.trim() ?? '';
}

export function readProvider(env: NodeJS.ProcessEnv = process.env): string {
  return trimmed(env, 'ASSISTANT_MODEL_PROVIDER') || DEFAULT_PROVIDER;
}

/** The provider's model id for an agent: its override, else ASSISTANT_MODEL, else the default. */
export function readModel(agentId: AgentId, env: NodeJS.ProcessEnv = process.env): string {
  return trimmed(env, AGENT_MODEL_SETTINGS[agentId]) || trimmed(env, 'ASSISTANT_MODEL') || DEFAULT_MODEL;
}

/** Mastra's model-router id, "provider/model": the only place the two are joined. */
export function modelRouterId(agentId: AgentId, env: NodeJS.ProcessEnv = process.env): `${string}/${string}` {
  return `${readProvider(env)}/${readModel(agentId, env)}`;
}

export function readMcpUrl(env: NodeJS.ProcessEnv = process.env): string {
  return trimmed(env, 'ASSISTANT_MCP_URL') || DEV_MCP_URL;
}

/**
 * The agent's model WITH its fallbacks, as Mastra accepts either way: one router id, or an object
 * `{ id, fallback? }`. A list means a rate-limited or unavailable primary switches over instead of
 * failing the run, which is what keeps a demo alive when the key's quota runs out.
 *
 * Sources, in order: the agent's own `ASSISTANT_<AGENT>_MODEL_FALLBACK` (comma separated), then
 * `ASSISTANT_MODEL_FALLBACK`. A fallback equal to the primary is dropped by Mastra itself.
 */
export function agentModelWithFallback(
  agentId: AgentId,
  env: NodeJS.ProcessEnv = process.env,
): `${string}/${string}` | { id: `${string}/${string}`; fallback: Array<`${string}/${string}`> } {
  const primary = modelRouterId(agentId, env);
  const override = AGENT_MODEL_SETTINGS[agentId];
  const raw = trimmed(env, `${override}_FALLBACK`) || trimmed(env, 'ASSISTANT_MODEL_FALLBACK');
  const fallback = raw
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean)
    // A bare vendor model gets the configured provider; an explicit "provider/model" is kept.
    .map((m) => (m.includes('/') ? m : `${readProvider(env)}/${m}`))
    .filter((m, i, all) => m !== primary && all.indexOf(m) === i)
    .map((m) => m as `${string}/${string}`);
  return fallback.length > 0 ? { id: primary, fallback } : primary;
}

/**
 * Saved staff conversations: on only with ASSISTANT_STAFF_HISTORY=true, the same switch the app
 * reads (it then sends only each new message, as memory holds the rest). They are stored through
 * MASTRA_DATABASE_URL, the assistant's own role and `mastra` schema
 * (scripts/db/provision-assistant-db.mjs). Customers' conversations are never saved.
 */
export function staffHistoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ASSISTANT_STAFF_HISTORY === 'true';
}

export function readStorageUrl(env: NodeJS.ProcessEnv = process.env): string {
  return trimmed(env, 'MASTRA_DATABASE_URL');
}

export const STORAGE_SCHEMA = 'mastra';
export const DEFAULT_HISTORY_RETENTION_DAYS = 30;

export function readRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = trimmed(env, 'ASSISTANT_HISTORY_RETENTION_DAYS');
  return raw ? Number(raw) : DEFAULT_HISTORY_RETENTION_DAYS;
}

/**
 * The model an LLM judge grades with (evaluation/judges.ts). A judge is an ordinary agent hop, so
 * it must be a `provider/model` id the sidecar's own provider can serve; the default is the agent's
 * own model, which is always configured. `..._JUDGE_MODEL=none` turns every judge off: the
 * deterministic scorers keep grading, and nothing is spent on a second model call.
 */
export function readJudgeModel(env: NodeJS.ProcessEnv = process.env, agentId: AgentId = 'ticket-assistant'): string | null {
  const raw = trimmed(env, 'ASSISTANT_JUDGE_MODEL');
  if (raw.toLowerCase() === 'none' || raw.toLowerCase() === 'off') return null;
  // A bad value falls back to the agent's model instead of stopping the service: a judge is an
  // eval-time extra, and the deterministic scorers do not depend on it.
  return raw && MODEL_FORMAT.test(raw) ? raw : modelRouterId(agentId, env);
}

/** Current ASSISTANT_AGENT_SECRET first, then the previous one during a rotation. */
export function readAgentSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const current = trimmed(env, 'ASSISTANT_AGENT_SECRET');
  if (!current) return [];
  const previous = trimmed(env, 'ASSISTANT_AGENT_SECRET_PREVIOUS');
  return previous ? [current, previous] : [current];
}
