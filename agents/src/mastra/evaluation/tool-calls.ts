/**
 * Reads the ORDERED tool calls out of a run's output.
 *
 * Datasets come through Mastra in several shapes (datasets/scorers.ts calledTools() says the same),
 * so all of them are read here:
 *
 *   - the eval runner's plain form:  { toolCalls: [{ toolName, args }] }
 *   - AI SDK / Mastra message parts: { parts: [{ type: 'tool-call', name, args }] }
 *   - a stored MastraDBMessage:      { content: { parts: [...] } }
 *
 * What counts as a call: a `tool-call` part (by `name` or `toolName`), or a `toolName` record that
 * carries arguments. A bare `{ toolName: 'get_ticket' }` with no `tool-call` type and no arguments is
 * a trace summary, not a call, and would otherwise invent an execution that never happened.
 *
 * Pure: no Mastra, no model, no I/O.
 */
import type { ToolCall } from './trajectory-rules.ts';

/** The call's arguments, under any of the names a shape uses. */
function argsOf(record: Record<string, unknown>): unknown {
  return record.args ?? record.toolArgs ?? record.input;
}

function visitNode(value: unknown, calls: ToolCall[], depth: number): void {
  if (depth > 6 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) visitNode(item, calls, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  const isPart = record.type === 'tool-call';
  const name = (isPart ? record.name ?? record.toolName : record.toolName) as unknown;
  if (typeof name === 'string' && (isPart || argsOf(record) !== undefined)) {
    calls.push({ name: name.replace(/^ticketflow_/, ''), args: argsOf(record) });
    return;
  }
  for (const child of Object.values(record)) visitNode(child, calls, depth + 1);
}

/** The tool calls a run made, in the order it made them. */
export function toolCallsOf(output: unknown): ToolCall[] {
  const calls: ToolCall[] = [];
  visitNode(output, calls, 0);
  return calls;
}
