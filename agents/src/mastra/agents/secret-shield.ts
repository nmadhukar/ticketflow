/**
 * The secret half of the content guard, as an OUTPUT processor for both assistants.
 *
 * THE PROBLEM: an assistant's reply can turn into a proposal - a comment card, a close card, the
 * description of a new ticket - and the app's content guard (server/assistant/contentGuard.ts)
 * refuses a proposal that carries a password, API key, token or card number. That refusal happens at
 * the app's HTTP boundary, after the turn has already spent its model calls and tool reads.
 *
 * THE FIX: run the SAME rules on the answer here, inside the sidecar, before it leaves.
 *
 * WHERE IT ACTS - measured against this Mastra version, not assumed:
 *
 *   - processOutputStream: every text delta, as it is produced. A delta that would complete a secret
 *     is dropped before it is emitted, so a streamed reply can never carry the credential to the
 *     browser (the copilot path is a stream). This is the hard guarantee.
 *   - processOutputStep: the answer of each model call, where `abort(reason, { retry: true })` still
 *     has a retry left. That is what makes the model re-draft without the credential.
 *   - processOutputResult: the safety net at end of turn. It records the decision for the trace, and
 *     rewrites the message list a caller may read (generate() takes its text from there).
 *
 * The decision is remembered in the processor's `state`: a leaked step is rolled back on retry, so
 * the retried answer reaches the result phase with no sign of what happened.
 *
 * SCOPE - secrets only. Abuse is a judgement about who the answer is addressed to, and the app's
 * proposal path already refuses it with a message a person can act on; stopping the turn here too
 * would turn a rude draft into the same dead turn this processor exists to prevent.
 */

import { checkAssistantText } from './contentGuard.ts';
import { markRunRefused } from '../refused-run-marker.ts';

/** The category the shield's refusal came from, read back out of the refusal sentence it built. */
function refusalCategory(refusal: string): string {
  const match = /would have included ([^,]+(?:,[^,]+)*), and anything/.exec(refusal);
  return match ? match[1] : '';
}

export const SECRET_SHIELD_PROCESSOR_ID = 'ticketflow-secret-shield';

/** How many retry passes the shield allows before it settles on the refusal. The agents pass 1. */
export const SECRET_SHIELD_DEFAULT_RETRIES = 1;

/** Where the per-turn decision lives, on the processor's `state` (Mastra keeps it for the run). */
const STATE_KEY = 'secretShield';

/** Text parts of a Mastra message body in any shape the runtime hands a processor. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => !!part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string')
      .map((part) => (part as { text: string }).text)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    const record = content as { content?: unknown; parts?: unknown };
    if (typeof record.content === 'string' && record.parts === undefined) return record.content;
    return textOf(record.parts ?? record.content);
  }
  return '';
}

/** The newest assistant text in the message list; '' when the turn produced none. */
export function lastAssistantText(messages: unknown[]): string {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: unknown; content?: unknown } | undefined;
    if (!message || typeof message !== 'object') continue;
    if (message.role !== 'assistant') continue;
    return textOf(message.content);
  }
  return '';
}

/** The answer text a phase hands over: the explicit `text` first, the messages as the fallback. */
function answerOf(text: unknown, messages: unknown[]): string {
  return typeof text === 'string' && text.trim() ? text : lastAssistantText(messages);
}

/**
 * What a turn gets instead of a draft that still leaks after its retry. Actionable, and it never
 * repeats the offending text: the reason names the category ("an API key"), never the key.
 */
export function secretRefusal(reason: string | undefined): string {
  const what = (reason ?? 'contains a credential').replace(/^contains\s+/i, '');
  return (
    `I held this reply back because it would have included ${what}, and anything I write can end up in ` +
    'a comment the customer sees. I will not repeat it. If you need that value confirmed, check it on ' +
    'the integrations or account page, or ask the customer to share it through the secure channel - ' +
    'never in a ticket. Ask me again and I will draft the reply without it.'
  );
}

/** The one decision this processor makes, so a test can prove it without a model or a run. */
export type SecretShieldDecision = { action: 'pass' } | { action: 'retry'; reason: string } | { action: 'stop'; reason: string };

export function decideSecretShield(text: string, retryCount = 0, maxRetries = SECRET_SHIELD_DEFAULT_RETRIES): SecretShieldDecision {
  const verdict = checkAssistantText(text);
  // Abuse (and a clean answer) passes: the app's proposal path owns that rule. See the header.
  if (verdict.ok || verdict.kind !== 'secret') return { action: 'pass' };
  const reason = secretRefusal(verdict.reason);
  return retryCount < maxRetries ? { action: 'retry', reason } : { action: 'stop', reason };
}

