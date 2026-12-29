/**
 * The Agent Continuity Ledger's shapes: one small structured case-file per ticket.
 *
 * WHAT IT IS. Comments say what happened; the ledger says what to do next. It is derived state
 * built from the ticket's own history and comments — never a replacement for them — and every line
 * it carries a citation back to the comment or history row it came from.
 *
 * WHY A SCHEMA. The update comes from a model, so it is asked for an object (`.strict()`), not
 * JSON in a prompt and a parse. An extra field is refused; a missing field is an error. The
 * grounding rule (rules.ts validateLedger) then drops any line whose citation is not a real id on
 * this ticket, so a model can only add a line it can point at.
 *
 * VERSIONS. `version` is the contract between the app, the sidecar and the tests; bump it before
 * changing a field's meaning.
 */
import { z } from 'zod';

/** A citation: must point at a real history row or comment of THIS ticket. */
export const ledgerCitation = z
  .object({
    kind: z.enum(['comment', 'history']),
    id: z.number().int().positive(),
  })
  .strict();

export const ledgerItem = z
  .object({
    text: z.string().trim().min(3).max(240),
    citation: ledgerCitation,
    at: z.string().datetime(),
  })
  .strict();

export const ledgerTimelineEntry = z
  .object({
    at: z.string().datetime(),
    actor: z.string().max(80).describe('Display name only, never an email or id'),
    what: z.string().trim().min(3).max(160),
    citation: ledgerCitation,
  })
  .strict();

/** Caps for every list: a case-file is short by design; the oldest timeline entries go first. */
export const LEDGER_CAPS = {
  openQuestions: 5,
  triedAndFailed: 8,
  timeline: 12,
} as const;

/** The persisted case file — ONE per ticket. */
export const ticketLedger = z
  .object({
    version: z.literal(1),
    ticketNumber: z.string().regex(/^TKT-\d{4}-\d+$/),
    ticketId: z.number().int().positive(),
    updatedAt: z.string().datetime(),
    /** Last comment/history id folded into the ledger; makes updates incremental + idempotent. */
    lastEventId: z.number().int().nonnegative(),
    /** One-line state of the case right now. */
    summary: z.string().trim().max(280),
    currentHypothesis: z.string().trim().max(240).nullable(),
    nextBestStep: z.string().trim().max(240).nullable(),
    openQuestions: z.array(ledgerItem).max(LEDGER_CAPS.openQuestions),
    triedAndFailed: z.array(ledgerItem).max(LEDGER_CAPS.triedAndFailed),
    timeline: z.array(ledgerTimelineEntry).max(LEDGER_CAPS.timeline),
  })
  .strict();

export type TicketLedger = z.infer<typeof ticketLedger>;

/** What the app sends to POST /ledger (a numeric id or a ticket number). */
export const ledgerRequestInput = z
  .object({
    ticketId: z.union([z.number().int().positive(), z.string().regex(/^TKT-\d{4}-\d+$/)]),
  })
  .strict();

export type LedgerRequestInput = z.infer<typeof ledgerRequestInput>;

/** What the model returns for one update — the same shape as the ledger, without bookkeeping. */
export const ledgerUpdateOutput = z
  .object({
    summary: z.string().trim().max(280),
    currentHypothesis: z.string().trim().max(240).nullable(),
    nextBestStep: z.string().trim().max(240).nullable(),
    openQuestions: z.array(ledgerItem).max(LEDGER_CAPS.openQuestions),
    triedAndFailed: z.array(ledgerItem).max(LEDGER_CAPS.triedAndFailed),
    newTimeline: z.array(ledgerTimelineEntry).max(LEDGER_CAPS.timeline),
  })
  .strict();

export type LedgerUpdateOutput = z.infer<typeof ledgerUpdateOutput>;

/** Workflow input and output (ticket-ledger-workflow.ts). */
export const ledgerWorkflowInput = z.object({
  ticketId: z
    .union([z.number().int().positive(), z.string().regex(/^TKT-\d{4}-\d+$/)])
    .describe('Ticket id or number, e.g. TKT-2026-0151 or 151'),
});

export const ledgerWorkflowOutput = z.object({
  ticketId: z.number().int().positive(),
  ticketNumber: z.string(),
  /** False when the delta had nothing new (idempotent re-run): nothing was written. */
  changed: z.boolean(),
  ledger: ticketLedger.nullable(),
});

export type LedgerWorkflowOutput = z.infer<typeof ledgerWorkflowOutput>;
