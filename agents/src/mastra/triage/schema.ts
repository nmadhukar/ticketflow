/**
 * Structured output for triage: one Zod schema, one JSON object, no parsing.
 *
 * The app's create-time agent classifies a ticket and asks the model for JSON, then strips a code
 * fence, JSON.parse()s it and coerces four fields by hand (server/services/ai/bedrockIntegration.ts
 * classifyTicketForRouting). Every one of those steps is a way for a good answer to be thrown away:
 * a stray sentence before the brace, "0.8" quoted, "teamId": "3".
 *
 * Here the same question is asked with a schema instead of a prompt, so the answer is an object or
 * a thrown error and nothing in between. Two rules keep it safe:
 *
 *   - every enum is closed: the model cannot invent a team name or a category, because the schema
 *     does not have one;
 *   - a confidence is a number from 0 to 1, so the app's ROUTING_MIN_CONFIDENCE still decides
 *     whether a weak guess may move a ticket.
 *
 * Off by default. A second model hop costs money, and the app already routes tickets through its own
 * path; this runs only when MASTRA_TRIAGE_MODEL names a model (see triageModelId).
 */
import { Agent } from '@mastra/core/agent';
import { z } from 'zod';
import { triageMemory } from '../storage.ts';
/** Re-exported so the route reads the same memory the agent was built with (never a second one). */
export { triageMemory };

/** The categories the app's own routing prompt uses (bedrockIntegration.ts buildTicketRoutingPrompt). */
export const TRIAGE_CATEGORIES = ['billing', 'bug', 'access', 'hardware', 'other'] as const;
export const TRIAGE_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;

/** How a reply should be worded, for the UI badge. Derived from the text, nothing inferred beyond it. */
export const SENTIMENTS = ['calm', 'frustrated', 'angry', 'urgent'] as const;

/**
 * The triage object. Every field is required: a missing urgency is a bug in the prompt, not
 * something for a caller to guess around, and `strict` makes the model answer exactly this shape.
 */
export const triageSchema = z
  .object({
    category: z.enum(TRIAGE_CATEGORIES).describe('The area of the problem. "other" only when none fits.'),
    priority: z.enum(TRIAGE_PRIORITIES).describe('urgent only when the customer is blocked entirely.'),
    sentiment: z.enum(SENTIMENTS).describe('How the message reads. calm is the default.'),
    urgencyLevel: z
      .number()
      .int()
      .min(1)
      .max(5)
      .describe('1 = can wait, 5 = blocked now. Priority is a label for this number.'),
    suggestedTags: z
      .array(z.string().min(1).max(40))
      .max(5)
      .describe('Up to five short lowercase tags taken from the message (e.g. "invoice", "sso").'),
    confidence: z
      .number()
      .min(0)
      .max(1)
      .describe('How sure the classification is. Below 0.5 means "send it to triage".'),
    reason: z.string().min(1).max(300).describe('One sentence, quoting the words you relied on.'),
    needsHumanTriage: z
      .boolean()
      .describe('True when a person must look first (security, legal, billing dispute, unclear).'),
    /** A team from the list the caller passed, or null. Never a name the model made up. */
    teamId: z
      .number()
      .int()
      .nullable()
      .describe('The id of the owning team from the list you were given, or null when none clearly owns it.'),
  })
  .strict();

export type TriageResult = z.infer<typeof triageSchema>;

/** The teams an answer may name. An empty list is fine: the app then keeps its own routing. */
export const triageInputSchema = z
  .object({
    subject: z.string().min(1).describe("The ticket's title, in the customer's words."),
    body: z.string().min(1).describe("The ticket's description, in the customer's words."),
    teams: z
      .array(z.object({ id: z.number().int(), name: z.string().min(1), departmentId: z.number().int().nullable() }))
      .default([])
      .describe('The only teams a suggestion may use. Keep the id you were given.'),
  })
  .strict();

