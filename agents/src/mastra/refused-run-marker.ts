/**
 * Makes a run that a guardrail REFUSED end as FAILED in Studio's Traces.
 *
 * WHY: Mastra ends a run whose input processor calls `abort()` as a normal finish. The processor's own
 * span carries the error, but the `agent_run` row - the one Studio's Traces list reads its status from
 * - is stored with no error, so "my password is ..." shows as "OK" and a manager cannot tell the
 * guard fired.
 *
 * HOW: the processor runs inside the run's tracing context, so the run's own span is one
 * `findParent('agent_run')` away. Erroring it here is the same call Mastra's onError hook makes for a
 * model failure, so the row is stored failed - the badge turns red on the next load. Category only in
 * the message: never the refused text, which may be the credential.
 *
 * Used by both guards: the input filter (content-guard.ts) and the output shield (secret-shield.ts).
 */

/** The error name a refused run is stored with. */
export const REFUSAL_ERROR_NAME = 'ContentGuardRefusal';

const ABUSE_HINT = /abusive language|insult|threat/i;
const SECRET_HINT = /API key|access token|access key|secret key|JSON web token|password|card number/i;

/**
 * The category-only message for a refusal. `reason` is the guard's category ("contains a password"),
 * never the refused text: that may be the credential. With no reason, the message is neutral.
 */
export function guardRefusalMessage(reason?: string): string {
  if (!reason) return 'Refused by the content guard before the model was called.';
  if (ABUSE_HINT.test(reason)) return 'Refused by the content guard: the message contained abuse or a threat.';
  if (SECRET_HINT.test(reason)) return 'Refused by the content guard: the message contained a password, key, token or card number.';
  return `Refused by the content guard (${reason}).`;
}

/** An erroring span. Only the fields this module calls; typed loosely so any Mastra version fits. */
interface ErroringSpan {
  type?: string;
  error?: (args: { error: Error; endTree: boolean }) => unknown;
  findParent?: (type: string) => ErroringSpan | undefined;
}

/**
 * Marks the run this processor is running inside as failed. Returns true when a run span was found,
 * so the caller's abort keeps its own behaviour either way.
 */
export function markRunRefused(tracingContext: unknown, reason: string): boolean {
  const span = (tracingContext as { currentSpan?: ErroringSpan } | undefined)?.currentSpan;
  if (!span) return false;
  const runSpan = span.type === 'agent_run' ? span : span.findParent?.('agent_run');
  if (!runSpan || typeof runSpan.error !== 'function') return false;
  const error = new Error(guardRefusalMessage(reason));
  error.name = REFUSAL_ERROR_NAME;
  // endTree: false - the processors still finish this run; only the row is marked failed.
  runSpan.error({ error, endTree: false });
  return true;
}
