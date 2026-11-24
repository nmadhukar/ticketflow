import { createHash } from "crypto";
import { and, desc, eq, gt, inArray, isNotNull, lt, or } from "drizzle-orm";
import { assistantWriteProposals, type AssistantWriteProposal, type User } from "@shared/schema";
import type { AssistantAgentId } from "@shared/assistant";
import { db } from "../storage/db";
import { addComment, closeTicket, createTicket, getTicket, prepareTicketCreate } from "../services/tickets/ticketService";
import { commentBodySchema } from "../services/tickets/commentSchema";
import { TicketError } from "../services/tickets/ticketError";
import { publicBaseUrl } from "../utils/appBaseUrl";
import { logAssistantSecurityEvent, recordAssistantAudit } from "./securityLog";
import { checkProposalPayload, guardRefusal } from "./contentGuard";

/**
 * Assistant-proposed writes. The assistant never writes a ticket or a comment: its propose_* tools
 * record a proposal here and the user decides on a card in the chat. Only the user's Confirm
 * executes it, once, as that user, through the same ticket service REST uses, so every rule
 * (access, validation, notifications, history) applies exactly as if they had typed it themselves.
 *
 *   - Proposing already checks access and validates, so a proposal the user could not make is
 *     refused at once, and the model hears why.
 *   - Confirming checks again (access may have changed) and claims the proposal atomically
 *     (pending -> executing): a double click or a retried request executes it at most once.
 *   - A repeated proposal (same user, action and content within DEDUPE_MINUTES) returns the
 *     pending one instead of a second card, which also absorbs a model or network retry.
 */

export type ProposalAction = "create_ticket" | "add_comment" | "close_ticket";
export const PROPOSAL_TTL_MINUTES = 15;
const DEDUPE_MINUTES = 10;
/** The only fields a proposed ticket may set: what a customer would type into "New ticket". */
const TICKET_FIELDS = ["title", "description", "category", "priority"] as const;

export interface RunContext {
  runId: string;
  agentId: AssistantAgentId;
}

export interface ProposalView {
  proposalId: string;
  action: ProposalAction;
  status: "pending";
  expiresAt: string;
  ticket?: { id: number; ticketNumber: string; title: string };
  draft: Record<string, unknown>;
  /** Read by the model: it must not claim anything was done. */
  note: string;
}

const NOTE =
  "Nothing has been posted. The user must review this on the card and press Confirm; until then, say it is waiting for their confirmation.";

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * The content guard, as the model must hear it. A refused draft is a TicketError(VALIDATION), the
 * same shape as any other refusal, so the assistant gets the reason back and rewrites instead of
 * believing a card was shown. Never logs the matched text (it may be the abuse itself).
 */
function guardOrThrow(payload: Record<string, unknown>, action: ProposalAction, userId: string): void {
  const verdict = checkProposalPayload(payload);
  if (verdict.ok) return;
  logAssistantSecurityEvent({ event: "write_refused", reason: `${action}:guard_${verdict.kind}`, userId });
  throw new TicketError("VALIDATION", guardRefusal(verdict));
}

/** Same fields with the same values, whatever the key order. */
function sameContent(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return Array.from(keys).every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
}

function pickTicketFields(input: unknown): Record<string, unknown> {
  const source = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  return Object.fromEntries(TICKET_FIELDS.filter((k) => source[k] !== undefined && source[k] !== null).map((k) => [k, source[k]]));
}

function view(row: AssistantWriteProposal, ticket?: ProposalView["ticket"]): ProposalView {
  const action = row.action as ProposalAction;
  return {
    proposalId: row.id,
    action,
    status: "pending",
    expiresAt: row.expiresAt.toISOString(),
    ...(ticket ? { ticket } : {}),
    draft: (row.payload as Record<string, unknown>) ?? {},
    note: PROPOSAL_NOTE[action] ?? NOTE,
  };
}

