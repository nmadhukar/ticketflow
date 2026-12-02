/**
 * How a scorer reads a run, whatever shape the caller passes.
 *
 * Three callers hand a scorer the same run in three different shapes:
 *
 *   - the eval runner (datasets/run.ts):     { text, toolCalls: [{ type: 'tool-call', toolName, args }] }
 *   - a Studio experiment (executeTarget in @mastra/core): the agent's `scoringData.output`
 *   - our tests and the seed script:         { text, toolCalls, toolResults }
 *
 * The text used to be read from `output.text` only, so a Studio experiment - which passes
 * `scoringData.output` (a different, message-shaped object) - scored every answer as EMPTY and
 * graded a perfectly good answer 0 for "answer too short". That is exactly the silent failure this
 * file exists to stop: the answer is there, and it must be found.
 *
 * Pure: no Mastra, no model, no I/O.
 */

/** Any text the run produced, as one string. Empty when the run said nothing. */
export function readAnswerText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (!output || typeof output !== 'object') return '';

  // A Studio experiment hands the scorer the agent's whole MESSAGE ARRAY: [{ id, role, content }].
  // Only assistant turns count, and the text is in content.parts[] (format 2).
  if (Array.isArray(output)) return textOfMessages(output);

  const record = output as Record<string, unknown>;

  // The shapes that name it directly.
  for (const key of ['text', 'answer', 'content', 'message']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  // AI SDK / Mastra: { messages: [...], content: [...] } or a single message { role, content: [...] }.
  const fromContent = textOfContent(record.content) || textOfMessages(record.messages);
  if (fromContent) return fromContent;
  // A nested `output` (some wrappers double-wrap the result).
  if (record.output !== undefined) return readAnswerText(record.output);
  return '';
}

function textOfMessages(value: unknown): string {
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (const message of value) {
    const record = (message ?? {}) as Record<string, unknown>;
    // Assistant turns only: the user's own prompt must never be graded as the answer.
    if (record.role !== undefined && record.role !== 'assistant') continue;
    const text = typeof record.content === 'string' ? record.content : textOfContent(record.content);
    if (text) parts.push(text);
  }
  return parts.join('\n').trim();
}

/**
 * The text parts of a message body.
 *
 * Two shapes: a plain AI SDK `[{ type: 'text', text }]`, and Mastra format 2
 * `{ format: 2, parts: [{ type: 'text', text }] }` - which is what an experiment's message array
 * carries. Anything else (tool calls, step markers) is not answer text and is skipped.
 */
function textOfContent(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  const parts = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && Array.isArray((value as { parts?: unknown }).parts)
      ? ((value as { parts: unknown[] }).parts)
      : null;
  if (!parts) return '';
  const texts: string[] = [];
  for (const part of parts) {
    const record = (part ?? {}) as Record<string, unknown>;
    if (record.type !== undefined && record.type !== 'text') continue;
    if (typeof record.text === 'string') texts.push(record.text);
  }
  return texts.join('\n').trim();
}
