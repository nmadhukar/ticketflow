/**
 * The ONE model hop of the ledger: the `case-file` agent.
 *
 * NO TOOLS, on purpose — the same decision as the structured triage agent (triage/schema.ts).
 * Everything the model may use is passed in the prompt (the existing ledger + the delta rows the
 * caller already read through the app's own tools). Tools would let it read tickets the caller has
 * no right to, or write where the intent is to summarise. The structured output IS its tool.
 *
 * MADE ON FIRST USE, so the environment switch is read when the agent is asked for, not at import
 * (the same race triage/schema.ts documents between `mastra dev` building modules and loading .env).
 */
import { Agent } from '@mastra/core/agent';
import { MODEL_FORMAT, modelRouterId, readProvider } from '../config.ts';

export const LEDGER_INSTRUCTIONS = [
  'You maintain a staff-internal case file (ledger) for ONE support ticket.',
  'You never write a reply to the customer and you never decide ticket fields.',
  'Read the existing ledger (if any) and ONLY the new comments/history given.',
  'Return the updated ledger object the schema describes.',
  'Every item in openQuestions, triedAndFailed and newTimeline must cite the comment or history id it',
  'came from, exactly as { "kind": "comment" | "history", "id": <number> } from the input.',
  'Do not invent facts, people, dates or steps. If nothing new is worth recording, return the',
  'existing ledger unchanged. Keep the summary to one sentence about the state of the case now.',
  'triedAndFailed: fixes or steps that were already attempted and did not work.',
  'openQuestions: what is still unknown to the staff side. newTimeline: only the new events in order.',
  'actor is a display name only - never an email address or a user id.',
].join(' ');

/**
 * How the ledger agent's model is chosen, in order:
 *
 *   1. LEDGER_MODEL_ID, when it is a valid model id. Accepted forms, matching ASSISTANT_MODEL_FALLBACK:
 *        - `provider/model`          → used as-is (`openrouter/openai/gpt-4o-mini`, `openai/gpt-4o-mini`)
 *        - `vendor/model`            → the repo's configured provider is prefixed, exactly as the
 *                                      fallback list does (`deepseek/deepseek-chat` → `openrouter/deepseek/deepseek-chat`)
 *   2. the staff model (ASSISTANT_STAFF_MODEL / ASSISTANT_MODEL), via `modelRouterId`, which already
 *      reads ASSISTANT_MODEL_PROVIDER (default `openrouter`).
 *
 * A malformed value is ignored rather than silently switching to a paid/broken model: the staff
 * model is the default and the ledger never guesses at a provider.
 */
const KNOWN_PROVIDERS = new Set(['openrouter', 'openai']);

export function ledgerModelId(env: NodeJS.ProcessEnv = process.env): `${string}/${string}` {
  const raw = env.LEDGER_MODEL_ID?.trim() ?? '';
  if (raw && MODEL_FORMAT.test(raw)) {
    const [first, ...rest] = raw.split('/');
    // An explicit known provider (`openai/gpt-4o-mini`, `openrouter/openai/gpt-4o-mini`): keep it.
    if (KNOWN_PROVIDERS.has(first) && rest.length >= 1) return raw as `${string}/${string}`;
    // A bare vendor model (`deepseek/deepseek-chat`): the configured provider is prefixed, the same
    // rule ASSISTANT_MODEL_FALLBACK uses (openrouter/deepseek/deepseek-chat).
    return `${readProvider(env)}/${raw}` as `${string}/${string}`;
  }
  return modelRouterId('ticket-assistant', env);
}

/** The model the ledger agent is actually built with right now (for a demo/troubleshooting line). */
export function describeLedgerModel(env: NodeJS.ProcessEnv = process.env): string {
  return `LEDGER_MODEL_ID=${env.LEDGER_MODEL_ID?.trim() || '(unset)'} -> ${ledgerModelId(env)}`;
}

let ledgerAgent: Agent | undefined;
let agentFactory: ((env: NodeJS.ProcessEnv) => Agent) | null = null;

export function getLedgerAgent(env: NodeJS.ProcessEnv = process.env): Agent {
  if (agentFactory) return agentFactory(env);
  if (!ledgerAgent) {
    ledgerAgent = new Agent({
      id: 'case-file',
      name: 'TicketFlow Case File',
      description: 'Maintains the staff-internal case file (ledger) of one ticket. Writes nothing to the app.',
      model: ledgerModelId(env),
      instructions: LEDGER_INSTRUCTIONS,
    });
  }
  return ledgerAgent;
}

/** For tests / env switches: drop the cached agent so the next call reads the new environment. */
export function __resetLedgerAgentForTests(): void {
  ledgerAgent = undefined;
  agentFactory = null;
}

/** Test seam: replace the agent factory (null restores the real agent). Not used in production. */
export function __setLedgerAgentFactoryForTests(factory: ((env: NodeJS.ProcessEnv) => Agent) | null): void {
  agentFactory = factory;
}
