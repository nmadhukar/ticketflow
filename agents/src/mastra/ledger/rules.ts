/**
 * The ledger's deterministic half: everything except the one model call.
 *
 * PURE. No model, no storage, no I/O. Like postmortem/rules.ts, this is where the judgement lives:
 *
 *   - buildDelta      what is new since lastEventId (the whole ticket on the first build)
 *   - validateLedger  the grounding gate: every item must cite a real comment/history id of THIS
 *                     ticket, and no string may carry a secret (the existing content guard)
 *   - ledgerPrompt    the exact text the one model step sees
 *   - mergeLedger     freeze the update into the persisted ledger (caps applied, oldest timeline
 *                     entries dropped first)
 *
 * A model may only add a line it can point at. A line it cannot cite is dropped here, silently and
 * counted as `dropped`, so the ledger can never hold an invented fact.
 */
import { checkAssistantText } from '../agents/contentGuard.ts';
import {
  LEDGER_CAPS,
  ticketLedger,
  type LedgerUpdateOutput,
  type TicketLedger,
} from './schema.ts';

/** One comment or history row as read from the app's own tools. Kept loose: the app shapes vary. */
export interface LedgerRow {
  id: number;
  at: string;
  /** Display name only (the app projects users for the viewer). */
  actor: string;
  /** Comments: the text (clipped). History: "status: open → in_progress". */
  text: string;
}

export interface LedgerDelta {
  ticketId: number;
  ticketNumber: string;
  existing: TicketLedger | null;
  comments: LedgerRow[];
  history: LedgerRow[];
  lastEventId: number;
}

/** The newest rows kept in one delta: a long backlog is summarised from the recent window. */
export const MAX_DELTA_ROWS = 20;
/** How much of one comment is shown to the model. */
export const MAX_ROW_TEXT = 800;

function sortByAtThenId(rows: LedgerRow[]): LedgerRow[] {
  return [...rows].sort((a, b) => (a.at === b.at ? a.id - b.id : a.at < b.at ? -1 : 1));
}

/**
 * What changed since the last ledger: rows newer than `existing.lastEventId`, capped to the newest
 * MAX_DELTA_ROWS. With no ledger yet, every row is new (first build). Pure.
 */
export function buildDelta(
  ticket: { id: number; ticketNumber: string },
  comments: LedgerRow[],
  history: LedgerRow[],
  existing: TicketLedger | null,
): LedgerDelta {
  const after = existing?.lastEventId ?? 0;
  const commentsNew = sortByAtThenId(comments.filter((c) => c.id > after));
  const historyNew = sortByAtThenId(history.filter((h) => h.id > after));
  const lastEventId = Math.max(
    after,
    ...commentsNew.map((c) => c.id),
    ...historyNew.map((h) => h.id),
    0,
  );
  const cap = (rows: LedgerRow[]) => rows.slice(-MAX_DELTA_ROWS).map((r) => ({ ...r, text: clip(r.text, MAX_ROW_TEXT) }));
  return {
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    existing,
    comments: cap(commentsNew),
    history: cap(historyNew),
    lastEventId,
  };
}

export function clip(text: string, max: number): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

/** True when the delta holds nothing worth a model call (a re-run with no new rows). */
export function deltaIsEmpty(delta: LedgerDelta): boolean {
  return delta.comments.length === 0 && delta.history.length === 0;
}

/** Every citation id on this ticket that an item is allowed to point at. */
export function knownCitations(comments: LedgerRow[], history: LedgerRow[], existing: TicketLedger | null): Set<string> {
  const ids = new Set<string>();
  for (const c of comments) ids.add(`comment:${c.id}`);
  for (const h of history) ids.add(`history:${h.id}`);
  // Citations the existing ledger already passed keep standing (they were grounded when written).
  if (existing) {
    for (const item of [...existing.openQuestions, ...existing.triedAndFailed, ...existing.timeline]) {
      ids.add(`${item.citation.kind}:${item.citation.id}`);
    }
  }
  return ids;
}

/** True when every string on the item passes the app's content guard (secret/abuse check). */
function itemIsClean(text: string, extra: string[] = []): boolean {
  if (!checkAssistantText(text).ok) return false;
  return extra.every((value) => checkAssistantText(value).ok);
}

export interface ValidationResult {
  ledger: TicketLedger;
  /** Items dropped because their citation is not a real row of this ticket. */
  dropped: number;
  /** True when any string was refused by the content guard. */
  redacted: boolean;
  /** True when the update changed the existing ledger (else nothing is written). */
  changed: boolean;
}

/**
 * The grounding gate. Takes the model's update, keeps only items whose citation exists on this
 * ticket, drops anything the content guard refuses, applies the caps and returns the persisted
 * ledger. Pure. Never throws on a bad item: a bad item is dropped and counted.
 */
