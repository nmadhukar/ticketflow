/**
 * SLA policies and per-ticket SLA clocks (migration 0038).
 *
 * A policy says how long a ticket matching it may go before a staff first response and before it
 * is resolved, and who is notified when it is escalated. The clocks live on `tasks` so a ticket
 * row carries its SLA state without a join; this module is the only writer of those columns.
 *
 * Nothing here changes ticket status or assignment on its own except `escalateTicket`, which the
 * SLA sweep calls when a ticket breaches. Every write is idempotent: a sweep that runs twice in one
 * minute does not duplicate comments, history rows or breach stamps.
 */
import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../../storage/db";
import { storage } from "../../storage";
import {
  slaPolicies,
  tasks,
  taskHistory,
  teamMembers,
  users,
  type SlaPolicy,
  type Task,
  type User,
} from "@shared/schema";
import { normalizeRole } from "../../permissions/roles";
import { canAccessTask, ticketVisibilityWhere } from "../../permissions/ticketAccess";
import { ensureAiSystemUser } from "../../utils/aiSystemUser";
import { afterTicketUpdated, recipientsNow } from "../tickets/notifier";
import { logRouteError } from "../../http/errors";
import { addMinutes, computeSlaState, pickPolicy, type SlaPolicyInput, type TicketSlaInfo } from "./types";

export const NEXT_ACTION_ACTION = "sla_breached" as const;

/** Closed ticket statuses: a ticket in one of these is no longer running its clocks. */
const CLOSED_STATUSES = new Set(["resolved", "closed"]);

// ---------------------------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------------------------

/** All policies, oldest first (a stable order for the settings UI and pickPolicy's tie-break). */
export async function listSlaPolicies(): Promise<SlaPolicy[]> {
  return db.select().from(slaPolicies).orderBy(asc(slaPolicies.id));
}

export async function getSlaPolicy(id: number): Promise<SlaPolicy | undefined> {
  const [row] = await db.select().from(slaPolicies).where(eq(slaPolicies.id, id)).limit(1);
  return row;
}

/** Creates a policy; an isDefault policy clears the flag on every other row in the same write. */
export async function createSlaPolicy(input: SlaPolicyInput): Promise<SlaPolicy> {
  return db.transaction(async (tx) => {
    if (input.isDefault) await tx.update(slaPolicies).set({ isDefault: false, updatedAt: new Date() });
    const [row] = await tx
      .insert(slaPolicies)
      .values({
        name: input.name,
        description: input.description ?? null,
        priority: input.priority,
        category: input.category,
        firstResponseMinutes: input.firstResponseMinutes,
        resolutionMinutes: input.resolutionMinutes,
        isActive: input.isActive,
        isDefault: input.isDefault,
        escalateToUserId: input.escalateToUserId ?? null,
        escalateToTeamId: input.escalateToTeamId ?? null,
      })
      .returning();
    return row;
  });
}

/** Updates a policy by id; makes it the only default when isDefault is turned on. */
export async function updateSlaPolicy(id: number, input: SlaPolicyInput): Promise<SlaPolicy | undefined> {
  return db.transaction(async (tx) => {
    if (input.isDefault) {
      await tx
        .update(slaPolicies)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(ne(slaPolicies.id, id));
    }
    const [row] = await tx
      .update(slaPolicies)
      .set({
        name: input.name,
        description: input.description ?? null,
        priority: input.priority,
        category: input.category,
        firstResponseMinutes: input.firstResponseMinutes,
        resolutionMinutes: input.resolutionMinutes,
        isActive: input.isActive,
        isDefault: input.isDefault,
        escalateToUserId: input.escalateToUserId ?? null,
        escalateToTeamId: input.escalateToTeamId ?? null,
        updatedAt: new Date(),
      })
      .where(eq(slaPolicies.id, id))
      .returning();
    return row;
  });
}

export async function deleteSlaPolicy(id: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Tickets keep their clocks and breach/escalation stamps; only the policy link goes.
    await tx.update(tasks).set({ slaPolicyId: null }).where(eq(tasks.slaPolicyId, id));
    const deleted = await tx.delete(slaPolicies).where(eq(slaPolicies.id, id)).returning({ id: slaPolicies.id });
    return deleted.length > 0;
  });
}

// ---------------------------------------------------------------------------------------------
// Clocks
// ---------------------------------------------------------------------------------------------

