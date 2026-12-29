/**
 * The Agent Continuity Ledger workflow: one ticket's staff-internal case file, updated
 * incrementally from the ticket's own comments and history.
 *
 * WHY A WORKFLOW. Studio's Workflows page shows every step's input and output:
 *   read-ticket → extract-event → (apply-ledger: the one model hop) → validate-ledger → write-ledger
 * The ledger is derived state: it never replaces comments or history. `validate-ledger` is the
 * grounding gate — every item must cite a real comment/history id of this ticket or it is dropped.
 *
 * WHO IT SEES. The run the caller passes (a staff run, opened by the app for the ledger actor).
 * Reads go through the SAME MCP client the agents use (digest-tools.ts), so the app authorises
 * every call exactly as it does for a chat. Studio (no run) falls back to its seeded eval account.
 *
 * WHAT IT WRITES. Only its own thread in Mastra memory (`ticket:<id>`, ledger/store.ts). It never
 * writes a ticket, a comment or history.
 */
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { readLedgerTool } from '../digest-tools.ts';
import { ledgerMemory } from '../storage.ts';
import { getLedgerAgent } from '../ledger/agent.ts';
import { buildDelta, clip, deltaIsEmpty, ledgerPrompt, validateLedger, type LedgerRow } from '../ledger/rules.ts';
import { loadLedger, saveLedger } from '../ledger/store.ts';
import {
  ledgerUpdateOutput,
  ledgerWorkflowInput,
  ledgerWorkflowOutput,
  ticketLedger,
  type LedgerUpdateOutput,
} from '../ledger/schema.ts';

