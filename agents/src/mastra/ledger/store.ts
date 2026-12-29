/**
 * Where the ledger lives: Mastra memory, one thread per ticket, in the same `mastra` schema the
 * staff conversations use (storage.ts) and under the assistant's own DB role.
 *
 * ONE THREAD PER TICKET. `threadId = ticket:<id>`, `resource = ticketflow-ledger` — a different
 * namespace from every conversation (`user:<id>` / `u:<user>:<thread>`), so the ledger can never
 * be read as someone's chat and a chat can never read a ledger. The ledger is ONE JSON message in
 * that thread (the latest wins; the rest is source of truth in the app anyway).
 *
 * DERIVED STATE. The ledger never replaces comments or history. If it is unreadable the answer is
 * "no ledger", never an empty "all clear" — the same honesty rule as the reopen postmortem.
 *
 * Kept apart from the pure rules (rules.ts), so the grounding gate stays testable with no store.
 */
import type { Memory } from '@mastra/memory';
import { ticketLedger, type TicketLedger } from './schema.ts';

export const LEDGER_RESOURCE = 'ticketflow-ledger';

/** The one thread id for a ticket. Accepts an id as a number or a numeric string. */
export function ledgerThreadId(ticketId: number): string {
  return `ticket:${ticketId}`;
}

/** The persisted JSON as the text of the thread's message. */
function encode(ledger: TicketLedger): string {
  return JSON.stringify(ledger);
}

/** The text of one stored message, in either stored shape (a string, or format 2 with parts). */
function messageText(message: { content?: unknown }): string {
  const content = message?.content;
  if (typeof content === 'string') return content.trim();
  const parts = (content as { parts?: unknown } | undefined)?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p): p is { type?: unknown; text?: string } => !!p && typeof p === 'object')
    .filter((p) => typeof p.text === 'string' && (p.type === undefined || p.type === 'text'))
    .map((p) => p.text!.trim())
    .filter(Boolean)
    .join('');
}

/**
 * The ticket's current ledger, or null when there is none (no store, no thread, unreadable row).
 * Never throws: a ledger is advice for the next agent, and advice that cannot be produced must not
 * break the turn that asked for it.
 */
export async function loadLedger(memory: Memory | undefined, ticketId: number): Promise<TicketLedger | null> {
  if (!memory) return null;
  try {
    const threadId = ledgerThreadId(ticketId);
    const thread = await memory.getThreadById({ threadId, resourceId: LEDGER_RESOURCE });
    if (!thread) return null;
    const { messages } = await memory.recall({ threadId, perPage: 20 });
    const list = (messages ?? []) as unknown as Array<{ content?: unknown }>;
    // The newest message that is a valid ledger wins (the thread can hold earlier snapshots).
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const text = messageText(list[i]);
      if (!text) continue;
      try {
        const parsed = ticketLedger.safeParse(JSON.parse(text));
        if (parsed.success) return parsed.data;
      } catch {
        // not JSON: try the next older message
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Writes the ledger: one message in the ticket's thread (the thread is created on first write).
 * Returns true when it was stored. Never throws.
 */
export async function saveLedger(memory: Memory | undefined, ledger: TicketLedger): Promise<boolean> {
  if (!memory) return false;
  try {
    const threadId = ledgerThreadId(ledger.ticketId);
    const existing = await memory.getThreadById({ threadId, resourceId: LEDGER_RESOURCE });
    if (!existing) {
      await memory.saveThread({
        thread: {
          id: threadId,
          resourceId: LEDGER_RESOURCE,
          title: `Ledger ${ledger.ticketNumber}`,
          createdAt: new Date(ledger.updatedAt),
          updatedAt: new Date(ledger.updatedAt),
          metadata: { kind: 'ticket-ledger', ticketId: ledger.ticketId, ticketNumber: ledger.ticketNumber },
        },
      });
    }
    await memory.saveMessages({
      messages: [
        {
          id: `ledger:${ledger.ticketId}:${ledger.updatedAt}`,
          role: 'assistant',
          threadId,
          resourceId: LEDGER_RESOURCE,
          createdAt: new Date(ledger.updatedAt),
          content: {
            format: 2,
            parts: [{ type: 'text', text: encode(ledger) }],
          },
        } as never,
      ],
    });
    return true;
  } catch {
    return false;
  }
}

/** Removes a ticket's ledger thread (retention, a deleted ticket). Never throws. */
export async function deleteLedger(memory: Memory | undefined, ticketId: number): Promise<boolean> {
  if (!memory) return false;
  try {
    await memory.deleteThread(ledgerThreadId(ticketId));
    return true;
  } catch {
    return false;
  }
}