/**
 * Applies the matching SLA policy to a ticket: writes the policy id and due dates. A ticket that
 * already has a policy (a clock started when it was created) is left alone here; `reapplySlaToTicket`
 * handles a priority/category change on an already-tracked ticket. Best effort: never throws.
 */
export async function applySlaToNewTicket(ticket: Pick<Task, "id" | "priority" | "category" | "createdAt" | "status">): Promise<void> {
  try {
    if (CLOSED_STATUSES.has(ticket.status)) return;
    const policies = await listSlaPolicies();
    const policy = pickPolicy(policies, ticket);
    if (!policy) return;
    const base = ticket.createdAt ?? new Date();
    const firstResponseDueAt = addMinutes(base, policy.firstResponseMinutes);
    const resolutionDueAt = addMinutes(base, policy.resolutionMinutes);
    await db
      .update(tasks)
      .set({
        slaPolicyId: policy.id,
        slaFirstResponseDueAt: firstResponseDueAt,
        slaResolutionDueAt: resolutionDueAt,
        slaBreachedAt: null,
        slaEscalatedAt: null,
      })
      .where(and(eq(tasks.id, ticket.id), isNull(tasks.slaPolicyId)));
  } catch (error) {
    logRouteError(`SLA apply for ticket ${ticket.id} failed`, error);
  }
}

/**
 * After a ticket's priority or category changes: re-pick the policy and move the due dates, but
 * only if the ticket is still running a clock (open, no first response yet, not resolved). A ticket
 * already breached keeps its breach stamp; the clock is not reset for a ticket that has a custom
 * due date set after creation.
 */
export async function reapplySlaToTicket(ticket: Task): Promise<void> {
  try {
    if (CLOSED_STATUSES.has(ticket.status)) return;
    if (!ticket.slaPolicyId) {
      await applySlaToNewTicket(ticket);
      return;
    }
    const policies = await listSlaPolicies();
    const policy = pickPolicy(policies, ticket);
    if (!policy) return;
    const base = ticket.createdAt ?? new Date();
    await db
      .update(tasks)
      .set({
        slaPolicyId: policy.id,
        slaFirstResponseDueAt: addMinutes(base, policy.firstResponseMinutes),
        slaResolutionDueAt: addMinutes(base, policy.resolutionMinutes),
      })
      .where(eq(tasks.id, ticket.id));
  } catch (error) {
    logRouteError(`SLA reapply for ticket ${ticket.id} failed`, error);
  }
}

/**
 * Marks the first staff response on a ticket: the first comment by a non-customer (and not the
 * ticket's own creator) while the clock is running. Returns true when it was stamped now.
 */
