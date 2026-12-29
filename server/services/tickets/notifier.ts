import type { Task } from "@shared/schema";
import { storage } from "../../storage";
import { notifyTicket, ticketRecipients } from "../../realtime/ws";
import { notifyTicketWebhooks } from "../teamsNotifications";
import { logRouteError, describeError } from "../../http/errors";
import { isHindsightEnabled } from "../ai/hindsight";
import { scheduleLedgerUpdate } from "./ledgerScheduler";

/**
 * Everything that follows a ticket write besides the write itself: realtime
 * messages, Teams webhooks and knowledge-base learning. One module so REST and
 * MCP produce the same side effects. None of these may fail the write.
 */

const REASSIGN_KEYS = ["assigneeId", "assigneeType", "assigneeTeamId"];

export const isReassignment = (updates: Record<string, unknown>): boolean =>
  REASSIGN_KEYS.some((k) => k in updates);

/** Who can see the ticket right now (taken BEFORE a reassignment or delete). */
export const recipientsNow = (ticketId: number): Promise<string[]> =>
  ticketRecipients(ticketId).catch(() => [] as string[]);

export async function afterTicketUpdated(args: {
  ticketId: number;
  before: Pick<Task, "status">;
  updatedTask: Task;
  updates: Record<string, unknown>;
  actorId: string;
  recipientsBefore: string[];
  reassigns: boolean;
  actionBaseUrl: string | null;
}): Promise<void> {
  const { ticketId, before, updatedTask, updates, actorId, recipientsBefore, reassigns, actionBaseUrl } = args;

  // If the ticket was resolved, trigger knowledge base learning (policy-aware).
  if (updates.status === "resolved" && before.status !== "resolved") {
    try {
      const { knowledgeBaseService } = await import("../ai/knowledgeBase");
      const { getAISettings } = await import("../../admin/aiSettings");
      const aiSettings = await getAISettings();
      if (aiSettings.autoLearnEnabled) {
        await knowledgeBaseService.learnFromResolvedTicket(ticketId, {
          minScore: Math.max(0, Math.min(1, Number(aiSettings.minResolutionScore ?? 0))),
          requireApproval: !!aiSettings.articleApprovalRequired,
        });
      }
      console.log(`Knowledge base learning triggered for resolved ticket ${updatedTask.ticketNumber}`);
    } catch (error) {
      logRouteError("Error in knowledge base learning", error);
    }

    // Hindsight memory: a resolved ticket is learned so a future ticket can recall it.
    // Imported only when the feature is on, so with it off the resolve path is unchanged; the
    // call is itself best-effort and never throws.
    if (isHindsightEnabled()) {
      try {
        const { retainResolvedTicketMemory } = await import("../ai/hindsight");
        await retainResolvedTicketMemory(updatedTask);
      } catch (error) {
        console.error("Error storing resolved ticket in Hindsight memory:", describeError(error));
      }
    }
  }

  // Only webhooks whose owner can access this ticket (as updated) receive it.
  try {
    const actor = await storage.getUser(actorId);
    await notifyTicketWebhooks({
      task: updatedTask,
      kind: "updated",
      assignedToUserId: updates.assigneeId as string | null | undefined,
      actorEmail: actor?.email,
      actionUrl: actionBaseUrl === null ? null : `${actionBaseUrl}/my-tasks`,
    });
  } catch (error) {
    console.error("Error sending Teams notifications:", error instanceof Error ? error.name : "error");
  }

  // Realtime: everyone connected who can see the ticket as it is now (plus those who could before a reassignment).
  if (reassigns) {
    const recipientsAfter = await recipientsNow(ticketId);
    await notifyTicket(ticketId, "updated", [...recipientsBefore, ...recipientsAfter]);
  } else {
    await notifyTicket(ticketId, "updated");
  }

  // Continuity Ledger: one debounced (2s) ledger update for this ticket. Fire-and-forget; the
  // scheduler never throws into the ticket write.
  scheduleLedgerUpdate(ticketId);
}

export const notifyTicketDeleted = (ticketId: number, recipients: string[]) =>
  notifyTicket(ticketId, "deleted", recipients);

export const notifyCommentAdded = (ticketId: number) => notifyTicket(ticketId, "comment");