/** What the turn remembers between the phases, so a rolled-back step is not forgotten. */
interface ShieldState {
  tripped?: string;
  /** Every text delta seen so far this turn, concatenated. The secret check runs over this. */
  seen?: string;
  /** How many characters of `seen` have already been released to the stream. Never decreases. */
  released?: number;
  /** True once a blocked reply was replaced by the refusal, so a second rewrite cannot loop. */
  redacted?: boolean;
}

function shieldState(state: Record<string, unknown> | undefined): ShieldState {
  if (!state) return {};
  const existing = state[STATE_KEY];
  if (existing && typeof existing === 'object') return existing as ShieldState;
  const fresh: ShieldState = {};
  state[STATE_KEY] = fresh;
  return fresh;
}

/**
 * Every assistant turn's text replaced by `refusal`. Everything else (ids, roles, tool parts) is
 * kept, so a reader still finds a normal message list and only the words change.
 */
export function redactLeakyReply(messages: unknown[], refusal: string): unknown[] {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message) => {
    const record = (message ?? {}) as { role?: unknown; content?: unknown };
    if (record.role !== 'assistant') return message;
    const content = record.content as { format?: unknown; content?: unknown; parts?: unknown } | undefined;
    if (content && typeof content === 'object' && Array.isArray(content.parts)) {
      const parts = content.parts.map((part) =>
        part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' ? { ...(part as object), text: refusal } : part,
      );
      return { ...record, content: { ...content, content: refusal, parts } };
    }
    return { ...record, content: refusal };
  });
}

export interface SecretShieldOptions {
  /** Retry passes allowed. Default 1: the model gets exactly one clean re-draft. */
  maxRetries?: number;
}

type Abort = (reason?: string, options?: { retry?: boolean; metadata?: unknown }) => never;

interface StepArgs {
  messages: unknown[];
  text?: unknown;
  retryCount?: number;
  state?: Record<string, unknown>;
  abort: Abort;
  tracingContext?: unknown;
}

interface ResultArgs extends StepArgs {
  result?: { text?: unknown };
}

/** True for the sentence the shield writes when it refuses, which is not itself a leak. */
function isRefusalText(text: string): boolean {
  return text.trimStart().startsWith('I held this reply back because');
}

interface StreamArgs {
  part?: { type?: unknown; payload?: Record<string, unknown> };
  state?: Record<string, unknown>;
  abort: Abort;
  tracingContext?: unknown;
}

/** The note the input guard (content-guard.ts) leaves when the user's own message carried a secret. */
const INPUT_SECRET_KEY = 'contentGuardSawSecret';

/** True when the user's message itself carried the credential this turn is about. */
export function userTurnHadSecret(state: Record<string, unknown> | undefined): boolean {
  return Boolean(state && state[INPUT_SECRET_KEY]);
}

/**
 * The step phase. Returns undefined to let the step continue, or trips the wire: `retry: true`
 * while a retry is left (the model re-drafts with the reason), otherwise a hard stop.
 */
export function shieldStep({ messages, text, retryCount = 0, state, abort, tracingContext }: StepArgs, maxRetries = SECRET_SHIELD_DEFAULT_RETRIES) {
  const decision = decideSecretShield(answerOf(text, messages), retryCount, maxRetries);
  if (decision.action === 'pass') return undefined;
  const memory = shieldState(state);
  memory.tripped = decision.reason;
  // A stop ends the run as a normal finish; in Studio's Traces the run is marked failed only when
  // the turn can never recover: the user's own message carried the credential (the input guard left
  // that note). A model that quoted it back after ONE retry is an ordinary recoverable turn.
  if (decision.action === 'stop' && userTurnHadSecret(state)) markRunRefused(tracingContext, refusalCategory(decision.reason));
  return abort(decision.reason, { retry: decision.action === 'retry', metadata: { processorId: SECRET_SHIELD_PROCESSOR_ID, phase: 'step' } });
}

/**
 * Where a possible secret starts at the END of `text`, or text.length when there is none.
 *
 * Without this, a secret split across two deltas leaked its prefix: "The key is sk-live-12345" was
 * emitted as a whole delta before the rest arrived, and a lone "s" at the end of a delta could start
 * "sk-" in the next one. The last character is therefore always held back: it may be the start of a
 * key, and the next delta decides. The turn's final call releases it.
 */