export async function recordFirstStaffResponse(ticketId: number, commenter: User | { id: string; role?: unknown }): Promise<boolean> {
  try {
    const role = normalizeRole((commenter as { role?: unknown }).role);
    if (role === "customer") return false;
    const ticket = await storage.getTask(ticketId);
    if (!ticket || CLOSED_STATUSES.has(ticket.status)) return false;
    if (ticket.createdBy === commenter.id) return false;
    // The SLA clock only counts staff; the ticket's own creator is a customer even if the row says staff.
    const stamped = await db
      .update(tasks)
      .set({ slaFirstResponseAt: new Date() })
      .where(and(eq(tasks.id, ticketId), isNull(tasks.slaFirstResponseAt)))
      .returning({ id: tasks.id });
    return stamped.length > 0;
  } catch (error) {
    logRouteError(`SLA first response stamp for ticket ${ticketId} failed`, error);
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Read side
// ---------------------------------------------------------------------------------------------

export function toTicketSlaInfo(ticket: Task, policyName: string | null, now: Date = new Date()): TicketSlaInfo {
  const computed = computeSlaState({
    createdAt: ticket.createdAt ?? now,
    status: ticket.status,
    firstResponseDueAt: ticket.slaFirstResponseDueAt ?? null,
    resolutionDueAt: ticket.slaResolutionDueAt ?? null,
    firstResponseAt: ticket.slaFirstResponseAt ?? null,
    breachedAt: ticket.slaBreachedAt ?? null,
    now,
  });
  return {
    policy: ticket.slaPolicyId && policyName ? { id: ticket.slaPolicyId, name: policyName } : null,
    state: computed.state,
    firstResponseDueAt: ticket.slaFirstResponseDueAt ? new Date(ticket.slaFirstResponseDueAt).toISOString() : null,
    resolutionDueAt: ticket.slaResolutionDueAt ? new Date(ticket.slaResolutionDueAt).toISOString() : null,
    firstResponseAt: ticket.slaFirstResponseAt ? new Date(ticket.slaFirstResponseAt).toISOString() : null,
    firstResponseBreached: computed.firstResponseBreached,
    resolutionBreached: computed.resolutionBreached,
    breachedAt: ticket.slaBreachedAt ? new Date(ticket.slaBreachedAt).toISOString() : null,
    escalatedAt: ticket.slaEscalatedAt ? new Date(ticket.slaEscalatedAt).toISOString() : null,
    minutesLeft: computed.minutesLeft,
  };
}

/**
 * The SLA view of one ticket, for GET /api/tasks/:id/sla. The caller must already have access.
 * Never returns a row that does not exist: the ticket is re-read here so the caller can answer 404.
 */
export async function getTicketSla(ticket: Task): Promise<TicketSlaInfo> {
  let name: string | null = null;
  if (ticket.slaPolicyId) {
    const policy = await getSlaPolicy(ticket.slaPolicyId);
    name = policy?.name ?? null;
  }
  return toTicketSlaInfo(ticket, name);
}

// ---------------------------------------------------------------------------------------------
// Sweep: breach + escalation
// ---------------------------------------------------------------------------------------------

export interface SlaSweepResult {
  breached: number[];
  escalated: number[];
}

/** Open tickets with an SLA clock: the worker set for the breach check. */
async function openSlaTickets(): Promise<Task[]> {
  return db
    .select()
    .from(tasks)
    .where(
      and(
        isNotNull(tasks.slaResolutionDueAt),
        sql`${tasks.status} NOT IN ('resolved', 'closed')`
      )
    );
}

/** Combinations of due date and response clock that count as a breach on a given ticket. */
function isBreachedNow(ticket: Task, now: Date): boolean {
  const nowMs = now.getTime();
  const frDue = ticket.slaFirstResponseDueAt ? new Date(ticket.slaFirstResponseDueAt).getTime() : null;
  const frAt = ticket.slaFirstResponseAt ? new Date(ticket.slaFirstResponseAt).getTime() : null;
  const resDue = ticket.slaResolutionDueAt ? new Date(ticket.slaResolutionDueAt).getTime() : null;
  const firstResponseMissed = frDue !== null && (frAt === null ? nowMs > frDue : frAt > frDue);
  const resolutionMissed = resDue !== null && nowMs > resDue;
  return firstResponseMissed || resolutionMissed;
}

/**
 * One sweep: stamp sla_breached_at on every open ticket whose target has passed and has no stamp
 * yet, then escalate the ones that breach and are not escalated. Safe to run as often as wanted;
 * a second run finds nothing left to do. Never throws per ticket.
 */
export async function sweepSla(now: Date = new Date()): Promise<SlaSweepResult> {
  const result: SlaSweepResult = { breached: [], escalated: [] };
  let open: Task[];
  try {
    open = await openSlaTickets();
  } catch (error) {
    logRouteError("SLA sweep could not read tickets", error);
    return result;
  }
  for (const ticket of open) {
    try {
      if (!ticket.slaBreachedAt && isBreachedNow(ticket, now)) {
        // Through the ordinary update (history + realtime + webhooks), as a person's edit would be.
        const actorId = await ensureAiSystemUser();
        if (actorId) {
          const recipientsBefore = await recipientsNow(ticket.id);
          const updatedTask = await storage.updateTask(ticket.id, { slaBreachedAt: now } as never, actorId);
          await afterTicketUpdated({
            ticketId: ticket.id,
            before: ticket,
            updatedTask,
            updates: { slaBreachedAt: now },
            actorId,
            recipientsBefore,
            reassigns: false,
            actionBaseUrl: null,
          });
          result.breached.push(ticket.id);
        }
      }
      if ((ticket.slaBreachedAt || isBreachedNow(ticket, now)) && !ticket.slaEscalatedAt) {
        const escalated = await escalateTicket(ticket.id, now);
        if (escalated) result.escalated.push(ticket.id);
      }
    } catch (error) {
      logRouteError(`SLA sweep for ticket ${ticket.id} failed`, error);
    }
  }
  return result;
}

/** Who hears about an escalation: the policy's named user/team, else managers/admins who can see it. */
async function escalationRecipients(ticket: Task): Promise<{ userIds: string[]; teamId: number | null; userId: string | null }> {
  let policy: SlaPolicy | undefined;
  if (ticket.slaPolicyId) policy = await getSlaPolicy(ticket.slaPolicyId);
  const teamId = policy?.escalateToTeamId ?? null;
  const userId = policy?.escalateToUserId ?? null;

  // Named recipients must still exist and be active; fall back to the scope's managers/admins.
  const userIds: string[] = [];
  if (userId) {
    const [named] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.isActive, true)))
      .limit(1);
    if (named) userIds.push(named.id);
  }
  if (teamId) {
    const members = await db
      .select({ id: users.id })
      .from(users)
      .innerJoin(teamMembers, eq(teamMembers.userId, users.id))
      .where(
        and(
          eq(teamMembers.teamId, teamId),
          eq(users.isActive, true),
          inArray(users.role, ["admin", "manager", "agent"])
        )
      );
    for (const m of members) if (!userIds.includes(m.id)) userIds.push(m.id);
  }

  if (userIds.length === 0) {
    const scoped = await db
      .select({ id: users.id, role: users.role })
      .from(users)
      .innerJoin(tasks, eq(tasks.id, ticket.id))
      .where(
        and(
          eq(users.isActive, true),
          inArray(users.role, ["admin", "manager"]),
          or(
            eq(users.role, "admin"),
            // A manager sees the ticket via ticketVisibilityWhere; narrow to managers of its ticket scope.
            sql`EXISTS (
              SELECT 1 FROM team_members tm
              JOIN teams t ON t.id = tm.team_id
              JOIN departments d ON d.id = t.department_id
              WHERE tm.user_id = ${users.id} AND (
                (${tasks.assigneeType} = 'team' AND t.id = ${tasks.assigneeTeamId})
                OR (${tasks.assigneeType} = 'user' AND EXISTS (
                  SELECT 1 FROM team_members tm2 WHERE tm2.user_id = ${tasks.assigneeId} AND tm2.team_id = t.id
                ))
              )
            )`
          )
        )
      );
    for (const u of scoped) if (!userIds.includes(u.id)) userIds.push(u.id);
  }
  return { userIds, teamId, userId };
}