/** Pull the JSON object out of an MCP tool result ({ content: [{ type: "text", text: "{...}" }] }). */
export function readToolJson(chunk: unknown): Record<string, unknown> | null {
  const texts: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    const content = record.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          texts.push((part as { text: string }).text);
        }
      }
    }
    for (const child of Object.values(record)) visit(child, depth + 1);
  };
  visit(chunk, 0);
  for (const text of texts) {
    const start = text.indexOf('{');
    if (start === -1) continue;
    try {
      const parsed = JSON.parse(text.slice(start)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // not JSON; try the next text part
    }
  }
  return null;
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function isoAt(value: unknown): string {
  if (typeof value === 'string') {
    const t = Date.parse(value);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  return new Date(0).toISOString();
}

function actorOf(row: Record<string, unknown>): string {
  const user = row.user as Record<string, unknown> | undefined;
  const name = user ? `${str(user.firstName)} ${str(user.lastName)}`.trim() : '';
  return clip(name || str(user?.username) || str(row.userId) || 'system', 80);
}

/** Comments from a get_ticket result: the app's comment row shape ({ id, content, createdAt, user }). */
export function commentsFromTicket(ticket: Record<string, unknown>): LedgerRow[] {
  const comments = Array.isArray(ticket.comments) ? (ticket.comments as Record<string, unknown>[]) : [];
  return comments
    .filter((c) => typeof c?.id === 'number' && typeof c?.content === 'string')
    .map((c) => ({ id: c.id as number, at: isoAt(c.createdAt), actor: actorOf(c), text: str(c.content) }));
}

/** History rows from a get_ticket_history result: { id, action, field, oldValue, newValue, createdAt, user }. */
export function historyFromRows(rows: unknown[]): LedgerRow[] {
  return rows
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'number')
    .map((h) => {
      const field = str(h.field);
      const action = str(h.action, 'updated');
      const change = field
        ? `${field}: ${clip(str(h.oldValue) || '—', 80)} → ${clip(str(h.newValue) || '—', 80)}`
        : action;
      return {
        id: h.id as number,
        at: isoAt(h.createdAt),
        actor: actorOf(h),
        text: `${action} (${change})`,
      };
    });
}

const readTicketOutput = z.object({
  ticketId: z.number().int().positive(),
  ticketNumber: z.string(),
  title: z.string(),
  description: z.string(),
  status: z.string(),
  priority: z.string(),
  category: z.string(),
  comments: z.array(z.object({ id: z.number(), at: z.string(), actor: z.string(), text: z.string() })),
  history: z.array(z.object({ id: z.number(), at: z.string(), actor: z.string(), text: z.string() })),
});

const deltaSchema = z.object({
  ticketId: z.number().int().positive(),
  ticketNumber: z.string(),
  existing: ticketLedger.nullable(),
  comments: z.array(z.object({ id: z.number(), at: z.string(), actor: z.string(), text: z.string() })),
  history: z.array(z.object({ id: z.number(), at: z.string(), actor: z.string(), text: z.string() })),
  lastEventId: z.number().int().nonnegative(),
});

const extractOutput = z.object({
  ticket: readTicketOutput,
  existing: ticketLedger.nullable(),
  delta: deltaSchema,
  empty: z.boolean(),
});

const applyOutput = z.object({
  ticket: readTicketOutput,
  delta: deltaSchema,
  update: ledgerUpdateOutput.nullable(),
  /** True when the model could not produce a valid update (ledger stays as it was). */
  failed: z.boolean(),
});

const validateOutput = z.object({
  ticketId: z.number().int().positive(),
  ticketNumber: z.string(),
  ledger: ticketLedger.nullable(),
  dropped: z.number().int().nonnegative(),
  redacted: z.boolean(),
  changed: z.boolean(),
  failed: z.boolean(),
});

/** Step 1: read the ticket, its comments and its history through the real tools. */
export const readTicket = createStep({
  id: 'read-ticket',
  description:
    'Reads the ticket (get_ticket with comments) and its history (get_ticket_history) as the run\'s user. No model.',
  inputSchema: ledgerWorkflowInput,
  outputSchema: readTicketOutput,
  execute: async ({ inputData, requestContext }) => {
    const ref = inputData.ticketId;
    const ticketJson = readToolJson(await readLedgerTool('get_ticket', { id: ref, includeComments: true }, requestContext));
    if (!ticketJson || typeof ticketJson.id !== 'number' || typeof ticketJson.ticketNumber !== 'string') {
      throw new Error(`read-ticket: get_ticket returned no ticket for ${String(ref)} (not found, refused or unreachable)`);
    }
    const historyJson = readToolJson(await readLedgerTool('get_ticket_history', { id: ticketJson.id }, requestContext));
    const historyRows = Array.isArray(historyJson?.history) ? (historyJson.history as unknown[]) : [];
    return {
      ticketId: ticketJson.id,
      ticketNumber: ticketJson.ticketNumber,
      title: str(ticketJson.title),
      description: str(ticketJson.description),
      status: str(ticketJson.status),
      priority: str(ticketJson.priority),
      category: str(ticketJson.category),
      comments: commentsFromTicket(ticketJson),
      history: historyFromRows(historyRows),
    };
  },
});

/** Step 2: load the existing ledger and keep only what changed since it (pure). */
export const extractEvent = createStep({
  id: 'extract-event',
  description:
    'Loads the ticket\'s existing ledger and computes the delta since its lastEventId (all rows on the first build). No model.',
  inputSchema: readTicketOutput,
  outputSchema: extractOutput,
  execute: async ({ inputData }) => {
    const existing = await loadLedger(ledgerMemory, inputData.ticketId);
    const delta = buildDelta(
      { id: inputData.ticketId, ticketNumber: inputData.ticketNumber },
      inputData.comments,
      inputData.history,
      existing,
    );
    return { ticket: inputData, existing, delta, empty: deltaIsEmpty(delta) };
  },
});

/** Step 3: the one model hop — asked for the updated ledger object. No tools. */
export const applyLedger = createStep({
  id: 'apply-ledger',
  description:
    'The only model step: reads the existing ledger + the new rows and answers the updated ledger object (Zod .strict()). No tools. Skipped when the delta is empty.',
  inputSchema: extractOutput,
  outputSchema: applyOutput,
  execute: async ({ inputData }) => {
    if (inputData.empty) {
      // Nothing new to record (no comments, no history, or nothing since lastEventId): the existing
      // ledger is the answer - no model call, no tokens. On a first build with no rows at all the
      // result is "no ledger yet" (a file is only created once there is evidence to cite).
      return { ticket: inputData.ticket, delta: inputData.delta, update: null, failed: false };
    }
    const prompt = ledgerPrompt(inputData.delta, inputData.ticket);
    try {
      const agent = getLedgerAgent();
      const result = await agent.generate(prompt, {
        modelSettings: { temperature: 0 },
        structuredOutput: { schema: ledgerUpdateOutput },
      });
      const parsed = ledgerUpdateOutput.safeParse(result.object);
      if (!parsed.success) return { ticket: inputData.ticket, delta: inputData.delta, update: null, failed: true };
      return { ticket: inputData.ticket, delta: inputData.delta, update: parsed.data, failed: false };
    } catch {
      // A model that is unreachable or answers the wrong shape leaves the ledger as it was.
      return { ticket: inputData.ticket, delta: inputData.delta, update: null, failed: true };
    }
  },
});

/** Step 4: the grounding gate + caps + content guard (pure). */
export const validateLedgerStep = createStep({
  id: 'validate-ledger',
  description:
    'Drops every item whose citation is not a real comment/history id of this ticket, runs the content guard, applies the caps. No model.',
  inputSchema: applyOutput,
  outputSchema: validateOutput,
  execute: async ({ inputData }) => {
    if (!inputData.update) {
      return {
        ticketId: inputData.ticket.ticketId,
        ticketNumber: inputData.ticket.ticketNumber,
        ledger: inputData.delta.existing,
        dropped: 0,
        redacted: false,
        changed: false,
        failed: inputData.failed,
      };
    }
    const result = validateLedger(inputData.delta, inputData.update as LedgerUpdateOutput, new Date().toISOString());
    return {
      ticketId: inputData.ticket.ticketId,
      ticketNumber: inputData.ticket.ticketNumber,
      ledger: result.ledger,
      dropped: result.dropped,
      redacted: result.redacted,
      changed: result.changed,
      failed: false,
    };
  },
});

/** Step 5: write the ledger to Mastra memory (`ticket:<id>`), only when it changed. */
export const writeLedger = createStep({
  id: 'write-ledger',
  description: 'Stores the ledger in Mastra memory (thread ticket:<id>) when it changed. Never writes a ticket.',
  inputSchema: validateOutput,
  outputSchema: ledgerWorkflowOutput,
  execute: async ({ inputData }) => {
    const ledger = inputData.ledger;
    if (!ledger) {
      // No ledger yet and the first update was refused/unavailable: nothing is written.
      return { ticketId: inputData.ticketId, ticketNumber: inputData.ticketNumber, changed: false, ledger: null };
    }
    if (inputData.changed) await saveLedger(ledgerMemory, ledger);
    return { ticketId: ledger.ticketId, ticketNumber: ledger.ticketNumber, changed: inputData.changed, ledger };
  },
});

export const ticketLedgerWorkflow = createWorkflow({
  id: 'ticket-ledger',
  description:
    'Maintains the staff-internal case file (ledger) of one ticket: read, delta, one model step, grounding gate, write.',
  inputSchema: ledgerWorkflowInput,
  outputSchema: ledgerWorkflowOutput,
})
  .then(readTicket)
  .then(extractEvent)
  .then(applyLedger)
  .then(validateLedgerStep)
  .then(writeLedger)
  .commit();
