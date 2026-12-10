import type { Task, User } from "@shared/schema";
import { and, eq } from "drizzle-orm";
import { db } from "../../storage/db";
import { tasks } from "@shared/schema";
import { ticketVisibilityWhere } from "../../permissions/ticketAccess";
import { findProvenSolutions } from "./provenSolutions";
import { findDuplicate } from "./duplicateDetector";
import { getTicketHistory } from "./ticketService";

/**
 * NEXT BEST ACTION (idea 5) — one deterministic read that tells a support agent what to do NOW.
 *
 * WHY. A staff member opens a ticket and has to re-derive the same three questions every time: is
 * there an answer already? is this the same problem as another live ticket? how long has it been
 * sitting, and has anyone replied? Each question is one lookup in the app; together they are the
 * whole triage decision. This service answers all three in ONE call, ranked, so the agent's first
 * word is an action instead of another search.
 *
 * HOW IT DECIDES (deterministic — no model call):
 *   1. ANSWER: findProvenSolutions with the ticket's own problem text (closed tickets whose staff
 *      reply resolved a similar problem), scored by the SAME ranker the proven-solutions tool uses.
 *      A precedent above the answer threshold is an action.
 *   2. DUPLICATE: findDuplicate — the SAME rule the create-time duplicate detector applies (same
 *      customer only, live tracker only, duplicateMatch.ts word overlap). The older ticket is the
 *      tracker.
 *   3. STALL: getTicketHistory — days since the last event, and whether any staff member has EVER
 *      replied. A stalled ticket with no staff reply is an escalation; with one, a follow-up.
 *
 * Every read is the service rule the app already applies (ticketVisibilityWhere, the duplicate
 * detector, the proven-solutions scope), so a caller sees only what they could already open in the
 * app. The result cites ticket numbers and clipped titles, never another customer's text.
 */

/** A precedent this close is treated as a real answer (the proven-solutions tool's own bar). */
export const ANSWER_MIN_SIMILARITY = 0.5;
/** How many days of silence make a live ticket stalled. */
export const STALL_DAYS = 3;

/** One ranked suggestion. */
export interface NextAction {
  action: "answer" | "merge" | "escalate" | "reply" | "review";
  /** One line the agent can read out. */
  headline: string;
  /** The facts the suggestion rests on (cited numbers only). */
  evidence: string[];
  /** 0-1, deterministic: similarity for answer/merge, age for escalate/reply. */
  confidence: number;
}

export interface NextBestAction {
  ticketNumber: string;
  status: string;
  priority: string;
  /** True when no staff member has ever commented on the ticket. */
  awaitingFirstReply: boolean;
  /** Days since the ticket's last history event (or its creation when the history is empty). */
  daysSinceActivity: number | null;
  actions: NextAction[];
}

/** Clips a cited title, so one long title cannot flood the tool result. */
export function cite(text: string, max = 120): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/**
 * The next best action for ONE ticket the user can already see. Read-only; each read is
 * best-effort, so one failing lookup costs its own suggestion and never the whole report.
 */