async function record(
  user: User,
  run: RunContext,
  action: ProposalAction,
  ticketId: number | null,
  payload: Record<string, unknown>,
): Promise<AssistantWriteProposal> {
  const digest = sha256({ action, ticketId, payload });
  const now = new Date();
  const [existing] = await db
    .select()
    .from(assistantWriteProposals)
    .where(
      and(
        eq(assistantWriteProposals.userId, user.id),
        eq(assistantWriteProposals.action, action),
        eq(assistantWriteProposals.payloadSha256, digest),
        eq(assistantWriteProposals.status, "pending"),
        gt(assistantWriteProposals.expiresAt, now),
        gt(assistantWriteProposals.createdAt, new Date(now.getTime() - DEDUPE_MINUTES * 60_000)),
      ),
    )
    .limit(1);
  if (existing) return existing;

  const [row] = await db
    .insert(assistantWriteProposals)
    .values({
      userId: user.id,
      agentId: run.agentId,
      runId: run.runId,
      action,
      ticketId,
      payload,
      payloadSha256: digest,
      expiresAt: new Date(now.getTime() + PROPOSAL_TTL_MINUTES * 60_000),
    })
    .returning();
  logAssistantSecurityEvent({ event: "write_proposed", reason: action, userId: user.id, runId: run.runId, agentId: run.agentId, proposalId: row.id, ticketId });
  return row;
}

/** propose_ticket: a new ticket as this user, validated now and created only on Confirm. */
export async function proposeTicket(user: User, run: RunContext, input: unknown): Promise<ProposalView> {
  const payload = pickTicketFields(input);
  // Code, not a prompt: profanity/insults/threats and credentials are refused here, whatever the
  // model was told. Runs before validation so an abusive draft never reaches a card.
  guardOrThrow(payload, "create_ticket", user.id);
  // The same validation "New ticket" runs; nothing is created.
  await prepareTicketCreate(user, payload);
  return view(await record(user, run, "create_ticket", null, payload));
}

/** propose_comment: a comment on a ticket this user can see, posted only on Confirm. */
export async function proposeComment(user: User, run: RunContext, ticketId: number, content: unknown): Promise<ProposalView> {
  const ticket = await getTicket(user, ticketId); // access check: NOT_FOUND / FORBIDDEN as REST
  const parsed = commentBodySchema.safeParse({ content });
  if (!parsed.success) throw new TicketError("VALIDATION", "A comment needs 1 to 10000 characters of text.");
  guardOrThrow({ content: parsed.data.content }, "add_comment", user.id);
  const row = await record(user, run, "add_comment", ticket.id, { content: parsed.data.content });
  return view(row, { id: ticket.id, ticketNumber: ticket.ticketNumber, title: ticket.title });
}

/**
 * propose_close_ticket: "is it sorted? shall I close it?" as a card. Nothing is closed until the
 * user presses Confirm, and the close itself runs through closeTicket's own rules (a customer may not
 * close, an illegal workflow move is refused), so the assistant can never close a ticket on its own.
 */
export async function proposeCloseTicket(user: User, run: RunContext, ticketId: number): Promise<ProposalView> {
  const ticket = await getTicket(user, ticketId); // access check: NOT_FOUND / FORBIDDEN as REST
  if (ticket.status === "closed") throw new TicketError("INVALID_STATE", "That ticket is already closed.");
  const row = await record(user, run, "close_ticket", ticket.id, { status: "closed" });
  return view(row, { id: ticket.id, ticketNumber: ticket.ticketNumber, title: ticket.title });
}

export type DecisionResult =
  | { status: "executed"; action: ProposalAction; ticketNumber?: string; commentId?: number }
  | { status: "rejected" };

/** What each action's tool call looks like in the chat, for the copy the model must not spoof. */
export const PROPOSAL_NOTE: Record<ProposalAction, string> = {
  create_ticket: NOTE,
  add_comment: NOTE,
  close_ticket:
    "Nothing has been closed. The user must decide on the card; until they do, say the ticket is still open and waiting for their confirmation.",
};

/** Why a decision cannot be made; mapped to HTTP by the route. */
export class ProposalDecisionError extends Error {
  constructor(
    public readonly code: "not_found" | "already_decided" | "expired",
    public readonly current?: { status: string; resultRef: string | null },
  ) {
    super(code);
  }
}

async function loadOwn(user: User, id: string): Promise<AssistantWriteProposal> {
  const [row] = await db
    .select()
    .from(assistantWriteProposals)
    .where(and(eq(assistantWriteProposals.id, id), eq(assistantWriteProposals.userId, user.id)))
    .limit(1);
  // Someone else's proposal is indistinguishable from none.
  if (!row) throw new ProposalDecisionError("not_found");
  return row;
}

/** Why a pending-only update matched nothing. */
async function explain(user: User, id: string): Promise<never> {
  const row = await loadOwn(user, id);
  if (row.status === "pending" && row.expiresAt <= new Date()) {
    await db.update(assistantWriteProposals).set({ status: "expired" }).where(and(eq(assistantWriteProposals.id, id), eq(assistantWriteProposals.status, "pending")));
    throw new ProposalDecisionError("expired");
  }
  throw new ProposalDecisionError("already_decided", { status: row.status, resultRef: row.resultRef });
}

