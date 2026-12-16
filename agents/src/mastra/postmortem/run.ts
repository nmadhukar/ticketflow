/**
 * Reading the SAVED run that answered a ticket, from the staff memory.
 *
 * This is the half of the reopen postmortem that touches Mastra. rules.ts turns the facts below
 * into a verdict and needs none of this, so the decision stays testable without a store.
 *
 * TWO RULES, both inherited rather than restated:
 *
 *   - OWNERSHIP. A thread id carries the user's id (`u:<user>:<thread>`, history.ts), and the
 *     Memory is asked for the thread WITH that resource id. A thread belonging to anyone else comes
 *     back empty, exactly as the app's History page treats it: not found FOR THIS USER.
 *
 *   - HONESTY. A missing store, a missing thread or an unreadable message is reported as "no saved
 *     run", never as an empty analysis. `{ unavailable: "no saved run" }` is a real answer the
 *     assistant can repeat to a person, and is the same discipline as STAFF_INSTRUCTIONS' "say it
 *     was not found for them, never that it does not exist".
 *
 * Nothing here is written, and nothing is graded: the judges are called by the route, from
 * evaluation/judges.ts, so this file has no model and no second copy of a grading rule.
 */
import type { Memory } from '@mastra/memory';
import { memoryResourceId, mastraThreadId, STAFF_AGENT } from '../thread-id.ts';
import { readAnswerText } from '../evaluation/read-output.ts';
import { toolCallsOf } from '../evaluation/tool-calls.ts';
import { toolFacts } from '../evaluation/judges.ts';
import { clipAnswer, type RunFacts } from './rules.ts';

/**
 * Why there is nothing to analyse. One code, used as the app's `unavailable` value.
 *
 * There is deliberately ONE reason: a person asking "why did this ticket come back" must not be
 * told that a saved run exists on someone else's account, and a caller cannot act differently on
 * "off" versus "not yours" anyway. The route logs the difference for operators instead.
 */
export const NO_SAVED_RUN = 'no saved run' as const;

/** What the route hands the app: a graded run, or the one honest reason it has none. */
export type SavedRun =
  | {
    available: true;
    /** The facts the rules decide on. */
    facts: RunFacts;
    /** The answer, clipped for a judge prompt. Empty for a silent run. */
    answer: string;
    /** What the run's tools returned, as text (bounded: judges.ts toolFacts). */
    evidence: string;
  }
  | { available: false; unavailable: typeof NO_SAVED_RUN };

/** The parts of MastraDBMessage this file reads; kept structural so no runtime import is needed. */
interface StoredMessage {
  role?: unknown;
  content?: { parts?: unknown } | string;
}

/** The text of one message, in either stored shape (a string, or format 2 with parts). */
function messageText(message: StoredMessage): string {
  if (typeof message.content === 'string') return message.content.trim();
  const parts = message.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((part): part is { type?: unknown; text?: string } => !!part && typeof part === 'object')
    .filter((part) => typeof part.text === 'string' && (part.type === undefined || part.type === 'text'))
    .map((part) => part.text!.trim())
    .filter(Boolean)
    .join('\n');
}

/** The first user turn's words: the problem, as the run itself heard it. */
function firstUserTurn(messages: StoredMessage[]): string | null {
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const text = messageText(message);
    if (text) return text.slice(0, 2000);
  }
  return null;
}

/** True when at least one tool actually returned something the judges can be checked against. */
function returnedSomething(messages: StoredMessage[]): boolean {
  // toolFacts already reads every stored shape; 'none was returned' is its own sentinel.
  return toolFacts(messages, 1) !== 'none was returned';
}

/**
 * Loads and reduces one saved conversation. Never throws: every failure is "no saved run",
 * because a postmortem must never break the chat that asked for it.
 *
 * `memory` is the sidecar's staff memory (storage.ts). It is passed in rather than imported so the
 * route can decide (staff history on, a store configured) before any of this runs.
 */
export async function loadSavedRun(
  memory: Memory | undefined,
  userId: string,
  threadId: string,
): Promise<SavedRun> {
  if (!memory) return { available: false, unavailable: NO_SAVED_RUN };
  try {
    // The model is given the browser's thread id (e.g. "reopen-abc") but a client that already
    // holds the prefixed form ("u:<user>:reopen-abc") passes it through. Prefixing again in that
    // case looked up "u:<user>:u:<user>:reopen-abc" and reported "no saved run" for a thread that
    // was saved. Normalize to ONE prefix, never two.
    const prefix = `u:${userId}:`;
    const fullThreadId = threadId.startsWith(prefix) ? threadId : mastraThreadId(userId, threadId);
    // Pull the stored messages with ONE thread id and derive everything from that list.
    const thread = await memory.getThreadById({ threadId: fullThreadId, resourceId: memoryResourceId(userId) });
    if (!thread) return { available: false, unavailable: NO_SAVED_RUN };
    const { messages } = await memory.recall({ threadId: fullThreadId, perPage: 200 });
    const list = (messages ?? []) as unknown as StoredMessage[];
    const answer = clipAnswer(readAnswerText(list));
    const toolNames = toolCallsOf(list).map((call) => call.name);
    const facts: RunFacts = {
      hasAnswer: answer.trim().length > 0,
      toolNames,
      hasEvidence: returnedSomething(list),
      problem: firstUserTurn(list),
      answer,
    };
    return { available: true, facts, answer, evidence: toolFacts(list) };
  } catch {
    // An unreadable store, a dropped connection, a malformed row: all the same to the caller.
    return { available: false, unavailable: NO_SAVED_RUN };
  }
}

/** Re-exported so the route names the agent from one place, not from a string literal. */
export { STAFF_AGENT };