export async function computeNextBestAction(
  user: User,
  task: Task,
  /** Clock for the stall rule; a test passes a fixed instant. Defaults to now. */
  now: number = Date.now(),
): Promise<NextBestAction> {
  const problem = `${task.title} ${task.description ?? ""}`.trim();
  const actions: NextAction[] = [];

  // 1. A proven fix from a closed ticket.
  try {
    const { solutions } = await findProvenSolutions(user, { query: problem.slice(0, 500), limit: 5 });
    const above = solutions.filter((s) => s.similarity >= ANSWER_MIN_SIMILARITY);
    if (above.length > 0) {
      actions.push({
        action: "answer",
        headline: `Answer now: a closed ticket with a proven fix matches this problem (${above[0].ticketNumber}).`,
        evidence: [
          `${above[0].ticketNumber}: ${cite(above[0].title)} (similarity ${above[0].similarity})`,
          `Fix used: ${cite(above[0].resolution, 160)}`,
          ...(above.length > 1 ? [`${above.length - 1} more precedent(s) above the bar.`] : []),
        ],
        confidence: above[0].similarity,
      });
    }
  } catch {
    // The precedent search is best-effort; the rest of the report still stands.
  }

  // 2. A live duplicate of the SAME customer (the create-time rule, applied to this ticket now).
  try {
    const duplicate = await findDuplicate({
      id: task.id,
      createdBy: task.createdBy,
      title: task.title,
      description: task.description ?? "",
    });
    if (duplicate) {
      actions.push({
        action: "merge",
        headline: `Merge: this is the same problem as live ticket ${duplicate.parent.ticketNumber}.`,
        evidence: [
          `${duplicate.parent.ticketNumber}: ${cite(duplicate.parent.title)} (similarity ${duplicate.similarity})`,
          "The older ticket is the tracker; link this one to it instead of replying twice.",
        ],
        confidence: duplicate.similarity,
      });
    }
  } catch {
    // A duplicate read that fails must not hide the rest of the report.
  }

  // 3. Stall: days since the last event, and whether a STAFF member has ever commented.
  //    getTicketHistory is oldest-first and each entry carries the actor as a projected user,
  //    so "ever replied" is a history read and "how quiet" is its newest entry (or creation).
  let daysSinceActivity: number | null = null;
  let awaitingFirstReply = true;
  try {
    const history = await getTicketHistory(user, task.id);
    const latest = history[history.length - 1]?.createdAt ?? task.createdAt ?? null;
    if (latest) {
      daysSinceActivity = Math.floor((now - new Date(latest).getTime()) / 86_400_000);
    }
    // A staff reply is a history 'commented' entry (storage.addTaskComment writes it) whose actor
    // is not the ticket's own creator. The history actor is projected for this viewer, so the role
    // is read from the STORAGE row only when the caller may see it - here the viewer is always staff
    // (the tool is staff-only), and a customer's own comment is recognised by the creator id.
    awaitingFirstReply = !history.some(
      (entry) => entry.action === "commented" && entry.userId !== task.createdBy,
    );
    if (daysSinceActivity !== null && daysSinceActivity >= STALL_DAYS) {
      actions.push({
        action: awaitingFirstReply ? "escalate" : "reply",
        headline: awaitingFirstReply
          ? `Escalate: ${daysSinceActivity} day(s) with no staff reply on a ${task.priority} ticket.`
          : `Follow up: ${daysSinceActivity} day(s) since the last activity on a ${task.priority} ticket.`,
        evidence: [
          `Last activity ${daysSinceActivity} day(s) ago.`,
          awaitingFirstReply ? "No staff member has replied yet." : "The ticket has been worked, but is quiet now.",
        ],
        confidence: Math.min(1, daysSinceActivity / 10),
      });
    }
  } catch {
    // History is best-effort too; a stalled read says so by its absence.
  }

  if (actions.length === 0) {
    actions.push({
      action: "review",
      headline: "No precedent, no duplicate, no stall: read the ticket and work it by hand.",
      evidence: ["Nothing above the thresholds — the deterministic reads found nothing to act on."],
      confidence: 0,
    });
  }

  // Ranked: the highest confidence first; ties keep the order the checks ran in.
  actions.sort((a, b) => b.confidence - a.confidence);

  return {
    ticketNumber: task.ticketNumber,
    status: task.status,
    priority: task.priority,
    awaitingFirstReply,
    daysSinceActivity,
    actions,
  };
}

/**
 * The tool's entry point: one ticket by id or number (the same ref get_ticket takes), scoped by the
 * caller's own visibility. An unknown or invisible ticket is null — the tool answers NOT_FOUND and
 * never leaks that a ticket exists outside the caller's scope.
 */
export async function nextBestActionFor(user: User, ref: string | number): Promise<NextBestAction | null> {
  const id = typeof ref === "number" ? ref : Number(String(ref).trim());
  if (!Number.isInteger(id) || id <= 0) return null;
  const rows = await db
    .select()
    .from(tasks)
    .where(and(ticketVisibilityWhere(user), eq(tasks.id, id)))
    .limit(1);
  const task = rows[0];
  if (!task) return null;
  return computeNextBestAction(user, task);
}