const pendingAndLive = (user: User, id: string) =>
  and(
    eq(assistantWriteProposals.id, id),
    eq(assistantWriteProposals.userId, user.id),
    eq(assistantWriteProposals.status, "pending"),
    gt(assistantWriteProposals.expiresAt, new Date()),
  );

/**
 * The user's own proposals still waiting for a decision, newest first.
 *
 * The copilot popup reads this after each answer: when the app prepares the card itself (a customer
 * asked for a ticket and the model did not propose one - proposalCard.ts), there is no tool call for
 * CopilotKit to render, so the card is drawn from this list instead.
 */
export async function pendingProposals(user: User, limit = 5): Promise<ProposalView[]> {
  const rows = await db
    .select()
    .from(assistantWriteProposals)
    .where(
      and(
        eq(assistantWriteProposals.userId, user.id),
        eq(assistantWriteProposals.status, "pending"),
        gt(assistantWriteProposals.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(assistantWriteProposals.createdAt))
    .limit(limit);
  return rows.map((row) => view(row));
}

export async function rejectProposal(user: User, id: string): Promise<DecisionResult> {
  const [row] = await db
    .update(assistantWriteProposals)
    .set({ status: "rejected", decidedAt: new Date() })
    .where(pendingAndLive(user, id))
    .returning();
  if (!row) return explain(user, id);
  logAssistantSecurityEvent({ event: "write_rejected", reason: row.action, userId: user.id, runId: row.runId, agentId: row.agentId, proposalId: row.id, ticketId: row.ticketId });
  return { status: "rejected" };
}

/**
 * Executes a proposal as `user` (the session's freshly loaded row). `edits` lets the user change
 * the text on the card before confirming; it is validated like the original.
 */
export async function confirmProposal(user: User, id: string, edits: unknown = undefined): Promise<DecisionResult> {
  const row = await loadOwn(user, id);
  if (row.status !== "pending" || row.expiresAt <= new Date()) return explain(user, id);

  const action = row.action as ProposalAction;
  const original = (row.payload as Record<string, unknown>) ?? {};
  const changed = edits && typeof edits === "object" ? (edits as Record<string, unknown>) : {};
  const finalPayload: Record<string, unknown> =
    action === "add_comment"
      ? { content: typeof changed.content === "string" ? changed.content : original.content }
      : action === "close_ticket"
        ? { ...original }
        : { ...original, ...pickTicketFields(changed) };

  // Validate BEFORE claiming: a rejected edit leaves the proposal pending, so the user can fix the
  // text on the card and confirm again.
  if (action === "add_comment") {
    if (!commentBodySchema.safeParse({ content: finalPayload.content }).success) {
      throw new TicketError("VALIDATION", "A comment needs 1 to 10000 characters of text.");
    }
  } else if (action === "create_ticket") {
    await prepareTicketCreate(user, finalPayload);
  }
  // close_ticket needs no pre-check: closeTicket applies access and the workflow on execution, and a
  // VALIDATION/INVALID_STATE refusal there leaves the proposal pending (the branch below).

  // The user's decision is on the record before anything is written: if it cannot be recorded,
  // nothing is (AuditUnavailableError, a 503).
  await recordAssistantAudit(
    { event: "write_confirmed", reason: action, userId: user.id, runId: row.runId, agentId: row.agentId, proposalId: row.id, ticketId: row.ticketId },
    { required: true },
  );

  // Claim, so a second confirm (double click, retry) finds nothing to claim.
  const [claimed] = await db
    .update(assistantWriteProposals)
    .set({ status: "executing", decidedAt: new Date() })
    .where(pendingAndLive(user, id))
    .returning();
  if (!claimed) return explain(user, id);
  const audit = { userId: user.id, runId: claimed.runId, agentId: claimed.agentId, proposalId: claimed.id, ticketId: claimed.ticketId };

  let result: DecisionResult;
  let resultRef: string;
  try {
    if (action === "add_comment") {
      const comment = await addComment(user, claimed.ticketId!, finalPayload.content);
      result = { status: "executed", action, commentId: comment.id };
      resultRef = `comment:${comment.id}`;
    } else if (action === "close_ticket") {
      const closed = await closeTicket(user, claimed.ticketId!);
      result = { status: "executed", action, ticketNumber: closed.ticketNumber };
      resultRef = `closed:${closed.ticketNumber}`;
    } else {
      const ticket = await createTicket(user, finalPayload, { actionBaseUrl: publicBaseUrl() });
      result = { status: "executed", action, ticketNumber: ticket.ticketNumber };
      resultRef = ticket.ticketNumber;
    }
  } catch (error) {
    const failureCode = error instanceof TicketError ? error.code : "INTERNAL";
    // A validation refusal (rules checked again by the service) leaves it decidable; anything else
    // (no access any more, an internal error) is final.
    await db
      .update(assistantWriteProposals)
      .set(failureCode === "VALIDATION" ? { status: "pending", decidedAt: null } : { status: "failed", failureCode })
      .where(and(eq(assistantWriteProposals.id, id), eq(assistantWriteProposals.status, "executing")));
    logAssistantSecurityEvent({ event: "write_failed", reason: `${action}:${failureCode}`, ...audit });
    throw error;
  }

  // The write happened. From here the user is told so whatever the bookkeeping does: a failure to
  // record it must never turn a posted comment into a reported error (cleanUpProposals settles a
  // row left "executing").
  try {
    await db
      .update(assistantWriteProposals)
      .set({ status: "executed", resultRef, payload: finalPayload, payloadSha256: sha256({ action, ticketId: claimed.ticketId, payload: finalPayload }) })
      .where(eq(assistantWriteProposals.id, id));
  } catch (error) {
    console.error(`assistant proposal ${id}: written, but its status was not saved [${error instanceof Error ? error.name : "error"}]`);
  }
  const edited = !sameContent(finalPayload, original);
  logAssistantSecurityEvent({ event: "write_executed", reason: edited ? `${action}:edited` : action, ...audit });
  return result;
}

/** A proposal "executing" for longer than this was interrupted (a crash between claim and outcome). */
export const INTERRUPTED_AFTER_MINUTES = 10;

/**
 * Retention: pending proposals past their expiry become expired; one left "executing" (the process
 * stopped between the claim and the outcome) becomes failed, INTERRUPTED; proposed text is cleared
 * 7 days after a proposal is decided or expired; rows are deleted after 90 days.
 */
export async function cleanUpProposals(
  now = new Date(),
): Promise<{ expired: number; interrupted: number; cleared: number; deleted: number }> {
  const day = 24 * 60 * 60 * 1000;
  const interrupted = await db
    .update(assistantWriteProposals)
    .set({ status: "failed", failureCode: "INTERRUPTED" })
    .where(
      and(
        eq(assistantWriteProposals.status, "executing"),
        lt(assistantWriteProposals.decidedAt, new Date(now.getTime() - INTERRUPTED_AFTER_MINUTES * 60_000)),
      ),
    )
    .returning({ id: assistantWriteProposals.id });
  const expired = await db
    .update(assistantWriteProposals)
    .set({ status: "expired" })
    .where(and(eq(assistantWriteProposals.status, "pending"), lt(assistantWriteProposals.expiresAt, now)))
    .returning({ id: assistantWriteProposals.id });
  const cleared = await db
    .update(assistantWriteProposals)
    .set({ payload: null })
    .where(
      and(
        isNotNull(assistantWriteProposals.payload),
        inArray(assistantWriteProposals.status, ["executed", "rejected", "expired", "failed"]),
        or(lt(assistantWriteProposals.decidedAt, new Date(now.getTime() - 7 * day)), lt(assistantWriteProposals.expiresAt, new Date(now.getTime() - 7 * day))),
      ),
    )
    .returning({ id: assistantWriteProposals.id });
  const deleted = await db
    .delete(assistantWriteProposals)
    .where(lt(assistantWriteProposals.createdAt, new Date(now.getTime() - 90 * day)))
    .returning({ id: assistantWriteProposals.id });
  return { expired: expired.length, interrupted: interrupted.length, cleared: cleared.length, deleted: deleted.length };
}

/** Hourly, unref'd (as tickets/autoClose.ts), once the assistant is enabled. */
export function startProposalCleanup(log: (line: string) => void = console.log): NodeJS.Timeout {
  const run = () =>
    cleanUpProposals()
      .then(
        (r) =>
          (r.expired || r.interrupted || r.cleared || r.deleted) &&
          log(`assistant proposals: ${r.expired} expired, ${r.interrupted} interrupted, ${r.cleared} cleared, ${r.deleted} deleted`),
      )
      .catch((error) => console.error(`assistant proposal cleanup failed [${error instanceof Error ? error.name : "error"}]`));
  void run();
  const timer = setInterval(run, 60 * 60 * 1000);
  timer.unref();
  return timer;
}
