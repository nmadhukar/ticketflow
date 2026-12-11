import { checkUserMessage } from './contentGuard.ts';
import { markRunRefused } from '../refused-run-marker.ts';

/**
 * The content guard, as a Mastra input processor for the Studio agents.
 *
 * It applies the SAME abuse rules the app applies at its HTTP boundary (server/copilot/guard.ts uses
 * the same server/assistant/contentGuard.ts): abuse, an insult or a threat is refused here, before the
 * model is called.
 *
 * A pasted credential is NOT refused here on purpose. Secrets are the SECRET SHIELD's job
 * (secret-shield.ts): an input abort would end the turn with a canned redirect, while the shield keeps
 * the run going and rewrites any reply that would repeat the credential. Refusing at the door is the
 * one thing the Studio trace proved was the wrong half of the guard for "my DB password is ...".
 *
 * The rules are imported, not copied: this file is the app's own server/assistant/contentGuard.ts,
 * copied into agents/src/mastra/agents by scripts/sync-content-guard.mjs (both Docker images copy
 * only this package, so an import reaching above it did not exist in the image at all). The copy is
 * kept in step by a test, and `npm run check` fails on an empty one.
 *
 * An object is used rather than a Processor subclass so this package needs no extra dependency for a
 * type: the only shape Mastra reads is { id, processInput }.
 */
export const CONTENT_GUARD_PROCESSOR_ID = 'ticketflow-content-guard';

// Same package, so `mastra dev`, `mastra build` and the Docker image all resolve it.
// A refusal finishes the run as a NORMAL finish in Mastra; refused-run-marker.ts marks that run
// failed in Studio's Traces, keyed on this processor's abort (its id is what it looks for).
export const assistantContentFilter = () => ({
  id: CONTENT_GUARD_PROCESSOR_ID,
  // Shown in Studio's Processors page: what this guard does, in one line.
  description:
    'Input guard: blocks abusive, insulting or threatening user messages before the model is called. A pasted secret passes to the secret shield instead.',
  async processInput({
    messages,
    abort,
    tracingContext,
    state,
  }: {
    messages: unknown[];
    abort: (reason?: string) => never;
    tracingContext?: unknown;
    state?: Record<string, unknown>;
  }) {
    const verdict = checkUserMessage(lastMessageText(messages));
    if (verdict.ok) return messages as never;
    if (verdict.kind === 'secret') {
      // Let the run continue: the model may answer around the credential, and the shield stops or
      // rewrites any reply that quotes it. Only abuse is refused at the door.
      if (state) state[CONTENT_GUARD_SAW_SECRET] = verdict.reason ?? 'a credential';
      return messages as never;
    }
    // The run finishes normally after an input abort, so mark it failed for Studio's Traces:
    // otherwise a refused message shows as a green "OK" run (refused-run-marker.ts).
    markRunRefused(tracingContext, verdict.reason ?? '');
    abort('This message was blocked by the content guard. Please describe the problem politely and I will take it from there.');
  },
});

/** The processor state key the shield reads to know the user's own turn carried a credential. */
export const CONTENT_GUARD_SAW_SECRET = 'contentGuardSawSecret';

/** The text of the newest message, whatever shape Mastra's MessageList gives it. */
export function lastMessageText(messages: unknown[]): string {
  const latest = messages[messages.length - 1] as { content?: unknown } | undefined;
  let content = latest && typeof latest === 'object' ? latest.content : undefined;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    content = (content as { content?: unknown }).content;
  }
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => !!part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string')
    .map((part) => (part as { text: string }).text)
    .join('\n');
}
