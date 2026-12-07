import { and, eq, inArray, ne } from "drizzle-orm";
import type { Task } from "@shared/schema";
import { db } from "../../storage/db";
import { tasks } from "@shared/schema";
import { storage } from "../../storage";
import { defaultTriageAssignment } from "./triage";
import { afterTicketUpdated, recipientsNow } from "./notifier";
import { ensureAiSystemUser } from "../../utils/aiSystemUser";
import {
  DUPLICATE_LIVE_STATUSES,
  DUPLICATE_MIN_SIMILARITY,
  duplicateComment,
  duplicateSimilarity,
  duplicateWords,
} from "./duplicateMatch";

/**
 * Real-time duplicate detection for a new ticket.
 *
 * The customer files the same problem twice (once in the UI, once from the chat, or by replying to
 * email) and the support queue gets two rows, two auto-replies, and two people looking at one bug.
 * This step compares the new ticket with the CUSTOMER's OWN active tickets, and when one is the same
 * issue it links the two and moves the new one to the triage queue, so there is one tracker and one
 * reply instead of two.
 *
 * HOW A DUPLICATE IS DECIDED (deterministic, no model call):
 *   - Same creator, only. A "duplicate" never spans two customers: for a customer that would be a
 *     privacy leak, and two people reporting one outage are still two tickets for two people.
 *   - Only the creator's tickets that are still OPEN, IN_PROGRESS or ON_HOLD may be the main ticket.
 *     A resolved or closed ticket is not a tracker any more.
 *   - The problem text (title + description) of both tickets is normalised by duplicateMatch.ts and
 *     compared by Jaccard overlap. The best older ticket wins; the threshold is there too.
 *
 * WHAT IT WRITES on a duplicate:
 *   - `parentTicketId` - the tracker, a real ticket that exists and belongs to the same customer (a
 *     model or a caller can never point it at another customer's ticket, because it is read from the
 *     customer's own rows).
 *   - `duplicateOf` - the parent's ticket NUMBER, for the UI and for a person reading the row.
 *   - A history entry and one comment on the new ticket pointing to the tracker; the auto-response
 *     path sees `duplicateOf` and skips its second answer instead of contradicting the first one.
 *   - It does NOT move status: a support agent still decides how the tracker itself is resolved.
 *
 * The write is a normal ticket update (storage.updateTask + afterTicketUpdated as the AI system
 * user), so history, realtime and the Teams webhook behave exactly as for a person's change. Never
 * throws: a duplicate check must never fail a ticket create.
 */

export interface DuplicateMatch {
  /** The tracker: the older ticket that stays the main one. */
  parent: { id: number; ticketNumber: string; title: string };
  /** 0..1: Jaccard overlap of the two problem texts. */
  similarity: number;
}

/**
 * Finds the best live ticket of the SAME customer that reports the same problem, or null.
 * Pure read: no write, no model, so it can be tested on seeded rows.
 */
export async function findDuplicate(
  candidate: Pick<Task, "id" | "createdBy" | "title" | "description">
): Promise<DuplicateMatch | null> {
  if (!candidate.createdBy) return null;
  const rows = await db
    .select({ id: tasks.id, ticketNumber: tasks.ticketNumber, title: tasks.title, description: tasks.description })
    .from(tasks)
    .where(
      and(
        eq(tasks.createdBy, candidate.createdBy),
        inArray(tasks.status, [...DUPLICATE_LIVE_STATUSES]),
        ne(tasks.id, candidate.id)
      )
    );
  if (rows.length === 0) return null;

  const mine = duplicateWords(candidate.title, candidate.description ?? "");
  let best: DuplicateMatch | null = null;
  for (const row of rows) {
    const score = duplicateSimilarity(mine, duplicateWords(row.title, row.description ?? ""));
    if (score < DUPLICATE_MIN_SIMILARITY) continue;
    if (!best || score > best.similarity) {
      best = { parent: { id: row.id, ticketNumber: row.ticketNumber, title: row.title }, similarity: score };
    }
  }
  return best;
}

/**
 * On a duplicate: link it to the tracker, point it back with `duplicateOf`, add the one comment and
 * record the history entry. Returns what it did (also the return a caller can log). Never throws.
 */
export async function markDuplicate(
  task: Task,
  match: DuplicateMatch,
  actionBaseUrl: string | null = null
): Promise<{ linked: boolean; parentTicketNumber: string; similarity: number } | null> {
  try {
    const actor = await ensureAiSystemUser();
    if (!actor) return null;

    // Re-read: routing or a person may have picked the ticket up between the check and this write.
    const current = await storage.getTask(task.id);
    if (!current || current.duplicateOf || current.parentTicketId) return null;

    const recipientsBefore = await recipientsNow(current.id);
    const updates = {
      parentTicketId: match.parent.id,
      duplicateOf: match.parent.ticketNumber,
    } as Record<string, unknown>;
    const updatedTask = await storage.updateTask(current.id, updates as never, actor);

    // Put the linked ticket back in triage so a person sees it with its parent, not as fresh work.
    const triage = await defaultTriageAssignment();
    if (triage) {
      const beforeMove = await recipientsNow(updatedTask.id);
      const moved = await storage.updateTask(
        updatedTask.id,
        { assigneeType: "team", assigneeTeamId: triage.assigneeTeamId, assigneeId: null } as never,
        actor
      );
      await afterTicketUpdated({
        ticketId: moved.id,
        before: updatedTask,
        updatedTask: moved,
        updates: { assigneeType: "team", assigneeTeamId: triage.assigneeTeamId },
        actorId: actor,
        recipientsBefore: beforeMove,
        reassigns: true,
        actionBaseUrl,
      });
    } else {
      await afterTicketUpdated({
        ticketId: updatedTask.id,
        before: current,
        updatedTask,
        updates,
        actorId: actor,
        recipientsBefore,
        reassigns: false,
        actionBaseUrl,
      });
    }

    await storage.addTaskComment({
      taskId: current.id,
      userId: actor,
      content: duplicateComment(match.parent.ticketNumber),
    } as never);

    return { linked: true, parentTicketNumber: match.parent.ticketNumber, similarity: match.similarity };
  } catch (error) {
    // Log the id and error type only: never the ticket text.
    console.error(`duplicate detection for ticket ${task.id} failed: ${error instanceof Error ? error.name : "error"}`);
    return null;
  }
}

/**
 * The create-time step, in the triage chain: find a duplicate and mark it. It runs BEFORE the
 * auto-response (createTimeAutoResponse runs after this), and a linked ticket is skipped there.
 */
export async function runDuplicateDetection(
  task: Task,
  actionBaseUrl: string | null = null
): Promise<DuplicateMatch | null> {
  try {
    const match = await findDuplicate(task);
    if (!match) return null;
    await markDuplicate(task, match, actionBaseUrl);
    console.log(
      `duplicate detection for ticket ${task.id}: linked to ${match.parent.ticketNumber} ` +
        `(similarity ${(match.similarity * 100).toFixed(0)}%)`
    );
    return match;
  } catch (error) {
    console.error(`duplicate detection for ticket ${task.id} failed: ${error instanceof Error ? error.name : "error"}`);
    return null;
  }
}