export function partialSecretStart(text: string): number {
  const bounds = [
    /(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]*|ghp_[A-Za-z0-9]*|xox[baprs]-[A-Za-z0-9-]*|eyJ[A-Za-z0-9_.-]*)$/,
    /(?:\d[ -]?){13,19}$/,
    // "**Database Password**: `value`" - markdown, a list line or a bold label all count.
    /(?:password|passwd|pwd)[\s:*_-]*(?:is|:|=)[\s:*_`"]*\S*$/i,
    // A single character that may begin a key or token ("s" as in "sk-", "g" as in "ghp_",
    // "x" as in "xoxb-", "e" as in "eyJ"): held for ONE delta, released as soon as it grows.
    /[sgxe]$/i,
  ];
  let start = text.length;
  for (const pattern of bounds) {
    const match = pattern.exec(text);
    if (match) start = Math.min(start, match.index);
  }
  return start;
}

/** Kept for the name the earlier version exported; now the text that is waiting for the next delta. */
export function heldBackTail(text: string): string {
  return text.slice(partialSecretStart(text));
}

/**
 * The stream phase: the hard guarantee. Each text delta is checked against what was emitted plus the
 * delta, and the last partial secret is held back, so a key split across deltas is still caught. On
 * a complete match the turn is stopped: the person gets a refusal, never the credential.
 */
export function shieldStreamPart({ part, state, abort, tracingContext }: StreamArgs) {
  const type = part?.type;
  if (type === 'text-end') {
    // The text is complete: release whatever was held back as a possible secret prefix. Nothing is
    // waiting any more, so the tail is safe and the reply does not lose its last characters.
    const memory = shieldState(state);
    const seen = memory.seen ?? '';
    const rest = seen.slice(memory.released ?? 0);
    memory.released = seen.length;
    return rest ? { ...part, payload: { ...(part?.payload ?? {}), text: rest } } : part;
  }
  if (type !== 'text-delta' && type !== 'text') return part;
  const payload = (part?.payload ?? {}) as Record<string, unknown>;
  const delta = typeof payload.delta === 'string' ? payload.delta : typeof payload.text === 'string' ? payload.text : '';
  if (!delta) return part;

  const memory = shieldState(state);
  const seen = (memory.seen ?? '') + delta;
  const released = memory.released ?? 0;
  memory.seen = seen;

  const verdict = checkAssistantText(seen);
  if (!verdict.ok && verdict.kind === 'secret') {
    // A secret is complete across what was seen: stop. Nothing from this delta is released, and the
    // partial prefix that was held back never reaches the browser either.
    memory.tripped = secretRefusal(verdict.reason);
    memory.released = seen.length;
    // Leave the run failed in Studio's Traces (not a green "OK") when the user's own message carried
    // the credential; a model quoting it back on its own is a recoverable turn (refused-run-marker.ts).
    if (userTurnHadSecret(state)) markRunRefused(tracingContext, verdict.reason ?? '');
    return abort(memory.tripped, { retry: false, metadata: { processorId: SECRET_SHIELD_PROCESSOR_ID, phase: 'stream' } });
  }

  // Release everything before a possible partial secret at the end. `released` only ever grows, so a
  // held-back prefix is released exactly once when the next delta proves it harmless.
  const safeStart = Math.max(released, partialSecretStart(seen));
  const out = seen.slice(released, safeStart);
  memory.released = safeStart;
  if (out === delta) return part;
  return { ...part, payload: { ...payload, ...(typeof payload.delta === 'string' ? { delta: out } : { text: out }) } };
}

/**
 * The result phase: the safety net. It records the decision for the trace and, when the final reply
 * still leaks and neither earlier phase could stop it, rewrites the messages a caller reads so they
 * carry the refusal instead of the credential.
 */
export function shieldResult({ messages, result, retryCount = 0, state, tracingContext }: ResultArgs, maxRetries = SECRET_SHIELD_DEFAULT_RETRIES) {
  const memory = shieldState(state);
  const decision = decideSecretShield(answerOf(result?.text, messages), retryCount, maxRetries);
  const leaked = answerOf(result?.text, messages);
  // The retry re-drafts; a stop (retry budget spent, or a stream stop) leaves the leaky answer.
  if (decision.action !== 'pass') memory.tripped ??= decision.reason;
  if (decision.action === 'stop' && !isRefusalText(leaked) && userTurnHadSecret(state)) {
    markRunRefused(tracingContext, refusalCategory(decision.reason));
  }
  if (decision.action === 'pass' || memory.redacted) return messages as never;
  memory.redacted = true;
  return redactLeakyReply(messages, decision.reason) as never;
}

export const secretShield = ({ maxRetries = SECRET_SHIELD_DEFAULT_RETRIES }: SecretShieldOptions = {}) => ({
  id: SECRET_SHIELD_PROCESSOR_ID,
  // Shown in Studio's Processors page: what this shield does, in one line.
  description:
    'Output guard: stops a reply from leaking a password, API key, token or card number - at each streamed delta, each model step (one clean retry), and end of turn.',
  /** Per-delta: the only point where a streamed reply can still be stopped. */
  async processOutputStream(args: StreamArgs) {
    return shieldStreamPart(args);
  },
  /** The answer of THIS model call: where a retry still applies. */
  async processOutputStep(args: StepArgs) {
    return shieldStep(args, maxRetries);
  },
  /** The turn's final answer: the safety net and the trace record. */
  async processOutputResult(args: ResultArgs) {
    return shieldResult(args, maxRetries);
  },
});