export function validateLedger(
  delta: LedgerDelta,
  update: LedgerUpdateOutput,
  now: string,
): ValidationResult {
  const allowed = knownCitations(delta.comments, delta.history, delta.existing);
  let dropped = 0;
  let redacted = false;

  const keep = <T extends { citation: { kind: string; id: number } }>(item: T, clean: boolean): T | null => {
    if (!allowed.has(`${item.citation.kind}:${item.citation.id}`)) {
      dropped += 1;
      return null;
    }
    if (!clean) {
      redacted = true;
      dropped += 1;
      return null;
    }
    return item;
  };

  const openQuestions = update.openQuestions
    .map((item) => keep(item, itemIsClean(item.text)))
    .filter((i): i is NonNullable<typeof i> => i !== null)
    .slice(0, LEDGER_CAPS.openQuestions);

  const triedAndFailed = update.triedAndFailed
    .map((item) => keep(item, itemIsClean(item.text)))
    .filter((i): i is NonNullable<typeof i> => i !== null)
    .slice(0, LEDGER_CAPS.triedAndFailed);

  const newTimeline = update.newTimeline
    .map((item) => keep(item, itemIsClean(item.what, [item.actor])))
    .filter((i): i is NonNullable<typeof i> => i !== null);

  // Timeline keeps the NEWEST entries when over the cap (oldest dropped first).
  const timeline = [...newTimeline]
    .sort((a, b) => (a.at === b.at ? a.citation.id - b.citation.id : a.at < b.at ? -1 : 1))
    .slice(-LEDGER_CAPS.timeline);

  const summaryClean = checkAssistantText(update.summary).ok;
  const hypothesisClean = update.currentHypothesis === null || checkAssistantText(update.currentHypothesis).ok;
  const nextStepClean = update.nextBestStep === null || checkAssistantText(update.nextBestStep).ok;
  if (!summaryClean || !hypothesisClean || !nextStepClean) redacted = true;

  const candidate = ticketLedger.safeParse({
    version: 1,
    ticketNumber: delta.ticketNumber,
    ticketId: delta.ticketId,
    updatedAt: now,
    lastEventId: delta.lastEventId,
    summary: summaryClean ? update.summary : 'Update withheld by the content guard.',
    currentHypothesis: hypothesisClean ? update.currentHypothesis : null,
    nextBestStep: nextStepClean ? update.nextBestStep : null,
    openQuestions,
    triedAndFailed,
    timeline,
  });
  if (!candidate.success) {
    // A shape the schema refuses (e.g. a summary that became empty) is not persisted: the existing
    // ledger stands, honestly unchanged.
    return {
      ledger: delta.existing ?? emptyLedger(delta, now),
      dropped: dropped + 1,
      redacted,
      changed: false,
    };
  }
  const ledger = candidate.data;
  const changed = !delta.existing || JSON.stringify({ ...delta.existing, updatedAt: now }) !== JSON.stringify(ledger);
  return { ledger, dropped, redacted, changed };
}

/** A ledger that says nothing yet (used only when the first update is refused). */
export function emptyLedger(delta: LedgerDelta, now: string): TicketLedger {
  return {
    version: 1,
    ticketNumber: delta.ticketNumber,
    ticketId: delta.ticketId,
    updatedAt: now,
    lastEventId: delta.lastEventId,
    summary: 'No update yet.',
    currentHypothesis: null,
    nextBestStep: null,
    openQuestions: [],
    triedAndFailed: [],
    timeline: [],
  };
}

/**
 * The exact prompt the one model step sees. The existing ledger (if any) plus the delta, and the
 * grounding rule. No ticket text beyond the rows the caller already read.
 */
export function ledgerPrompt(
  delta: LedgerDelta,
  ticket: { title: string; description: string; status: string; priority: string; category: string },
): string {
  const existing = delta.existing ? JSON.stringify(delta.existing) : 'none (first build)';
  const row = (kind: string, r: LedgerRow) => `- ${kind} #${r.id} at ${r.at} by ${r.actor}: ${r.text}`;
  const lines = [
    'You maintain a staff-internal case file (ledger) for ONE support ticket.',
    'Return the updated ledger object the schema describes. Every item must cite a comment or history id',
    'that appears in the input below, using { "kind": "comment" | "history", "id": <number> }.',
    'Do not invent facts, people or steps. If nothing new is worth recording, return the existing ledger unchanged.',
    '',
    `Ticket ${delta.ticketNumber}: [${ticket.status}/${ticket.priority}/${ticket.category}] ${ticket.title}`,
    ticket.description ? `Description: ${clip(ticket.description, 1200)}` : 'Description: (none)',
    '',
    'Existing ledger:',
    existing,
    '',
    'New comments:',
    delta.comments.length ? delta.comments.map((c) => row('comment', c)).join('\n') : '(none)',
    '',
    'New history:',
    delta.history.length ? delta.history.map((h) => row('history', h)).join('\n') : '(none)',
  ];
  return lines.join('\n');
}