/** A provider/model id such as `openai/gpt-4o-mini`, or a nested OpenRouter id. Mirrors MODEL_FORMAT. */
export const TRIAGE_MODEL_FORMAT = /^[a-z0-9-]+(\/[A-Za-z0-9._:-]+)*$/;

/**
 * The model the structured triage agent uses, or null when the feature is off.
 *
 * Off by default: unset, `none`, or a value that is not a `provider/model` id. A typo must not
 * switch on a paid model hop, so an invalid value is treated as off rather than falling back.
 */
export function triageModelId(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.MASTRA_TRIAGE_MODEL?.trim() ?? '';
  if (!raw || raw.toLowerCase() === 'none' || raw.toLowerCase() === 'off') return null;
  return TRIAGE_MODEL_FORMAT.test(raw) ? raw : null;
}

const modelId = triageModelId();

export const TRIAGE_INSTRUCTIONS = [
  'You classify one support ticket. You never write a reply to the customer.',
  'Read the subject and the body, then answer with the triage object the schema describes.',
  'category: the area of the problem; priority: urgent only when the customer is blocked entirely;',
  'urgencyLevel: 1 to 5, and it must agree with priority (urgent = 5, high = 4, medium = 2-3, low = 1).',
  'sentiment: how the message reads, not how you wish it read.',
  'suggestedTags: only words from the message or its obvious domain, lowercase, at most five.',
  'confidence: your own certainty; below 0.5 means send it to triage.',
  'needsHumanTriage: true for security, legal, billing disputes, or a message you cannot classify.',
  'If a team list is given, pick one only when one clearly owns the problem and return it as teamId',
  'with its exact id. Never invent a team, a category or a tag the schema does not contain.',
].join(' ');

/**
 * The triage agent, made on FIRST USE rather than at import.
 *
 * At import it raced Mastra's own env loading: `mastra dev` builds this module, then reads .env, so
 * MASTRA_TRIAGE_MODEL was not there yet and the agent was silently left out while the route (which
 * reads the env PER REQUEST) said 404 "not enabled". Reading the switch here means whatever the
 * process environment says when the agent is asked for is what decides.
 */
let triageAgent: Agent | undefined;

export function getTriageAgent(env: NodeJS.ProcessEnv = process.env): Agent | undefined {
  const model = triageModelId(env);
  if (!model) return undefined;
  if (!triageAgent) {
    // Memory is initialized synchronously from storage.ts: triageMemory is a Memory object
    // (or undefined if no PostgresStore was configured). Pass it directly to the Agent.
    const memory = triageMemory ?? undefined;
    triageAgent = new Agent({
      id: 'triage-agent',
      name: 'TicketFlow Triage (structured)',
      description: 'Classifies an incoming ticket into the triage schema. Writes nothing.',
      model,
      instructions: TRIAGE_INSTRUCTIONS,
      //
      // WHY MEMORY: structured output REPLACES the reply, so nothing of a classification is kept
      // once it returns; without memory the next call would start from nothing. With it, the thread
      // keeps the messages of the classification and the retry that repaired a malformed answer,
      // which is exactly what a reviewer needs when a ticket was routed to the wrong team.
      //
      // NO TOOLS, and that is a decision, not an omission: the caller passes everything this agent
      // may use (the subject, the body, and the ONLY teams a teamId may name). Tools would let the
      // model read tickets the caller has no right to, invent an owner, or write where the intent
      // is to classify and write nothing. The structured output IS this agent's tool.
      // Memory is optional: the same object is undefined when no store is configured.
      ...(memory ? { memory } : {}),
    });
  }
  return triageAgent;
}

/** What index.ts registers. The agent exists as soon as a model is configured. */
export const triageAgents: Record<string, Agent> = modelId ? { 'triage-agent': getTriageAgent()! } : {};

/** True when the structured triage endpoint should be served. */
export function isTriageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return triageModelId(env) !== null;
}