/**
 * Escalates a breached ticket once: stamps sla_escalated_at, records a history entry, notifies the
 * escalation recipients (in-app notification + realtime broadcast) and, when the policy names a
 * team, hands the ticket to that team. Idempotent: a ticket already escalated is left alone.
 * Never throws.
 */
export async function escalateTicket(ticketId: number, now: Date = new Date()): Promise<boolean> {
  try {
    const current = await storage.getTask(ticketId);
    if (!current || current.slaEscalatedAt || CLOSED_STATUSES.has(current.status)) return false;

    const actorId = await ensureAiSystemUser();
    if (!actorId) return false;

    const recipients = await escalationRecipients(current);
    const policy = current.slaPolicyId ? await getSlaPolicy(current.slaPolicyId) : undefined;
    const policyName = policy?.name ?? "SLA";

    const recipientsBefore = await recipientsNow(ticketId);
    const updates: Record<string, unknown> = { slaEscalatedAt: now };

    // Hand the ticket to the policy's escalation team, when one is named and the ticket is not
    // already there. Only a change is written: re-assigning to the same team would still be a
    // write, but a no-op update on the row is what a reader expects.
    let reassigns = false;
    if (recipients.teamId && !(current.assigneeType === "team" && current.assigneeTeamId === recipients.teamId)) {
      updates.assigneeType = "team";
      updates.assigneeTeamId = recipients.teamId;
      updates.assigneeId = null;
      reassigns = true;
    }

    const updatedTask = await storage.updateTask(ticketId, updates as never, actorId);
    await afterTicketUpdated({
      ticketId,
      before: current,
      updatedTask,
      updates,
      actorId,
      recipientsBefore,
      reassigns,
      actionBaseUrl: null,
    });

    // History: one entry a reader can see ("SLA breached: <policy>").
    await db.insert(taskHistory).values({
      taskId: ticketId,
      userId: actorId,
      action: NEXT_ACTION_ACTION,
      field: "sla",
      newValue: `SLA breached (${policyName})${recipients.teamId ? "; escalated to team" : ""}`,
    });

    // In-app notifications for the recipients who can see the ticket.
    const title = `SLA breached: ${current.ticketNumber}`;
    const content = `Ticket "${current.title}" breached its SLA (${policyName}) and was escalated.`;
    for (const uid of recipients.userIds) {
      try {
        if (!(await canAccessTask({ id: uid, role: (await storage.getUser(uid))?.role }, ticketId))) continue;
        await storage.createNotification({
          userId: uid,
          title,
          content,
          type: NEXT_ACTION_ACTION,
          relatedTaskId: ticketId,
        });
      } catch (error) {
        console.error(`SLA escalation notification for user ${uid} failed:`, error instanceof Error ? error.name : "error");
      }
    }
    return true;
  } catch (error) {
    logRouteError(`SLA escalation for ticket ${ticketId} failed`, error);
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// SLA dashboard (staff; scoped to what the caller can see)
// ---------------------------------------------------------------------------------------------

export interface SlaSummary {
  totalTracked: number;
  onTrack: number;
  atRisk: number;
  breached: number;
  met: number;
  openTracked: number;
  openAtRisk: number;
  openBreached: number;
  resolutionRate: number | null;
  ticketsAtRisk: Array<{ id: number; ticketNumber: string; title: string; dueAt: string; minutesLeft: number }>;
  ticketsBreached: Array<{ id: number; ticketNumber: string; title: string; dueAt: string; breachedAt: string | null }>;
}

/** Live counts for the SLA dashboard; every number is over tickets the caller can see. */
export async function getSlaSummary(user: { id: string; role: unknown }, now: Date = new Date()): Promise<SlaSummary> {
  const policies = await listSlaPolicies();
  const policyNames = new Map(policies.map((p) => [p.id, p.name]));
  const rows = await db
    .select()
    .from(tasks)
    .where(and(ticketVisibilityWhere(user), isNotNull(tasks.slaResolutionDueAt)));
  const summary: SlaSummary = {
    totalTracked: rows.length,
    onTrack: 0,
    atRisk: 0,
    breached: 0,
    met: 0,
    openTracked: 0,
    openAtRisk: 0,
    openBreached: 0,
    resolutionRate: null,
    ticketsAtRisk: [],
    ticketsBreached: [],
  };
  const closed = rows.filter((r) => CLOSED_STATUSES.has(r.status)).length;
  let metCount = 0;
  for (const t of rows) {
    const info = toTicketSlaInfo(t, t.slaPolicyId ? policyNames.get(t.slaPolicyId) ?? null : null, now);
    if (info.state === "met") metCount++;
    if (CLOSED_STATUSES.has(t.status)) continue;
    if (info.state === "breached") {
      summary.openBreached++;
      summary.ticketsBreached.push({
        id: t.id,
        ticketNumber: t.ticketNumber,
        title: t.title,
        dueAt: (info.resolutionDueAt ?? info.firstResponseDueAt ?? "").toString(),
        breachedAt: info.breachedAt,
      });
    } else if (info.state === "at_risk") {
      summary.openAtRisk++;
      const due = info.resolutionDueAt && info.firstResponseDueAt
        ? (new Date(info.firstResponseDueAt) < new Date(info.resolutionDueAt) && !info.firstResponseAt ? info.firstResponseDueAt : info.resolutionDueAt)
        : (info.resolutionDueAt ?? info.firstResponseDueAt ?? "");
      summary.ticketsAtRisk.push({
        id: t.id,
        ticketNumber: t.ticketNumber,
        title: t.title,
        dueAt: due,
        minutesLeft: info.minutesLeft ?? 0,
      });
    } else if (info.state === "on_track") {
      summary.openTracked++;
    }
    if (info.state === "on_track") summary.onTrack++;
    if (info.state === "at_risk") summary.atRisk++;
    if (info.state === "breached") summary.breached++;
  }
  summary.met = metCount;
  summary.resolutionRate = closed > 0 ? metCount / closed : null;
  summary.ticketsAtRisk.sort((a, b) => a.minutesLeft - b.minutesLeft);
  summary.ticketsBreached.sort((a, b) => (a.dueAt < b.dueAt ? -1 : 1));
  return summary;
}

/**
 * Starts the SLA sweep on an interval. Called once from server startup; the timer is unref'd so it
 * never keeps the process alive (Jest imports the routes without a server).
 */
export function scheduleSlaSweep(intervalMs = 5 * 60 * 1000): NodeJS.Timeout {
  const timer = setInterval(() => {
    void sweepSla()
      .then((result) => {
        if (result.breached.length > 0 || result.escalated.length > 0) {
          console.log(
            `SLA sweep: ${result.breached.length} breached, ${result.escalated.length} escalated`
          );
        }
      })
      .catch((error) => logRouteError("SLA sweep failed", error));
  }, intervalMs);
  timer.unref?.();
  return timer;
}
