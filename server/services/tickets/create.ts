import { insertTaskSchema, type Task } from "@shared/schema";
import { storage } from "../../storage";
import type { DbTx } from "../../storage/db";
import { notifyTicketWebhooks } from "../teamsNotifications";
import { runCreateTimeAutoResponse } from "../ai/createTimeAutoResponse";
import { runDuplicateDetection } from "./duplicateDetector";
import { applySlaToNewTicket } from "../sla/slaService";
import { scheduleLedgerUpdate } from "./ledgerScheduler";

/**
 * The one place a validated ticket becomes a row: the insert schema, the author, and
 * storage.createTask (which takes the ticket number from the counter and writes the
 * history entry). POST /api/tasks and inbound email both end here. `fields` has already
 * passed createTicketSchema; `createdBy` always comes from the caller, never from input.
 *
 * `suggestedTeamId` is the ONLY team input that means "a suggestion" (the AI routing step confirms
 * or corrects it). A team otherwise arrives as `teamId` (a create-time routing hint) or as
 * `assigneeType: "team"` + `assigneeTeamId` (the customer's own, final choice). Reading the
 * assignment ids as a suggestion here sent that choice to the triage queue instead of respecting it.
 */
export async function createTicketRecord(
  fields: Record<string, unknown>,
  createdBy: string,
  tx?: DbTx
): Promise<Task> {
  // `teamId`/`departmentId` are create-time routing hints, not columns, and the insert schema below
  // drops them.
  const suggested = fields.suggestedTeamId;
  const suggestedTeamId =
    typeof suggested === "number" && Number.isInteger(suggested) && suggested > 0 ? suggested : undefined;
  // `suggestedTeamId` is not part of the create body (it is server-owned), so it is set on the
  // parsed data rather than parsed into it.
  const taskData = { ...insertTaskSchema.parse({ ...fields, createdBy }), suggestedTeamId };
  // R46: with a `tx` (inbound email) the number, the row and the history entry all join it.
  return tx ? storage.createTask(taskData, tx) : storage.createTask(taskData);
}

/** Sends a "ticket:created" realtime message to one user. Registered by registerRoutes, which owns the sockets. */
export type TicketCreatedBroadcaster = (task: Task, userId: string) => void;

let broadcaster: TicketCreatedBroadcaster | null = null;

export function setTicketCreatedBroadcaster(fn: TicketCreatedBroadcaster | null): void {
  broadcaster = fn;
}

/** True once registerRoutes has wired the realtime broadcast (a guard against a merge dropping it). */
export function hasTicketCreatedBroadcaster(): boolean {
  return broadcaster !== null;
}

/**
 * Everything that follows a created ticket, shared by POST /api/tasks, the copilot's MCP
 * create_ticket tool and inbound email: the AI create-time analysis (reply, owning team and
 * status), the realtime broadcast to the creator, and the Teams webhook notifications. None of
 * them may fail the create.
 * `actionBaseUrl` is the site origin used for the Teams link.
 *
 * Returns the ticket as it stands when the hooks finish, which is not always the row that
 * came in: the AI step can route an unmatched ticket onto another team. The broadcast, the
 * webhook and the caller's 201 all use that re-read row, so none of them announce the triage
 * assignment the ticket has already left. A re-read that finds nothing (a delete racing the
 * create) falls back to the row we were given.
 */
export async function runTicketCreatedHooks(
  task: Task,
  creatorId: string,
  actionBaseUrl: string | null
): Promise<Task> {
  // Log the error type only: error objects can carry request or model text.
  const errorType = (e: unknown) => (e instanceof Error ? e.name : "error");

  // Duplicate detection FIRST: a ticket that repeats a live issue of the same customer is linked
  // to that tracker before any reply is drafted, so the customer gets one answer, not two. It never
  // throws, and a ticket that is not a duplicate is untouched.
  try {
    await runDuplicateDetection(task, actionBaseUrl);
  } catch (e) {
    console.error(`duplicate detection failed: ${errorType(e)}`);
  }

  try {
    await runCreateTimeAutoResponse(task, actionBaseUrl);
  } catch (e) {
    console.error(`create-time auto-response failed: ${errorType(e)}`);
  }

  // SLA: a ticket that matches an active policy gets its clocks the moment it exists. Best effort:
  // an SLA failure must never fail the create. Runs before the re-read, so `current` carries them.
  try {
    await applySlaToNewTicket(task);
  } catch (e) {
    console.error(`SLA apply failed: ${errorType(e)}`);
  }

  // The AI step may have reassigned the ticket: everything below announces the row as it is
  // now, not the snapshot from before routing.
  let current = task;
  try {
    current = (await storage.getTask(task.id)) ?? task;
  } catch (e) {
    console.error(`re-read after create-time hooks failed: ${errorType(e)}`);
  }

  try {
    broadcaster?.(current, creatorId);
  } catch (e) {
    console.error(`WS notify ticket:created failed: ${errorType(e)}`);
  }

  // Continuity Ledger: a new ticket may already carry create-time comments (the auto-response / a
  // duplicate tracker comment); one debounced (2s) update covers the whole create burst. Never throws.
  scheduleLedgerUpdate(current.id);

  try {
    // Only webhooks whose owner can access this ticket receive it (notifyTicketWebhooks);
    // access is worked out from the routed row, so the team the ticket landed on is included.
    const user = await storage.getUser(creatorId);
    await notifyTicketWebhooks({
      task: current,
      kind: "created",
      actorEmail: user?.email,
      actionUrl: actionBaseUrl === null ? null : `${actionBaseUrl}/my-tasks`,
    });
  } catch (e) {
    console.error(`Teams notifications failed: ${errorType(e)}`);
  }

  return current;
}
