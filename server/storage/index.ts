import { randomBytes } from "crypto";
import { HttpError, describeError } from "../http/errors";
import { disconnectUser } from "../realtime/connections";
import {
  users,
  tasks,
  teams,
  teamMembers,
  teamAdmins,
  teamTaskAssignments,
  taskComments,
  taskHistory,
  taskAttachments,
  companySettings,
  apiKeys,
  emailProviders,
  emailTemplates,
  helpDocuments,
  aiChatMessages,
  userGuides,
  userGuideCategories,
  departments,
  userInvitations,
  userPreferences,
  teamsIntegrationSettings,
  sessions,
  type User,
  type UpsertUser,
  type InsertUser,
  type Task,
  type InsertTask,
  type Team,
  type InsertTeam,
  type TaskComment,
  type InsertTaskComment,
  type TeamMember,
  type InsertTeamMember,
  type TeamAdmin,
  type TaskAttachment,
  type InsertTaskAttachment,
  type CompanySettings,
  type InsertCompanySettings,
  type ApiKey,
  type InsertApiKey,
  type EmailProvider,
  type InsertEmailProvider,
  type EmailTemplate,
  type InsertEmailTemplate,
  type HelpDocument,
  type InsertHelpDocument,
  type AiChatMessage,
  type InsertAiChatMessage,
  type UserGuide,
  type InsertUserGuide,
  type UserGuideCategory,
  type InsertUserGuideCategory,
  type Department,
  type InsertDepartment,
  type UserInvitation,
  type InsertUserInvitation,
  type UserPreferences,
  type TeamsIntegrationSettings,
  type InsertTeamsIntegrationSettings,
  ssoConfiguration,
  type SsoConfiguration,
  type InsertSsoConfiguration,
  faqCache,
  type FaqCache,
  type InsertFaqCache,
  companyPolicies,
  type CompanyPolicy,
  type InsertCompanyPolicy,
  knowledgeArticles,
  type KnowledgeArticle,
  type InsertKnowledgeArticle,
  learningQueue,
  type LearningQueue,
  type InsertLearningQueue,
  notifications,
  type Notification,
  type InsertNotification,
  bedrockSettings,
  aiSettings,
  type AISettings,
  type BedrockSettings,
  type InsertBedrockSettings,
  aiUsage,
  aiFeedback,
  ticketAutoResponses,
  ticketComplexityScores,
  type AIUsage,
  type InsertAIUsage,
  TeamTaskAssignment,
  InsertTeamTaskAssignment,
} from "@shared/schema";
import { db, type DbTx } from "./db";
import {
  eq,
  desc,
  asc,
  and,
  or,
  like,
  count,
  sql,
  isNotNull,
  inArray,
  ne,
  ilike,
  gt,
  gte,
  lte,
  getTableColumns,
  type SQL,
} from "drizzle-orm";
import { IStorage, type TaskAssignmentBinding, type TaskHistoryEntry } from "./storage.inteface";
import {
  assignedToUserSql,
  queuedToTeamSql,
  ticketVisibilityWhere,
  type AccessUser,
} from "../permissions/ticketAccess";
import { LOCKOUT_MINUTES, MAX_FAILED_LOGINS } from "../services/auth/lockout";
import { hashResetToken } from "../utils/resetToken";
import { displayNameOf, displayNameSql } from "../utils/displayName";
import { excludeSystemAccounts, isSystemAccountId } from "../utils/aiSystemUser";
import { s3Service } from "../services/s3Service";
import { PUBLIC_USER_FIELDS, type PublicUser } from "../utils/publicUser";
import { containsPattern } from "../utils/like";

/**
 * Explicit column projection for every query that returns users to a caller
 * that may serialise them. Built from the PUBLIC_USER_FIELDS allow-list so a
 * new secret column is excluded by default.
 */
export const publicUserColumns = Object.fromEntries(
  PUBLIC_USER_FIELDS.map((k) => [k, users[k]])
) as { [K in (typeof PUBLIC_USER_FIELDS)[number]]: (typeof users)[K] };

/** id AND task_id AND team_id: an assignment is only ever written through its own ticket and team. */
function assignmentBindingWhere(binding: TaskAssignmentBinding): SQL {
  return and(
    eq(teamTaskAssignments.id, binding.assignmentId),
    eq(teamTaskAssignments.taskId, binding.taskId),
    eq(teamTaskAssignments.teamId, binding.teamId)
  )!;
}

/**
 * Database Storage Layer for TicketFlow
 *
 * This module provides a comprehensive data access layer using Drizzle ORM.
 * Key features:
 * - Type-safe database operations with TypeScript
 * - Transactional support for complex operations
 * - Comprehensive error handling and logging
 * - Support for all major entities: users, tasks, teams, comments, attachments
 * - AI integration data management (auto-responses, knowledge articles)
 * - Admin features (company settings, API keys, email templates)
 * - Security features (audit trails, access control)
 *
 */

export class DatabaseStorage implements IStorage {
  // Company settings cache (in-memory with TTL)
  private companySettingsCache: {
    data: CompanySettings | undefined;
    expiresAt: number;
  } | null = null;

  private readonly COMPANY_SETTINGS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes in milliseconds

  // User operations
  async getUser(id: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.id, id));
    return user;
  }

  /**
   * `onInsert` holds values for a NEW row only (an SSO sign-up's role): they
   * are not in the conflict update, so a later call never touches the role or
   * approval of an account that already exists.
   */
  async upsertUser(
    userData: UpsertUser,
    onInsert?: Partial<Pick<UpsertUser, "role" | "isApproved">>
  ): Promise<User> {
    const [user] = await db
      .insert(users)
      .values({ ...userData, ...onInsert })
      .onConflictDoUpdate({
        target: users.id,
        set: {
          ...userData,
          updatedAt: new Date(),
        },
      })
      .returning();
    return user;
  }

  async getAllUsers(): Promise<PublicUser[]> {
    return await db.select(publicUserColumns).from(users).where(excludeSystemAccounts());
  }

  async createUser(user: InsertUser): Promise<User> {
    const [createdUser] = await db.insert(users).values(user).returning();
    return createdUser;
  }

  /**
   * Claims one password attempt BEFORE the password is compared. A single
   * UPDATE counts the attempt, starts the lock on the 5th, and only matches
   * while the account is not locked, so concurrent requests are serialised by
   * the row lock: at most MAX_FAILED_LOGINS comparisons happen per lock window.
   * Returns the attempt number, or null when the account is locked.
   */
  async claimLoginAttempt(userId: string, now: Date = new Date()): Promise<number | null> {
    const nowTs = sql`${now.toISOString()}::timestamp`;
    const lockUntil = new Date(now.getTime() + LOCKOUT_MINUTES * 60 * 1000);
    // R53: the count restarts at 1 after an expired lock, or when the last failure is a
    // whole lockout window old. A NULL stamp (a row from before 0022) counts as before.
    const windowStart = sql`${new Date(now.getTime() - LOCKOUT_MINUTES * 60 * 1000).toISOString()}::timestamp`;
    const next = sql`(CASE WHEN (${users.lockedUntil} IS NOT NULL AND ${users.lockedUntil} <= ${nowTs}) OR (${users.lastFailedLoginAt} IS NOT NULL AND ${users.lastFailedLoginAt} <= ${windowStart}) THEN 1 ELSE ${users.failedLoginAttempts} + 1 END)`;
    const rows = await db
      .update(users)
      .set({
        failedLoginAttempts: next,
        lastFailedLoginAt: nowTs,
        lockedUntil: sql`CASE WHEN ${next} >= ${MAX_FAILED_LOGINS} THEN ${lockUntil.toISOString()}::timestamp ELSE NULL END`,
      })
      .where(
        and(
          eq(users.id, userId),
          sql`(${users.lockedUntil} IS NULL OR ${users.lockedUntil} <= ${nowTs})`
        )
      )
      .returning({ attempts: users.failedLoginAttempts });
    return rows.length ? rows[0].attempts : null;
  }

  /** Forgets earlier failures (successful login, or an expired lock). */
  async resetFailedLogins(userId: string): Promise<void> {
    await db
      .update(users)
      .set({ failedLoginAttempts: 0, lockedUntil: null, lastFailedLoginAt: null })
      .where(eq(users.id, userId));
  }

  async getUserByEmail(email: string): Promise<User | undefined> {
    // Exact, case-insensitive equality. Not ILIKE: `%` and `_` in the input
    // would act as wildcards and match other people's accounts.
    const [user] = await db
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = lower(${email})`);
    return user;
  }

  async setPasswordResetToken(
    userId: string,
    token: string,
    expires: Date
  ): Promise<void> {
    await db
      .update(users)
      .set({
        // Only the sha256 of the token is stored; the plain token lives in the email.
        passwordResetToken: hashResetToken(token),
        passwordResetExpires: expires,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));
  }

  async getUserByResetToken(token: string): Promise<User | undefined> {
    const [user] = await db
      .select()
      .from(users)
      .where(
        and(
          eq(users.passwordResetToken, hashResetToken(token)),
          sql`${users.passwordResetExpires} > NOW()`
        )
      );
    return user;
  }

  async updateUserPassword(
    userId: string,
    hashedPassword: string,
    changedAt: Date = new Date()
  ): Promise<void> {
    await db
      .update(users)
      .set({
        password: hashedPassword,
        // The user chose this password themselves.
        mustChangePassword: false,
        passwordChangedAt: changedAt,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));
  }

  /**
   * Admin reset: stores an already-hashed temporary password, flags the
   * account to change it, and clears any lockout. False when no such user.
   */
  async setTemporaryPassword(
    userId: string,
    hashedPassword: string
  ): Promise<boolean> {
    const rows = await db
      .update(users)
      .set({
        password: hashedPassword,
        mustChangePassword: true,
        passwordChangedAt: new Date(),
        failedLoginAttempts: 0,
        lockedUntil: null,
        lastFailedLoginAt: null,
        passwordResetToken: null,
        passwordResetExpires: null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId))
      .returning({ id: users.id });
    if (rows.length === 0) return false;
    // The old password may be in someone else's hands: end every session.
    await this.revokeUserSessions(userId);
    disconnectUser(userId);
    return true;
  }

  /**
   * Deletes the user's rows from the connect-pg-simple sessions table, all of
   * them or all except `exceptSid` (the session making a self password change).
   */
  async revokeUserSessions(userId: string, exceptSid?: string): Promise<number> {
    const result = await db.execute(
      exceptSid
        ? sql`DELETE FROM sessions WHERE sess->'passport'->>'user' = ${userId} AND sid <> ${exceptSid}`
        : sql`DELETE FROM sessions WHERE sess->'passport'->>'user' = ${userId}`
    );
    return result.rowCount ?? 0;
  }

  /**
   * Creates a user and claims their invitation in ONE transaction. The claim
   * is a single conditional UPDATE, so of two concurrent registrations with
   * one token exactly one gets a row back; the other creates nothing and
   * gets null.
   */
  async createUserClaimingInvitation(
    user: InsertUser,
    invitationId: number
  ): Promise<User | null> {
    return await db.transaction(async (tx) => {
      const claimed = await tx
        .update(userInvitations)
        .set({ status: "accepted", acceptedAt: new Date() })
        .where(
          and(
            eq(userInvitations.id, invitationId),
            eq(userInvitations.status, "pending"),
            sql`${userInvitations.expiresAt} > NOW()`
          )
        )
        .returning({ id: userInvitations.id });
      if (claimed.length === 0) return null;
      const [created] = await tx.insert(users).values(user).returning();
      return created as User;
    });
  }

  /**
   * Accept path: claims the invitation and applies its role to the existing
   * user in one transaction. False when the claim finds nothing pending.
   */
  async acceptInvitationForUser(
    invitationId: number,
    userId: string,
    role: string
  ): Promise<boolean> {
    const accepted: boolean = await db.transaction(async (tx) => {
      const claimed = await tx
        .update(userInvitations)
        .set({ status: "accepted", acceptedAt: new Date() })
        .where(
          and(
            eq(userInvitations.id, invitationId),
            eq(userInvitations.status, "pending"),
            sql`${userInvitations.expiresAt} > NOW()`
          )
        )
        .returning({ id: userInvitations.id });
      if (claimed.length === 0) return false;
      await tx
        .update(users)
        .set({ role, isApproved: true, updatedAt: new Date() })
        .where(eq(users.id, userId));
      return true;
    });
    // The role and approval changed under any open socket: reconnect it with the new ones
    // (after the commit, so a rolled-back claim drops nothing).
    if (accepted) disconnectUser(userId, 1012);
    return accepted;
  }

  async clearPasswordResetToken(userId: string): Promise<void> {
    await db
      .update(users)
      .set({
        passwordResetToken: null,
        passwordResetExpires: null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));
  }

  // User preferences operations
  async getUserPreferences(userId: string): Promise<UserPreferences | null> {
    const preferences = await db
      .select()
      .from(userPreferences)
      .where(eq(userPreferences.userId, userId))
      .limit(1);

    return preferences[0] || null;
  }

  async upsertUserPreferences(
    userId: string,
    preferences: Partial<UserPreferences>
  ): Promise<UserPreferences> {
    // Get current preferences or defaults
    const existing = await this.getUserPreferences(userId);

    // Default values
    const defaults: UserPreferences = {
      userId,
      theme: "light",
      language: "en",
      timezone: "UTC",
      dateFormat: "MM/DD/YYYY",
      emailNotifications: true,
      pushNotifications: false,
      taskUpdates: true,
      teamUpdates: true,
      mentions: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const updatedPreferences = {
      ...defaults,
      ...(existing || {}),
      ...preferences,
      userId,
      updatedAt: new Date(),
    };

    const result = await db
      .insert(userPreferences)
      .values(updatedPreferences)
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: {
          theme: updatedPreferences.theme,
          language: updatedPreferences.language,
          timezone: updatedPreferences.timezone,
          dateFormat: updatedPreferences.dateFormat,
          emailNotifications: updatedPreferences.emailNotifications,
          pushNotifications: updatedPreferences.pushNotifications,
          taskUpdates: updatedPreferences.taskUpdates,
          teamUpdates: updatedPreferences.teamUpdates,
          mentions: updatedPreferences.mentions,
          updatedAt: updatedPreferences.updatedAt,
        },
      })
      .returning();

    return result[0];
  }

  // Next ticket number, TKT-YYYY-NNNN (at least 4 digits, grows past 9999).
  // Hot path: one UPDATE ... RETURNING on the (prefix, year) counter row, whose row
  // lock serialises concurrent creates. Only when no row exists is it seeded from
  // the NUMERIC max of existing tickets (so it is right even where migration 0012
  // never ran), then the UPDATE is repeated. All inside one transaction.
  //
  // R46: with a `tx` the bump (and the seed) run on the caller's transaction, so the counter row
  // lock is held until that transaction ends and a rollback gives the number back. Without one it
  // opens its own transaction exactly as before.
  async getNextTicketNumber(tx?: DbTx): Promise<string> {
    const settings = await this.getCompanySettings(tx);
    const prefix = settings?.ticketPrefix || "TKT";
    const year = new Date().getFullYear();
    const head = `${prefix}-${year}-`;

    const bump = async (tx: any): Promise<number | null> => {
      const res: any = await tx.execute(sql`
        UPDATE ticket_number_counters
        SET last_number = last_number + 1
        WHERE prefix = ${prefix} AND year = ${year}
        RETURNING last_number`);
      const rows = res.rows ?? res;
      return rows.length ? Number(rows[0].last_number) : null;
    };

    const run = async (tx: any): Promise<number> => {
      const first = await bump(tx);
      if (first !== null) return first;
      await tx.execute(sql`
        INSERT INTO ticket_number_counters (prefix, year, last_number)
        SELECT ${prefix}, ${year}, COALESCE(MAX(CAST(substr(ticket_number, ${head.length + 1}) AS integer)), 0)
        FROM tasks
        WHERE left(ticket_number, ${head.length}) = ${head}
          AND substr(ticket_number, ${head.length + 1}) ~ '^[0-9]{1,9}$'
        ON CONFLICT (prefix, year) DO NOTHING`);
      const second = await bump(tx);
      if (second === null) throw new Error("ticket number counter could not be seeded");
      return second;
    };
    const next = tx ? await run(tx) : await db.transaction((own) => run(own));

    return `${head}${next.toString().padStart(4, "0")}`;
  }

  // Raise the counter to at least the numeric max of existing tickets for this
  // prefix and year (recovery after a ticket was written outside the counter).
  private async resyncTicketCounter(tx?: DbTx): Promise<void> {
    const settings = await this.getCompanySettings(tx);
    const prefix = settings?.ticketPrefix || "TKT";
    const year = new Date().getFullYear();
    const head = `${prefix}-${year}-`;
    await (tx ?? db).execute(sql`
      INSERT INTO ticket_number_counters (prefix, year, last_number)
      SELECT ${prefix}, ${year}, COALESCE(MAX(CAST(substr(ticket_number, ${head.length + 1}) AS integer)), 0)
      FROM tasks
      WHERE left(ticket_number, ${head.length}) = ${head}
        AND substr(ticket_number, ${head.length + 1}) ~ '^[0-9]{1,9}$'
      ON CONFLICT (prefix, year) DO UPDATE
      SET last_number = GREATEST(ticket_number_counters.last_number, EXCLUDED.last_number)`);
  }

  // Task operations
  //
  // R46: with a `tx` the counter bump, the insert and the history row all run on the caller's
  // transaction. A unique violation aborts a Postgres transaction, so each attempt then runs
  // inside tx.transaction(...), which is a SAVEPOINT: a clash rolls back to it (the bump with
  // it), the counter is re-synced on the same tx, and the one retry runs in a second savepoint.
  // Without a `tx` (REST, MCP) nothing changes: each statement is its own, as before.
  async createTask(task: InsertTask, tx?: DbTx): Promise<Task> {
    const attempt = async (conn: DbTx) => {
      const ticketNumber = await this.getNextTicketNumber(tx ? conn : undefined);
      // Convert string date to Date object if needed
      const taskData = {
        ...task,
        ticketNumber,
        dueDate: task.dueDate ? new Date(task.dueDate) : null,
      };
      const [row] = await conn.insert(tasks).values(taskData).returning();
      return row as Task;
    };
    const insertOnce = async () => (tx ? tx.transaction((sp: DbTx) => attempt(sp)) : attempt(db));
    let createdTask: Task;
    const isNumberClash = (e: any) => {
      const cause = e?.cause ?? e;
      return cause?.code === "23505" && /ticket_number/.test(String(cause?.constraint ?? cause?.detail ?? ""));
    };
    try {
      createdTask = await insertOnce();
    } catch (e: any) {
      // A ticket number taken outside the counter (unique violation on ticket_number
      // only): re-sync the counter once and retry once.
      if (!isNumberClash(e)) throw e;
      await this.resyncTicketCounter(tx);
      try {
        createdTask = await insertOnce();
      } catch (second: any) {
        // Still clashing (a concurrent writer): a retryable 409 `conflict` with a fixed
        // message, never the raw pg error (constraint and key text) in a 500.
        if (isNumberClash(second)) {
          throw new HttpError(409, "conflict", "Could not assign a ticket number; please try again");
        }
        throw second;
      }
    }

    // Add history entry
    await (tx ?? db).insert(taskHistory).values({
      taskId: createdTask.id,
      userId: task.createdBy,
      action: "created",
      newValue: createdTask.title,
    });

    return createdTask;
  }

  /**
   * The ticket row with its joined names (creator, assignee or team, last updater), ready for
   * .where(). getTask and the list pages both read through it, so a page is ONE query and
   * every row has the same shape and name rules as getTask.
   */
  private taskDetailQuery() {
    return db
      .select({
        id: tasks.id,
        ticketNumber: tasks.ticketNumber,
        title: tasks.title,
        description: tasks.description,
        category: tasks.category,
        status: tasks.status,
        priority: tasks.priority,
        severity: tasks.severity,
        assigneeId: tasks.assigneeId,
        assigneeType: tasks.assigneeType,
        assigneeTeamId: tasks.assigneeTeamId,
        createdBy: tasks.createdBy,
        notes: tasks.notes,
        dueDate: tasks.dueDate,
        resolvedAt: tasks.resolvedAt,
        closedAt: tasks.closedAt,
        estimatedHours: tasks.estimatedHours,
        actualHours: tasks.actualHours,
        tags: tasks.tags,
        // SLA clocks (0038): the ticket row carries its SLA state (server/services/sla).
        slaPolicyId: tasks.slaPolicyId,
        slaFirstResponseDueAt: tasks.slaFirstResponseDueAt,
        slaResolutionDueAt: tasks.slaResolutionDueAt,
        slaFirstResponseAt: tasks.slaFirstResponseAt,
        slaBreachedAt: tasks.slaBreachedAt,
        slaEscalatedAt: tasks.slaEscalatedAt,
        createdAt: tasks.createdAt,
        updatedAt: tasks.updatedAt,
        creatorName: sql<string>`CASE WHEN creator.id IS NULL THEN 'Unknown' ELSE ${displayNameSql("creator.first_name", "creator.last_name", "creator.role")} END`,
        assigneeName: sql<string>`CASE
          WHEN ${tasks.assigneeType} = 'team' THEN ${teams.name}
          WHEN assignee.id IS NULL THEN NULL
          ELSE ${displayNameSql("assignee.first_name", "assignee.last_name", "assignee.role")}
        END`,
        // Fields used by frontend detail/list components
        createdByName: sql<string>`CASE WHEN creator.id IS NULL THEN 'Unknown' ELSE ${displayNameSql("creator.first_name", "creator.last_name", "creator.role")} END`,
        assignedToName: sql<string>`CASE
          WHEN ${tasks.assigneeType} = 'team' THEN NULL
          WHEN assignee.id IS NULL THEN NULL
          ELSE ${displayNameSql("assignee.first_name", "assignee.last_name", "assignee.role")}
        END`,
        teamName: sql<
          string | null
        >`CASE WHEN ${tasks.assigneeType} = 'team' THEN ${teams.name} ELSE NULL END`,
        // The list's rule (R59): no name for a missing user, '' when there is no history, ties by id.
        lastUpdatedBy: sql<string>`COALESCE((
          SELECT CASE WHEN u.id IS NULL THEN NULL
            ELSE ${displayNameSql("u.first_name", "u.last_name", "u.role")} END
          FROM ${taskHistory} th
          LEFT JOIN ${users} u ON u.id = th.user_id
          WHERE th.task_id = ${tasks.id}
          ORDER BY th.created_at DESC, th.id DESC
          LIMIT 1
        ), '')`,
      })
      .from(tasks)
      .leftJoin(sql`${users} as creator`, sql`creator.id = ${tasks.createdBy}`)
      .leftJoin(
        sql`${users} as assignee`,
        sql`assignee.id = ${tasks.assigneeId} AND ${assignedToUserSql}`
      )
      .leftJoin(teams, eq(teams.id, tasks.assigneeTeamId));
  }

  async getTask(id: number): Promise<any | undefined> {
    const [task] = await this.taskDetailQuery().where(eq(tasks.id, id));
    return task;
  }

  /**
   * The same row shape as getTask, by the number the UI shows (TKT-2026-0610).
   * ticket_number is unique, so at most one row matches. Used to resolve a ticket
   * named by its number rather than its database id.
   */
  async getTaskByNumber(ticketNumber: string): Promise<any | undefined> {
    const [task] = await this.taskDetailQuery().where(eq(tasks.ticketNumber, ticketNumber));
    return task;
  }

  /** One page of getTask-shaped rows for `where`, newest first (id breaks createdAt ties). One query. */
  async getTaskPage(where: SQL | undefined, limit: number, offset: number): Promise<any[]> {
    return this.taskDetailQuery()
      .where(where)
      .orderBy(desc(tasks.createdAt), desc(tasks.id))
      .limit(limit)
      .offset(offset);
  }

  /**
   * Tickets the user may see (ticketVisibilityWhere, the same rule GET
   * /api/tasks/:id enforces), narrowed by optional filters. Filters only ever
   * narrow: no filter can widen what the rule allows.
   * - assigneeId: assigned to that user.
   * - teamId / departmentId: queued to that team / a team of that department,
   *   or assigned to a member of it.
   * - includeOwn=false: leave out tickets assigned to or created by the user
   *   (the "my groups" view).
   */
  async getVisibleTasksForUser(options: {
    userId: string;
    role: unknown;
    status?: string;
    priority?: string;
    category?: string;
    search?: string;
    assigneeId?: string;
    teamId?: number;
    departmentId?: number;
    includeOwn?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<any[]> {
    const {
      userId,
      role,
      status,
      priority,
      category,
      search,
      assigneeId,
      teamId,
      departmentId,
      includeOwn = true,
      limit,
      offset,
    } = options;

    const filters: SQL[] = [ticketVisibilityWhere({ id: userId, role })];
    if (status) filters.push(eq(tasks.status, status));
    if (priority) filters.push(eq(tasks.priority, priority));
    if (category) filters.push(eq(tasks.category, category));
    if (search)
      // Title, description and ticket number, so a search by "TKT-2026-0151" also matches.
      filters.push(
        or(
          ilike(tasks.title, containsPattern(search)),
          ilike(tasks.description, containsPattern(search)),
          ilike(tasks.ticketNumber, containsPattern(search))
        )!
      );
    // Like the rule, assignee_id counts only on user tickets and
    // assignee_team_id only on team tickets.
    if (assigneeId) {
      filters.push(sql`(${assignedToUserSql} AND ${tasks.assigneeId} = ${assigneeId})`);
    }
    if (teamId) {
      filters.push(sql`(
        (${queuedToTeamSql} AND ${tasks.assigneeTeamId} = ${teamId})
        OR (${assignedToUserSql} AND EXISTS (
          SELECT 1 FROM ${teamMembers} tm3 WHERE tm3.user_id = ${tasks.assigneeId} AND tm3.team_id = ${teamId}
        ))
      )`);
    }
    if (departmentId) {
      filters.push(sql`(
        (${queuedToTeamSql} AND EXISTS (
          SELECT 1 FROM ${teams} tt WHERE tt.id = ${tasks.assigneeTeamId} AND tt.department_id = ${departmentId}
        ))
        OR (${assignedToUserSql} AND EXISTS (
          SELECT 1 FROM ${teamMembers} tm4 JOIN ${teams} t4 ON t4.id = tm4.team_id
          WHERE tm4.user_id = ${tasks.assigneeId} AND t4.department_id = ${departmentId}
        ))
      )`);
    }
    if (!includeOwn) {
      filters.push(
        // assignee_id is the caller's only on a user ticket; a stale id on a
        // team-queued row is not "own".
        sql`NOT (${assignedToUserSql} AND ${tasks.assigneeId} IS NOT DISTINCT FROM ${userId}) AND ${tasks.createdBy} <> ${userId}`
      );
    }

    const whereAll = and(...filters);

    // M9: the page and the three names in ONE query (it was 1 + 5 per row). The CASE
    // branches repeat the per-row rules exactly: "Unknown" creator when absent; the team
    // name for a team ticket that names a team, else the assignee user's name, else "";
    // the latest history entry's user, else "".
    const rows = await db
      .select({
        ...getTableColumns(tasks),
        creatorName: sql<string>`CASE WHEN ${tasks.createdBy} IS NOT NULL AND creator.id IS NOT NULL
          THEN ${displayNameSql("creator.first_name", "creator.last_name", "creator.role")} ELSE 'Unknown' END`,
        assigneeName: sql<string>`COALESCE(CASE
          WHEN ${tasks.assigneeType} = 'team' AND ${tasks.assigneeTeamId} IS NOT NULL THEN ${teams.name}
          WHEN ${tasks.assigneeId} IS NOT NULL AND assignee.id IS NOT NULL
            THEN ${displayNameSql("assignee.first_name", "assignee.last_name", "assignee.role")}
          ELSE NULL END, '')`,
        lastUpdatedBy: sql<string>`COALESCE((
          SELECT CASE WHEN lu.id IS NULL THEN NULL
            ELSE ${displayNameSql("lu.first_name", "lu.last_name", "lu.role")} END
          FROM ${taskHistory} th
          LEFT JOIN ${users} lu ON lu.id = th.user_id
          WHERE th.task_id = ${tasks.id}
          ORDER BY th.created_at DESC, th.id DESC
          LIMIT 1
        ), '')`,
      })
      .from(tasks)
      .leftJoin(sql`${users} as creator`, sql`creator.id = ${tasks.createdBy}`)
      .leftJoin(sql`${users} as assignee`, sql`assignee.id = ${tasks.assigneeId}`)
      .leftJoin(teams, eq(teams.id, tasks.assigneeTeamId))
      .where(whereAll)
      // id breaks createdAt ties so consecutive pages never overlap or skip a row.
      .orderBy(desc(tasks.createdAt), desc(tasks.id))
      .limit(limit ?? 2147483647)
      .offset(offset ?? 0);
    return rows;
  }

  async updateTask(
    id: number,
    updates: Partial<InsertTask>,
    userId: string,
    // When given, the write only lands if the ticket still has this status (the
    // status the workflow guard checked); otherwise 409 invalid_transition.
    opts: { expectedStatus?: string } = {}
  ): Promise<Task> {
    const currentTask = await this.getTask(id);
    if (!currentTask) {
      throw new Error("Task not found");
    }

    // Auto-set resolvedAt/closedAt based on status changes
    const updateData: any = {
      ...updates,
      // An explicit null clears the date; an absent key leaves it alone.
      dueDate: updates.dueDate ? new Date(updates.dueDate) : updates.dueDate === null ? null : undefined,
      updatedAt: new Date(),
    };

    // If status is changing to resolved, set resolvedAt if not already set
    if (updates.status === "resolved" && currentTask.status !== "resolved") {
      if (!updates.resolvedAt && !currentTask.resolvedAt) {
        updateData.resolvedAt = new Date();
      }
    }

    // If status is changing to closed, set closedAt if not already set
    if (updates.status === "closed" && currentTask.status !== "closed") {
      if (!updates.closedAt && !currentTask.closedAt) {
        updateData.closedAt = new Date();
      }
    }

    // If status is changing away from resolved/closed, clear the timestamps
    if (
      updates.status &&
      updates.status !== "resolved" &&
      updates.status !== "closed" &&
      (currentTask.status === "resolved" || currentTask.status === "closed")
    ) {
      if (updates.status !== "resolved" && !updates.resolvedAt) {
        updateData.resolvedAt = null;
      }
      if (updates.status !== "closed" && !updates.closedAt) {
        updateData.closedAt = null;
      }
    }

    const [updatedTask] = await db
      .update(tasks)
      .set(updateData)
      .where(
        opts.expectedStatus === undefined
          ? eq(tasks.id, id)
          : and(eq(tasks.id, id), eq(tasks.status, opts.expectedStatus))
      )
      .returning();
    if (!updatedTask) {
      // A conditional status write that finds another status is a conflict; a
      // plain update that touches no row means the ticket was deleted mid-request.
      if (opts.expectedStatus === undefined) {
        throw new HttpError(404, "not_found", "Ticket not found");
      }
      throw new HttpError(409, "invalid_transition", "The ticket changed while you were editing it; reload and try again");
    }

    // Add history entries for changes. null, 0, false and "" are real values
    // and are recorded as such (null stays SQL NULL, never an empty string).
    const asHistoryValue = (v: unknown): string | null =>
      v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : String(v);
    for (const [field, newValue] of Object.entries(updates)) {
      if (newValue === undefined) continue;
      const oldText = asHistoryValue((currentTask as any)[field]);
      const newText = asHistoryValue(newValue);
      if (newText !== oldText) {
        await db.insert(taskHistory).values({
          taskId: id,
          userId,
          action: "updated",
          field,
          oldValue: oldText,
          newValue: newText,
        });
      }
    }

    return updatedTask;
  }

  /**
   * Deletes a ticket and everything that hangs off it in ONE transaction.
   * AI cost rows (ai_usage, ai_feedback) are kept: their ticket_id is set to
   * NULL. S3 objects are removed only after the commit; a failure there is
   * logged (key and error message only) and never undoes the delete.
   */
  async deleteTask(id: number): Promise<void> {
    const s3Keys: string[] = await db.transaction(async (tx) => {
      // Lock the ticket row first. A concurrent insert of a child row (comment,
      // attachment, history) takes a FOR KEY SHARE lock on it through the FK, so
      // it waits for this transaction and then fails cleanly on the missing
      // parent instead of racing the child deletes below.
      const locked = await tx.execute(sql`SELECT id FROM tasks WHERE id = ${id} FOR UPDATE`);
      if (locked.rows.length === 0) {
        throw new HttpError(404, "not_found", "Ticket not found");
      }
      const attachments = await tx
        .select({ fileUrl: taskAttachments.fileUrl })
        .from(taskAttachments)
        .where(eq(taskAttachments.taskId, id));

      await tx.update(aiUsage).set({ ticketId: null }).where(eq(aiUsage.ticketId, id));
      await tx.update(aiFeedback).set({ ticketId: null }).where(eq(aiFeedback.ticketId, id));
      await tx.delete(taskComments).where(eq(taskComments.taskId, id));
      await tx.delete(taskHistory).where(eq(taskHistory.taskId, id));
      await tx.delete(taskAttachments).where(eq(taskAttachments.taskId, id));
      await tx.delete(ticketAutoResponses).where(eq(ticketAutoResponses.ticketId, id));
      await tx.delete(ticketComplexityScores).where(eq(ticketComplexityScores.ticketId, id));
      await tx.delete(learningQueue).where(eq(learningQueue.ticketId, id));
      await tx.delete(teamTaskAssignments).where(eq(teamTaskAssignments.taskId, id));
      const deleted = await tx.delete(tasks).where(eq(tasks.id, id)).returning({ id: tasks.id });
      if (deleted.length === 0) {
        throw new HttpError(404, "not_found", "Ticket not found");
      }
      return attachments
        .map((a) => a.fileUrl)
        .filter((u): u is string => !!u && !u.startsWith("data:"))
        .map((u) => s3Service.extractKeyFromUrl(u));
    });

    if (s3Keys.length === 0) return;
    // After the commit; deleteFiles settles every key. Log key + message only.
    try {
      const { failed } = await s3Service.deleteFiles(s3Keys);
      for (const f of failed) {
        console.error(
          `Failed to delete S3 object "${f.key}" after ticket ${id} was deleted: ${f.error}`
        );
      }
    } catch (error) {
      // The type only (R63): the text of an SDK error can carry request data.
      console.error(`Failed to delete S3 objects after ticket ${id} was deleted: ${describeError(error)}`);
    }
  }

  /** A ticket's history, oldest first, each entry with the actor as a public user. */
  async getTaskHistory(taskId: number): Promise<TaskHistoryEntry[]> {
    const rows = await db
      .select({
        id: taskHistory.id,
        taskId: taskHistory.taskId,
        userId: taskHistory.userId,
        action: taskHistory.action,
        field: taskHistory.field,
        oldValue: taskHistory.oldValue,
        newValue: taskHistory.newValue,
        createdAt: taskHistory.createdAt,
        user: publicUserColumns,
      })
      .from(taskHistory)
      .leftJoin(users, eq(taskHistory.userId, users.id))
      .where(eq(taskHistory.taskId, taskId))
      .orderBy(asc(taskHistory.createdAt), asc(taskHistory.id));
    return rows.map((r) => ({ ...r, user: r.user || undefined }));
  }

  // Team operations
  async createTeam(team: InsertTeam): Promise<Team> {
    // R61: inserts the team only. Membership is the caller's decision: POST /api/teams adds the
    // creator's member row in the same transaction as the team.
    const [createdTeam] = await db.insert(teams).values(team).returning();
    return createdTeam;
  }

  async getTeam(id: number): Promise<Team | undefined> {
    const [team] = await db.select().from(teams).where(eq(teams.id, id));
    return team;
  }

  async getTeams(): Promise<(Team & { memberCount: number })[]> {
    const teamsWithMembers = await db
      .select({
        id: teams.id,
        name: teams.name,
        description: teams.description,
        departmentId: teams.departmentId,
        createdAt: teams.createdAt,
        createdBy: teams.createdBy,
        memberCount: count(teamMembers.id),
      })
      .from(teams)
      .leftJoin(teamMembers, eq(teams.id, teamMembers.teamId))
      .groupBy(
        teams.id,
        teams.name,
        teams.description,
        teams.departmentId,
        teams.createdAt,
        teams.createdBy
      )
      .orderBy(desc(teams.createdAt));

    return teamsWithMembers;
  }

  async getUserTeams(userId: string): Promise<Team[]> {
    const userTeams = await db
      .select({ team: teams })
      .from(teamMembers)
      .innerJoin(teams, eq(teamMembers.teamId, teams.id))
      .where(eq(teamMembers.userId, userId));

    return userTeams.map((row) => row.team);
  }

  async addTeamMember(teamMember: InsertTeamMember): Promise<TeamMember> {
    if (isSystemAccountId(teamMember.userId)) {
      throw new HttpError(404, "not_found", "User not found");
    }
    const [member] = await db
      .insert(teamMembers)
      .values(teamMember)
      .returning();
    return member;
  }

  async removeTeamMember(teamId: number, userId: string): Promise<void> {
    await db
      .delete(teamMembers)
      .where(
        and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId))
      );
  }

  async getTeamMembers(
    teamId: number
  ): Promise<(TeamMember & { user: PublicUser })[]> {
    const members = await db
      .select({
        id: teamMembers.id,
        teamId: teamMembers.teamId,
        userId: teamMembers.userId,
        role: teamMembers.role,
        joinedAt: teamMembers.joinedAt,
        user: publicUserColumns,
      })
      .from(teamMembers)
      .innerJoin(users, eq(teamMembers.userId, users.id))
      .where(and(eq(teamMembers.teamId, teamId), excludeSystemAccounts()));

    return members;
  }

  // Team admin operations
  async isTeamAdmin(userId: string, teamId: number): Promise<boolean> {
    const [admin] = await db
      .select()
      .from(teamAdmins)
      .where(and(eq(teamAdmins.userId, userId), eq(teamAdmins.teamId, teamId)))
      .limit(1);

    return !!admin;
  }

  async getTeamAdmins(
    teamId: number
  ): Promise<
    Array<TeamAdmin & { user: PublicUser; grantedByUser: PublicUser }>
  > {
    const adminsWithGrantedBy = await db
      .select({
        id: teamAdmins.id,
        teamId: teamAdmins.teamId,
        userId: teamAdmins.userId,
        grantedBy: teamAdmins.grantedBy,
        grantedAt: teamAdmins.grantedAt,
        permissions: teamAdmins.permissions,
        user: publicUserColumns,
      })
      .from(teamAdmins)
      .innerJoin(users, eq(teamAdmins.userId, users.id))
      .where(eq(teamAdmins.teamId, teamId));

    // Fetch grantedBy users separately
    const result = [];
    for (const admin of adminsWithGrantedBy) {
      const [grantedByUser] = await db
        .select(publicUserColumns)
        .from(users)
        .where(eq(users.id, admin.grantedBy))
        .limit(1);

      result.push({
        ...admin,
        grantedByUser: grantedByUser || ({} as PublicUser),
      });
    }

    return result;
  }

  async addTeamAdmin(
    userId: string,
    teamId: number,
    grantedBy: string
  ): Promise<TeamAdmin> {
    // Check if user is already a team admin
    const existing = await this.isTeamAdmin(userId, teamId);
    if (existing) {
      const [admin] = await db
        .select()
        .from(teamAdmins)
        .where(
          and(eq(teamAdmins.userId, userId), eq(teamAdmins.teamId, teamId))
        )
        .limit(1);
      if (admin) return admin;
    }

    const [newAdmin] = await db
      .insert(teamAdmins)
      .values({
        userId,
        teamId,
        grantedBy,
        grantedAt: new Date(),
      })
      .returning();

    return newAdmin;
  }

  async removeTeamAdmin(userId: string, teamId: number): Promise<void> {
    await db
      .delete(teamAdmins)
      .where(and(eq(teamAdmins.userId, userId), eq(teamAdmins.teamId, teamId)));
  }

  async getUserTeamAdminStatus(
    userId: string
  ): Promise<Record<number, boolean>> {
    const userAdmins = await db
      .select({ teamId: teamAdmins.teamId })
      .from(teamAdmins)
      .where(eq(teamAdmins.userId, userId));

    const status: Record<number, boolean> = {};
    for (const admin of userAdmins) {
      status[admin.teamId] = true;
    }

    return status;
  }

  // Team task assignment operations
  /** The team's queue, limited to the tickets `viewer` may see (ticketVisibilityWhere). */
  async getTeamTasks(teamId: number, viewer: AccessUser): Promise<Task[]> {
    const teamTasks = await db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.assigneeType, "team"),
          eq(tasks.assigneeTeamId, teamId),
          ticketVisibilityWhere(viewer)
        )
      );

    return teamTasks;
  }

  async getTaskAssignmentById(
    assignmentId: number
  ): Promise<TeamTaskAssignment | undefined> {
    const [assignment] = await db
      .select()
      .from(teamTaskAssignments)
      .where(eq(teamTaskAssignments.id, assignmentId))
      .limit(1);
    return assignment;
  }

  async getTaskAssignments(
    taskId: number,
    teamId: number
  ): Promise<
    Array<
      TeamTaskAssignment & {
        assignedUser: PublicUser | null;
        assignedByUser: PublicUser;
      }
    >
  > {
    const assignments = await db
      .select({
        id: teamTaskAssignments.id,
        taskId: teamTaskAssignments.taskId,
        teamId: teamTaskAssignments.teamId,
        assignedUserId: teamTaskAssignments.assignedUserId,
        assignedBy: teamTaskAssignments.assignedBy,
        assignedAt: teamTaskAssignments.assignedAt,
        status: teamTaskAssignments.status,
        completedAt: teamTaskAssignments.completedAt,
        notes: teamTaskAssignments.notes,
        priority: teamTaskAssignments.priority,
      })
      .from(teamTaskAssignments)
      .where(
        and(
          eq(teamTaskAssignments.taskId, taskId),
          eq(teamTaskAssignments.teamId, teamId)
        )
      );

    // Fetch assigned users and assigned by users separately
    const result = [];
    for (const assignment of assignments) {
      let assignedUser: PublicUser | null = null;

      if (assignment.assignedUserId) {
        const [user] = await db
          .select(publicUserColumns)
          .from(users)
          .where(eq(users.id, assignment.assignedUserId))
          .limit(1);
        assignedUser = user || null;
      }

      const [byUser] = await db
        .select(publicUserColumns)
        .from(users)
        .where(eq(users.id, assignment.assignedBy))
        .limit(1);
      const assignedByUser: PublicUser = byUser || ({} as PublicUser);

      result.push({
        ...assignment,
        assignedUser,
        assignedByUser,
      });
    }

    return result;
  }

  async createTaskAssignment(
    assignment: InsertTeamTaskAssignment
  ): Promise<TeamTaskAssignment> {
    const [newAssignment] = await db
      .insert(teamTaskAssignments)
      .values({
        ...assignment,
        assignedAt: new Date(),
        status: assignment.status || "active",
      })
      .returning();

    return newAssignment;
  }

  /** Updates the assignment only if it belongs to that ticket and team; undefined otherwise. */
  async updateTaskAssignment(
    binding: TaskAssignmentBinding,
    updates: Partial<InsertTeamTaskAssignment>
  ): Promise<TeamTaskAssignment | undefined> {
    const updateData: any = { ...updates };

    // Handle completedAt based on status
    if (updates.status === "completed" && !updates.completedAt) {
      updateData.completedAt = new Date();
    } else if (updates.status !== "completed" && updates.completedAt === null) {
      updateData.completedAt = null;
    }

    const [updatedAssignment] = await db
      .update(teamTaskAssignments)
      .set(updateData)
      .where(assignmentBindingWhere(binding))
      .returning();

    return updatedAssignment;
  }

  /** Deletes the assignment only if it belongs to that ticket and team; false otherwise. */
  async deleteTaskAssignment(binding: TaskAssignmentBinding): Promise<boolean> {
    const deleted = await db
      .delete(teamTaskAssignments)
      .where(assignmentBindingWhere(binding))
      .returning({ id: teamTaskAssignments.id });
    return deleted.length > 0;
  }

  // Comment operations
  // R46: an optional `tx` puts the comment and its history row on the caller's transaction.
  async addTaskComment(comment: InsertTaskComment, tx?: DbTx): Promise<TaskComment> {
    const conn = tx ?? db;
    const [createdComment] = await conn
      .insert(taskComments)
      .values(comment)
      .returning();

    // Add history entry
    await conn.insert(taskHistory).values({
      taskId: comment.taskId,
      userId: comment.userId,
      action: "commented",
      newValue: "Added a comment",
    });

    return createdComment;
  }

  async getTaskComments(
    taskId: number
  ): Promise<(TaskComment & { user?: PublicUser })[]> {
    const comments = await db
      .select({
        id: taskComments.id,
        taskId: taskComments.taskId,
        userId: taskComments.userId,
        content: taskComments.content,
        createdAt: taskComments.createdAt,
        user: publicUserColumns,
      })
      .from(taskComments)
      .leftJoin(users, eq(taskComments.userId, users.id))
      .where(eq(taskComments.taskId, taskId))
      .orderBy(desc(taskComments.createdAt));

    return comments.map((comment) => ({
      id: comment.id,
      taskId: comment.taskId,
      userId: comment.userId,
      content: comment.content,
      createdAt: comment.createdAt,
      user: comment.user || undefined,
    }));
  }

  // Admin operations
  async getAdminStats(): Promise<{
    totalUsers: number;
    activeUsers: number;
    totalDepartments: number;
    totalTeams: number;
    totalTickets: number;
    openTickets: number;
    urgentTickets: number;
    avgResolutionTime: number | null;
    pendingArticles: number;
  }> {
    const [userCount] = await db
      .select({ count: count() })
      .from(users)
      .where(excludeSystemAccounts());
    const [activeUserCount] = await db
      .select({ count: count() })
      .from(users)
      .where(and(eq(users.isActive, true), excludeSystemAccounts()));

    const [departmentCount] = await db
      .select({ count: count() })
      .from(departments);

    const [teamCount] = await db.select({ count: count() }).from(teams);

    const [totalTicketCount] = await db.select({ count: count() }).from(tasks);

    const [openTicketCount] = await db
      .select({ count: count() })
      .from(tasks)
      .where(eq(tasks.status, "open"));

    const [urgentTicketCount] = await db
      .select({ count: count() })
      .from(tasks)
      .where(and(ne(tasks.status, "closed"), eq(tasks.priority, "urgent")));

    // Calculate average resolution time (in hours)
    // Use resolvedAt/closedAt if available, otherwise use updatedAt as fallback
    const resolvedTasks = await db
      .select({
        resolutionTime: sql<number>`EXTRACT(EPOCH FROM (
          COALESCE(${tasks.resolvedAt}, ${tasks.closedAt}, ${tasks.updatedAt}) - ${tasks.createdAt}
        )) / 3600`,
      })
      .from(tasks)
      .where(
        and(
          isNotNull(tasks.createdAt),
          or(eq(tasks.status, "resolved"), eq(tasks.status, "closed"))
        )
      );

    // Filter out null/NaN/invalid values and calculate average
    const validResolutionTimes = resolvedTasks
      .map((t) => t.resolutionTime)
      .filter(
        (time): time is number =>
          time !== null && !isNaN(time) && isFinite(time) && time > 0
      );

    const avgResolutionTime =
      validResolutionTimes.length > 0
        ? Math.round(
            (validResolutionTimes.reduce((acc, time) => acc + time, 0) /
              validResolutionTimes.length) *
              10
          ) / 10 // Round to 1 decimal place
        : null;

    // Count pending articles (draft status or not published)
    const [pendingArticlesCount] = await db
      .select({ count: count() })
      .from(knowledgeArticles)
      .where(
        or(
          eq(knowledgeArticles.status, "draft"),
          eq(knowledgeArticles.isPublished, false)
        )
      );

    return {
      totalUsers: userCount.count,
      activeUsers: activeUserCount.count,
      totalDepartments: departmentCount.count,
      totalTeams: teamCount.count,
      totalTickets: totalTicketCount.count,
      openTickets: openTicketCount.count,
      urgentTickets: urgentTicketCount.count,
      avgResolutionTime: avgResolutionTime
        ? Math.round(avgResolutionTime)
        : null,
      pendingArticles: pendingArticlesCount.count,
    };
  }

  async updateUserProfile(
    userId: string,
    updates: {
      firstName?: string;
      lastName?: string;
      email?: string;
      role?: string;
      phone?: string;
      isActive?: boolean;
    },
    // A transaction handle when the write must happen inside one (updateUserKeepingAnAdmin).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    exec: any = db
  ): Promise<PublicUser> {
    // Filter out undefined values and convert boolean properly
    const cleanUpdates: any = {};

    if (updates.firstName !== undefined)
      cleanUpdates.firstName = updates.firstName;
    if (updates.lastName !== undefined)
      cleanUpdates.lastName = updates.lastName;
    if (updates.email !== undefined) cleanUpdates.email = updates.email;
    if (updates.role !== undefined) cleanUpdates.role = updates.role;
    if (updates.phone !== undefined) cleanUpdates.phone = updates.phone;
    if (updates.isActive !== undefined)
      cleanUpdates.isActive = updates.isActive;

    // Always update the timestamp
    cleanUpdates.updatedAt = new Date();

    const [updatedUser] = await exec
      .update(users)
      .set(cleanUpdates)
      .where(eq(users.id, userId))
      .returning(publicUserColumns);

    // Open sockets must not outlive the state they were admitted under: a
    // deactivated user is dropped for good, a role change reconnects with the new role.
    // (Inside a transaction the caller drops them after the commit.)
    if (exec === db) {
      if (updates.isActive === false) disconnectUser(userId);
      else if (updates.role !== undefined) disconnectUser(userId, 1012);
    }

    return updatedUser;
  }

  /**
   * updateUserProfile for an admin acting on a user, keeping at least one active administrator.
   * The check and the write run in ONE transaction that first locks every active admin row
   * (FOR UPDATE, in id order), so two demotions at once cannot both see "another admin
   * remains". users.is_active is NOT NULL (0020), so there is no third state.
   * 404 user_not_found; 409 last_admin; 409 self_demotion (an admin cannot demote or
   * deactivate their own account).
   */
  async updateUserKeepingAnAdmin(
    userId: string,
    updates: Parameters<DatabaseStorage["updateUserProfile"]>[1],
    actorId: string,
    // flipActive: derive isActive from the locked row (a toggle), ignoring updates.isActive.
    opts: { flipActive?: boolean } = {}
  ): Promise<PublicUser> {
    let effective = updates;
    const updated = await db.transaction(async (tx) => {
      const activeAdmins = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.role, "admin"), eq(users.isActive, true), excludeSystemAccounts()))
        .orderBy(asc(users.id))
        .for("update");
      const [target] = await tx
        .select({ role: users.role, isActive: users.isActive })
        .from(users)
        .where(eq(users.id, userId))
        .for("update");
      if (!target) throw new HttpError(404, "user_not_found", "User not found");
      if (opts.flipActive) effective = { ...updates, isActive: target.isActive !== true };
      updates = effective;

      const losesAdmin =
        target.role === "admin" &&
        target.isActive === true &&
        ((updates.role !== undefined && updates.role !== "admin") || updates.isActive === false);
      if (losesAdmin) {
        if (!activeAdmins.some((a) => a.id !== userId)) {
          throw new HttpError(409, "last_admin", "This is the last active administrator");
        }
        if (userId === actorId) {
          throw new HttpError(409, "self_demotion", "You cannot demote or deactivate your own account");
        }
      }
      return this.updateUserProfile(userId, updates, tx);
    });
    // After the commit: drop open sockets that must not outlive the old state.
    if (effective.isActive === false) disconnectUser(userId);
    else if (effective.role !== undefined) disconnectUser(userId, 1012);
    return updated;
  }

  async approveUser(userId: string): Promise<PublicUser | undefined> {
    const [updatedUser] = await db
      .update(users)
      .set({
        isApproved: true,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId))
      .returning(publicUserColumns);

    // Approval changes what the user may see: reconnect any open socket with it.
    if (updatedUser) disconnectUser(userId, 1012);

    return updatedUser;
  }

  async assignUserToTeam(
    userId: string,
    teamId: number,
    role: string = "member"
  ): Promise<TeamMember> {
    if (isSystemAccountId(userId)) {
      throw new HttpError(404, "not_found", "User not found");
    }
    // Check if the user is already a team member
    const existingMember = await db
      .select()
      .from(teamMembers)
      .where(
        and(eq(teamMembers.userId, userId), eq(teamMembers.teamId, teamId))
      );

    if (existingMember.length > 0) {
      // Update existing member
      const [updatedMember] = await db
        .update(teamMembers)
        .set({ role })
        .where(
          and(eq(teamMembers.userId, userId), eq(teamMembers.teamId, teamId))
        )
        .returning();
      return updatedMember;
    } else {
      // Insert new member
      const [newMember] = await db
        .insert(teamMembers)
        .values({
          teamId,
          userId,
          role,
        })
        .returning();
      return newMember;
    }
  }

  async removeUserFromTeam(userId: string, teamId: number): Promise<void> {
    await db
      .delete(teamMembers)
      .where(
        and(eq(teamMembers.userId, userId), eq(teamMembers.teamId, teamId))
      );
  }

  async updateTeamMemberRole(
    userId: string,
    teamId: number,
    role: string
  ): Promise<TeamMember> {
    const [updatedMember] = await db
      .update(teamMembers)
      .set({ role })
      .where(
        and(eq(teamMembers.userId, userId), eq(teamMembers.teamId, teamId))
      )
      .returning();

    if (!updatedMember) {
      throw new Error("Team member not found");
    }

    return updatedMember;
  }

  // Statistics
  /** Counts over the tickets `viewer` may see (ticketVisibilityWhere, the rule GET /api/tasks uses).
   *  `urgent` is every non-closed ticket with priority urgent; `highPriority` is priority high only. */
  async getTaskStats(viewer: AccessUser): Promise<{
    total: number;
    open: number;
    inProgress: number;
    onHold: number;
    resolved: number;
    closed: number;
    highPriority: number;
    urgent: number;
  }> {
    const [row] = await db
      .select({
        total: count(),
        open: sql<number>`count(*) filter (where ${tasks.status} = 'open')`.mapWith(Number),
        inProgress: sql<number>`count(*) filter (where ${tasks.status} = 'in_progress')`.mapWith(Number),
        onHold: sql<number>`count(*) filter (where ${tasks.status} = 'on_hold')`.mapWith(Number),
        resolved: sql<number>`count(*) filter (where ${tasks.status} = 'resolved')`.mapWith(Number),
        closed: sql<number>`count(*) filter (where ${tasks.status} = 'closed')`.mapWith(Number),
        highPriority: sql<number>`count(*) filter (where ${tasks.priority} = 'high')`.mapWith(Number),
        urgent: sql<number>`count(*) filter (where ${tasks.priority} = 'urgent' and ${tasks.status} <> 'closed')`.mapWith(Number),
      })
      .from(tasks)
      .where(ticketVisibilityWhere(viewer));

    return {
      total: Number(row.total),
      open: row.open,
      inProgress: row.inProgress,
      onHold: row.onHold,
      resolved: row.resolved,
      closed: row.closed,
      highPriority: row.highPriority,
      urgent: row.urgent,
    };
  }

  // Activity
  /** Recent ticket history the user may see: events of tickets inside ticketVisibilityWhere(user). */
  async getRecentActivity(user: AccessUser, limit = 10): Promise<any[]> {
    const history = await db
      .select({
        id: taskHistory.id,
        taskId: taskHistory.taskId,
        userId: taskHistory.userId,
        action: taskHistory.action,
        field: taskHistory.field,
        oldValue: taskHistory.oldValue,
        newValue: taskHistory.newValue,
        createdAt: taskHistory.createdAt,
        taskTitle: tasks.title,
        userName: sql<string>`${displayNameSql(sql`${users.firstName}`, sql`${users.lastName}`, sql`${users.role}`)}`,
      })
      .from(taskHistory)
      .leftJoin(tasks, eq(taskHistory.taskId, tasks.id))
      .leftJoin(users, eq(taskHistory.userId, users.id))
      .where(ticketVisibilityWhere(user))
      .orderBy(desc(taskHistory.createdAt))
      .limit(limit);

    return history;
  }

  // Session operations
  async getUserSessions(userId: string): Promise<
    Array<{
      sessionId: string;
      createdAt: Date;
      lastActive: Date;
      expiresAt: Date;
      isCurrent: boolean;
      userAgent?: string;
      ipAddress?: string;
    }>
  > {
    // Get all sessions that haven't expired
    const allSessions = await db
      .select({
        sid: sessions.sid,
        sess: sessions.sess,
        expire: sessions.expire,
      })
      .from(sessions)
      .where(gt(sessions.expire, new Date()));

    const userSessions: Array<{
      sessionId: string;
      createdAt: Date;
      lastActive: Date;
      expiresAt: Date;
      isCurrent: boolean;
      userAgent?: string;
      ipAddress?: string;
    }> = [];

    // Parse session data from JSONB
    for (const session of allSessions) {
      try {
        const sessData = session.sess as any;
        let sessionUserId: string | undefined;

        // Check different session structures
        // Local auth: passport.user is the user ID (string) after serialization
        // Microsoft auth: passport.user.claims.sub is the user ID
        // Or passport.user.id for deserialized user object
        if (typeof sessData.passport?.user === "string") {
          // Serialized user ID (local auth)
          sessionUserId = sessData.passport.user;
        } else if (sessData.passport?.user?.id) {
          // Deserialized user object with id property
          sessionUserId = sessData.passport.user.id;
        } else if (sessData.passport?.user?.claims?.sub) {
          // Microsoft auth structure
          sessionUserId = sessData.passport.user.claims.sub;
        }

        // Check if this session belongs to the user
        if (sessionUserId === userId) {
          const cookie = sessData.cookie || {};
          const createdAt = cookie.originalMaxAge
            ? new Date(session.expire.getTime() - cookie.originalMaxAge)
            : session.expire;

          userSessions.push({
            sessionId: session.sid,
            createdAt: createdAt,
            lastActive: sessData.lastActive
              ? new Date(sessData.lastActive)
              : createdAt,
            expiresAt: session.expire,
            isCurrent: false, // Will be set by the API endpoint using current session ID
            userAgent: sessData.userAgent,
            ipAddress: sessData.ipAddress,
          });
        }
      } catch (error) {
        // Skip sessions with invalid data
        console.error("Error parsing session data:", describeError(error));
      }
    }

    return userSessions.sort(
      (a, b) => b.lastActive.getTime() - a.lastActive.getTime()
    );
  }

  async revokeSession(sessionId: string): Promise<void> {
    await db.delete(sessions).where(eq(sessions.sid, sessionId));
  }

  // Attachment operations
  async addTaskAttachment(
    attachment: InsertTaskAttachment
  ): Promise<TaskAttachment> {
    const [newAttachment] = await db
      .insert(taskAttachments)
      .values(attachment)
      .returning();
    return newAttachment;
  }

  async getTaskAttachments(taskId: number): Promise<TaskAttachment[]> {
    return await db
      .select()
      .from(taskAttachments)
      .where(eq(taskAttachments.taskId, taskId))
      .orderBy(desc(taskAttachments.createdAt));
  }

  async deleteTaskAttachment(id: number): Promise<void> {
    await db.delete(taskAttachments).where(eq(taskAttachments.id, id));
  }

  // Company settings operations
  // `conn`: inside a transaction the cold-cache read must use the transaction's own connection;
  // a pool query there waits for a free connection, and with every connection held by a
  // transaction doing the same, nothing ever frees one (deadlock).
  async getCompanySettings(conn?: DbTx): Promise<CompanySettings | undefined> {
    // Check cache first
    const now = Date.now();
    if (
      this.companySettingsCache &&
      this.companySettingsCache.expiresAt > now
    ) {
      return this.companySettingsCache.data;
    }

    // Cache miss or expired - fetch from database
    const [settings] = await (conn ?? db).select().from(companySettings).limit(1);

    // Update cache
    this.companySettingsCache = {
      data: settings,
      expiresAt: now + this.COMPANY_SETTINGS_CACHE_TTL,
    };

    return settings;
  }

  async updateCompanySettings(
    settings: Partial<InsertCompanySettings>,
    userId: string
  ): Promise<CompanySettings> {
    const existingSettings = await this.getCompanySettings();

    let result: CompanySettings;

    if (existingSettings) {
      const [updated] = await db
        .update(companySettings)
        .set({
          ...settings,
          updatedBy: userId,
          updatedAt: new Date(),
        })
        .where(eq(companySettings.id, existingSettings.id))
        .returning();
      result = updated;
    } else {
      const [created] = await db
        .insert(companySettings)
        .values({
          ...settings,
          updatedBy: userId,
        })
        .returning();
      result = created;
    }

    // Invalidate and update cache with new data
    const now = Date.now();
    this.companySettingsCache = {
      data: result,
      expiresAt: now + this.COMPANY_SETTINGS_CACHE_TTL,
    };

    return result;
  }

  // API key operations
  // Stores an already-hashed key (see server/services/auth/apiKeys.ts, issueApiKey).
  async createApiKey(apiKey: InsertApiKey): Promise<ApiKey> {
    const [row] = await db.insert(apiKeys).values(apiKey).returning();
    return row;
  }

  async getApiKeys(userId: string): Promise<ApiKey[]> {
    return await db
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.userId, userId), eq(apiKeys.isActive, true)))
      .orderBy(desc(apiKeys.createdAt));
  }

  async getAllApiKeys(): Promise<ApiKey[]> {
    return await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.isActive, true))
      .orderBy(desc(apiKeys.createdAt));
  }

  async getApiKey(id: number): Promise<ApiKey | undefined> {
    const [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, id));
    return row;
  }

  async getApiKeyByHash(keyHash: string): Promise<ApiKey | undefined> {
    const [apiKey] = await db
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.keyHash, keyHash), eq(apiKeys.isActive, true)));
    return apiKey;
  }

  async updateApiKeyLastUsed(id: number): Promise<void> {
    await db
      .update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(apiKeys.id, id));
  }

  async revokeApiKey(id: number): Promise<void> {
    await db.update(apiKeys).set({ isActive: false }).where(eq(apiKeys.id, id));
  }

  // Provider-neutral AI settings. Mirror only rollback-compatible business fields.
  async getAISettings(): Promise<AISettings | undefined> {
    const [settings] = await db.select().from(aiSettings).where(eq(aiSettings.id, 1));
    return settings;
  }

  async updateAISettings(patch: Partial<AISettings>, updatedBy: string): Promise<AISettings> {
    const businessFields = {
      autoResponseEnabled: patch.autoResponseEnabled,
      confidenceThreshold: patch.confidenceThreshold,
      maxResponseLength: patch.maxResponseLength,
      responseTimeout: patch.responseTimeout,
      autoLearnEnabled: patch.autoLearnEnabled,
      minResolutionScore: patch.minResolutionScore,
      articleApprovalRequired: patch.articleApprovalRequired,
      complexityThreshold: patch.complexityThreshold,
      escalationEnabled: patch.escalationEnabled,
      escalationTeamId: patch.escalationTeamId,
      autoRoutingEnabled: patch.autoRoutingEnabled,
      temperature: patch.temperature,
      maxTokens: patch.maxTokens,
      dailyLimitUsd: patch.dailyLimitUsd,
      monthlyLimitUsd: patch.monthlyLimitUsd,
      maxTokensPerRequest: patch.maxTokensPerRequest,
      maxRequestsPerMinute: patch.maxRequestsPerMinute,
    };
    return db.transaction(async (tx) => {
      const [row] = await tx.insert(aiSettings)
        // A row created by a patch that does not mention isActive (a cost-limits save) must not
        // turn AI on: the column default is true, and with OPENROUTER_API_KEY set that starts paid
        // calls and customer-visible auto-responses. AI is enabled only by an explicit isActive:
        // true. The update branch below still leaves isActive alone when the patch omits it.
        .values({ id: 1, modelId: patch.modelId, ...businessFields, isActive: patch.isActive ?? false, updatedBy })
        .onConflictDoUpdate({
          target: aiSettings.id,
          set: { modelId: patch.modelId, ...businessFields, isActive: patch.isActive, updatedBy, updatedAt: new Date() },
        }).returning();

      const [activeLegacy] = await tx.select({ id: bedrockSettings.id }).from(bedrockSettings)
        .where(eq(bedrockSettings.isActive, true)).limit(1);
      if (activeLegacy) {
        await tx.update(bedrockSettings).set({ ...businessFields, updatedBy, updatedAt: new Date() })
          .where(eq(bedrockSettings.id, activeLegacy.id));
      }
      return row;
    });
  }

  // Bedrock settings operations
  async getBedrockSettings(): Promise<BedrockSettings | undefined> {
    const [settings] = await db
      .select()
      .from(bedrockSettings)
      .where(eq(bedrockSettings.isActive, true));
    return settings;
  }

  async updateBedrockSettings(
    settings: InsertBedrockSettings,
    userId: string
  ): Promise<BedrockSettings> {
    const existingSettings = await this.getBedrockSettings();

    if (existingSettings) {
      const [updated] = await db
        .update(bedrockSettings)
        .set({
          ...settings,
          updatedBy: userId,
          updatedAt: new Date(),
        })
        .where(eq(bedrockSettings.id, existingSettings.id))
        .returning();
      return updated;
    } else {
      const [created] = await db
        .insert(bedrockSettings)
        .values({
          ...settings,
          updatedBy: userId,
        })
        .returning();
      return created;
    }
  }

  // AI Usage operations
  async recordAIUsage(usage: InsertAIUsage): Promise<AIUsage> {
    const [recorded] = await db.insert(aiUsage).values(usage).returning();
    return recorded;
  }

  async getAIUsage(filters?: {
    startDate?: Date;
    endDate?: Date;
    operation?: string;
    userId?: string;
    ticketId?: number;
  }): Promise<AIUsage[]> {
    const conditions = [];
    if (filters?.startDate) {
      conditions.push(gte(aiUsage.timestamp, filters.startDate));
    }
    if (filters?.endDate) {
      conditions.push(lte(aiUsage.timestamp, filters.endDate));
    }
    if (filters?.operation) {
      conditions.push(eq(aiUsage.operation, filters.operation));
    }
    if (filters?.userId) {
      conditions.push(eq(aiUsage.userId, filters.userId));
    }
    if (filters?.ticketId) {
      conditions.push(eq(aiUsage.ticketId, filters.ticketId));
    }

    const query = db
      .select()
      .from(aiUsage)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(aiUsage.timestamp));

    return await query;
  }

  async deleteAIUsage(olderThan?: Date): Promise<number> {
    if (olderThan) {
      const result = await db
        .delete(aiUsage)
        .where(lte(aiUsage.timestamp, olderThan));
      return result.rowCount || 0;
    } else {
      const result = await db.delete(aiUsage);
      return result.rowCount || 0;
    }
  }

  // Email provider operations
  async getActiveEmailProvider(): Promise<EmailProvider | undefined> {
    const [row] = await db
      .select()
      .from(emailProviders)
      .where(eq(emailProviders.isActive, true))
      .orderBy(desc(emailProviders.updatedAt))
      .limit(1);
    return row as EmailProvider | undefined;
  }

  async upsertEmailProvider(
    provider: InsertEmailProvider,
    userId: string
  ): Promise<EmailProvider> {
    // single active provider policy: deactivate others if this is active
    if (provider.isActive) {
      await db.update(emailProviders).set({ isActive: false });
    }

    const [result] = await db
      .insert(emailProviders)
      .values({ ...provider, updatedBy: userId })
      .returning();
    return result as EmailProvider;
  }

  async setActiveEmailProvider(id: number): Promise<void> {
    await db.update(emailProviders).set({ isActive: false });
    await db
      .update(emailProviders)
      .set({ isActive: true, updatedAt: new Date() })
      .where(eq(emailProviders.id, id));
  }

  async updateActiveEmailProvider(
    updates: Partial<{ fromEmail: string; fromName: string; metadata: any }>
  ): Promise<EmailProvider> {
    const [active] = await db
      .select()
      .from(emailProviders)
      .where(eq(emailProviders.isActive, true))
      .limit(1);
    if (!active) {
      throw new Error("No active email provider to update");
    }
    const [result] = await db
      .update(emailProviders)
      .set({
        ...(updates.fromEmail !== undefined
          ? { fromEmail: updates.fromEmail }
          : {}),
        ...(updates.fromName !== undefined
          ? { fromName: updates.fromName }
          : {}),
        ...(updates.metadata !== undefined
          ? { metadata: updates.metadata }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(emailProviders.id, (active as any).id))
      .returning();
    return result as EmailProvider;
  }

  // Email template operations
  async getEmailTemplates(): Promise<EmailTemplate[]> {
    return await db.select().from(emailTemplates).orderBy(emailTemplates.name);
  }

  async getEmailTemplate(name: string): Promise<EmailTemplate | undefined> {
    const [template] = await db
      .select()
      .from(emailTemplates)
      .where(eq(emailTemplates.name, name));
    return template;
  }

  async updateEmailTemplate(
    name: string,
    template: Partial<InsertEmailTemplate>,
    userId: string
  ): Promise<EmailTemplate> {
    const existingTemplate = await this.getEmailTemplate(name);

    if (existingTemplate) {
      const [updated] = await db
        .update(emailTemplates)
        .set({
          ...template,
          updatedBy: userId,
          updatedAt: new Date(),
        })
        .where(eq(emailTemplates.name, name))
        .returning();
      return updated;
    } else {
      const [created] = await db
        .insert(emailTemplates)
        .values({
          name,
          subject: template.subject || "Default Subject",
          body: template.body || "Default Body",
          variables: template.variables || [],
          isActive: template.isActive ?? true,
          updatedBy: userId,
        })
        .returning();
      return created;
    }
  }

  // Help Document operations
  async createHelpDocument(doc: InsertHelpDocument): Promise<HelpDocument> {
    const [created] = await db.insert(helpDocuments).values(doc).returning();
    return created;
  }

  async getHelpDocuments(): Promise<HelpDocument[]> {
    return await db
      .select()
      .from(helpDocuments)
      .orderBy(desc(helpDocuments.createdAt));
  }

  async getHelpDocument(id: number): Promise<HelpDocument | undefined> {
    const [doc] = await db
      .select()
      .from(helpDocuments)
      .where(eq(helpDocuments.id, id));
    return doc;
  }

  async updateHelpDocument(
    id: number,
    doc: Partial<InsertHelpDocument>
  ): Promise<HelpDocument> {
    const [updated] = await db
      .update(helpDocuments)
      .set({
        ...doc,
        updatedAt: new Date(),
      })
      .where(eq(helpDocuments.id, id))
      .returning();
    return updated;
  }

  async deleteHelpDocument(id: number): Promise<void> {
    await db.delete(helpDocuments).where(eq(helpDocuments.id, id));
  }

  async incrementViewCount(id: number): Promise<void> {
    await db
      .update(helpDocuments)
      .set({
        viewCount: sql`${helpDocuments.viewCount} + 1`,
      })
      .where(eq(helpDocuments.id, id));
  }

  async searchHelpDocuments(query: string): Promise<HelpDocument[]> {
    const searchTerm = containsPattern(query.toLowerCase());
    return await db
      .select()
      .from(helpDocuments)
      .where(
        or(
          like(sql`LOWER(${helpDocuments.title})`, searchTerm),
          like(sql`LOWER(${helpDocuments.content})`, searchTerm),
          // R90: the uploaded file's text.
          like(sql`LOWER(${helpDocuments.extractedText})`, searchTerm),
          like(sql`LOWER(${helpDocuments.category})`, searchTerm)
        )
      )
      .orderBy(desc(helpDocuments.viewCount));
  }

  // AI Chat operations
  async createChatMessage(
    message: InsertAiChatMessage
  ): Promise<AiChatMessage> {
    const [created] = await db
      .insert(aiChatMessages)
      .values(message)
      .returning();
    return created;
  }

  async getChatMessages(
    userId: string,
    sessionId: string
  ): Promise<AiChatMessage[]> {
    return await db
      .select()
      .from(aiChatMessages)
      .where(
        and(
          eq(aiChatMessages.userId, userId),
          eq(aiChatMessages.sessionId, sessionId)
        )
      )
      .orderBy(aiChatMessages.createdAt);
  }

  async getChatSessions(
    userId: string
  ): Promise<{ sessionId: string; lastMessage: string; createdAt: Date }[]> {
    const sessions = await db
      .selectDistinct({
        sessionId: aiChatMessages.sessionId,
        content: aiChatMessages.content,
        createdAt: aiChatMessages.createdAt,
      })
      .from(aiChatMessages)
      .where(eq(aiChatMessages.userId, userId))
      .orderBy(desc(aiChatMessages.createdAt));

    // Group by session and get the last message
    const sessionMap = new Map<
      string,
      { sessionId: string; lastMessage: string; createdAt: Date }
    >();

    for (const session of sessions) {
      if (session.createdAt) {
        const existing = sessionMap.get(session.sessionId);
        if (!existing || session.createdAt > existing.createdAt) {
          sessionMap.set(session.sessionId, {
            sessionId: session.sessionId,
            lastMessage:
              session.content.substring(0, 100) +
              (session.content.length > 100 ? "..." : ""),
            createdAt: session.createdAt,
          });
        }
      }
    }

    return Array.from(sessionMap.values()).sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
    );
  }

  // User Guide operations
  async createUserGuide(guide: InsertUserGuide): Promise<UserGuide> {
    const [created] = await db.insert(userGuides).values(guide).returning();
    return created;
  }

  async updateUserGuide(
    id: number,
    guide: Partial<InsertUserGuide>
  ): Promise<UserGuide> {
    const [updated] = await db
      .update(userGuides)
      .set({
        ...guide,
        updatedAt: new Date(),
      })
      .where(eq(userGuides.id, id))
      .returning();
    return updated;
  }

  async deleteUserGuide(id: number): Promise<void> {
    await db.delete(userGuides).where(eq(userGuides.id, id));
  }

  async getUserGuides(filters?: {
    category?: string;
    type?: string;
    isPublished?: boolean;
  }): Promise<UserGuide[]> {
    let query = db.select().from(userGuides);

    const conditions = [];
    if (filters?.category) {
      conditions.push(eq(userGuides.category, filters.category));
    }
    if (filters?.type) {
      conditions.push(eq(userGuides.type, filters.type));
    }
    if (filters?.isPublished !== undefined) {
      conditions.push(eq(userGuides.isPublished, filters.isPublished));
    }

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as any;
    }

    return await query.orderBy(desc(userGuides.createdAt));
  }

  async getUserGuideById(id: number): Promise<UserGuide | undefined> {
    const [guide] = await db
      .select()
      .from(userGuides)
      .where(eq(userGuides.id, id));
    return guide;
  }

  async incrementGuideViewCount(id: number): Promise<void> {
    await db
      .update(userGuides)
      .set({
        viewCount: sql`${userGuides.viewCount} + 1`,
      })
      .where(eq(userGuides.id, id));
  }

  // User Guide Category operations
  async createUserGuideCategory(
    category: InsertUserGuideCategory
  ): Promise<UserGuideCategory> {
    const [created] = await db
      .insert(userGuideCategories)
      .values(category)
      .returning();
    return created;
  }

  async updateUserGuideCategory(
    id: number,
    category: Partial<InsertUserGuideCategory>
  ): Promise<UserGuideCategory> {
    const [updated] = await db
      .update(userGuideCategories)
      .set(category)
      .where(eq(userGuideCategories.id, id))
      .returning();
    return updated;
  }

  async deleteUserGuideCategory(id: number): Promise<void> {
    await db.delete(userGuideCategories).where(eq(userGuideCategories.id, id));
  }

  async getUserGuideCategories(): Promise<UserGuideCategory[]> {
    return await db
      .select()
      .from(userGuideCategories)
      .orderBy(userGuideCategories.displayOrder, userGuideCategories.name);
  }

  // Department operations
  async createDepartment(department: InsertDepartment): Promise<Department> {
    const [created] = await db
      .insert(departments)
      .values(department)
      .returning();
    return created;
  }

  async updateDepartment(
    id: number,
    department: Partial<InsertDepartment>
  ): Promise<Department> {
    const [updated] = await db
      .update(departments)
      .set({
        ...department,
        updatedAt: new Date(),
      })
      .where(eq(departments.id, id))
      .returning();
    return updated;
  }

  async deleteDepartment(id: number): Promise<void> {
    await db.delete(departments).where(eq(departments.id, id));
  }

  async getAllDepartments(): Promise<Department[]> {
    return await db
      .select()
      .from(departments)
      .where(eq(departments.isActive, true))
      .orderBy(departments.name);
  }

  async getAllDepartmentsIncludingInactive(): Promise<Department[]> {
    return await db.select().from(departments).orderBy(departments.name);
  }

  async getDepartmentById(id: number): Promise<Department | undefined> {
    const [dept] = await db
      .select()
      .from(departments)
      .where(eq(departments.id, id));
    return dept;
  }

  // User Invitation operations
  async createUserInvitation(
    invitation: InsertUserInvitation
  ): Promise<UserInvitation> {
    const token = randomBytes(32).toString("base64url");
    const { expiresAt, ...rest } = invitation as any;
    const [created] = await db
      .insert(userInvitations)
      .values({
        ...(rest as any),
        expiresAt: expiresAt
          ? new Date(expiresAt as any)
          : new Date(Date.now() + 7 * 24 * 3600 * 1000),
        invitationToken: token,
      })
      .returning();
    return created;
  }

  async getUserInvitations(filters?: {
    status?: string;
  }): Promise<UserInvitation[]> {
    let query = db.select().from(userInvitations);

    if (filters?.status) {
      query = query.where(eq(userInvitations.status, filters.status)) as any;
    }

    return await query.orderBy(desc(userInvitations.createdAt));
  }

  async getUserInvitationByToken(
    token: string
  ): Promise<UserInvitation | undefined> {
    const [invitation] = await db
      .select()
      .from(userInvitations)
      .where(eq(userInvitations.invitationToken, token));
    return invitation;
  }

  async markInvitationAccepted(id: number): Promise<UserInvitation> {
    const [updated] = await db
      .update(userInvitations)
      .set({
        status: "accepted",
        acceptedAt: new Date(),
      })
      .where(eq(userInvitations.id, id))
      .returning();
    return updated;
  }

  async deleteExpiredInvitations(): Promise<void> {
    await db
      .delete(userInvitations)
      .where(
        and(
          eq(userInvitations.status, "pending"),
          sql`${userInvitations.expiresAt} < NOW()`
        )
      );
  }

  async getUserInvitationById(id: number): Promise<UserInvitation | undefined> {
    const [invitation] = await db
      .select()
      .from(userInvitations)
      .where(eq(userInvitations.id, id));
    return invitation;
  }

  async cancelUserInvitation(id: number): Promise<void> {
    await db
      .update(userInvitations)
      .set({ status: "cancelled" })
      .where(eq(userInvitations.id, id));
  }

  // Teams Integration operations
  async getTeamsIntegrationSettings(
    userId: string
  ): Promise<TeamsIntegrationSettings | undefined> {
    const [settings] = await db
      .select()
      .from(teamsIntegrationSettings)
      .where(eq(teamsIntegrationSettings.userId, userId));
    return settings;
  }

  async upsertTeamsIntegrationSettings(
    settings: InsertTeamsIntegrationSettings
  ): Promise<TeamsIntegrationSettings> {
    const [result] = await db
      .insert(teamsIntegrationSettings)
      .values(settings)
      .onConflictDoUpdate({
        target: teamsIntegrationSettings.userId,
        set: {
          ...settings,
          updatedAt: new Date(),
        },
      })
      .returning();
    return result;
  }

  async deleteTeamsIntegrationSettings(userId: string): Promise<void> {
    await db
      .delete(teamsIntegrationSettings)
      .where(eq(teamsIntegrationSettings.userId, userId));
  }

  // SSO Configuration operations
  async getSsoConfiguration(): Promise<SsoConfiguration | undefined> {
    const [config] = await db
      .select()
      .from(ssoConfiguration)
      .orderBy(desc(ssoConfiguration.updatedAt))
      .limit(1);
    return config;
  }

  async upsertSsoConfiguration(
    config: InsertSsoConfiguration
  ): Promise<SsoConfiguration> {
    // Delete any existing configuration
    await db.delete(ssoConfiguration);

    // Insert new configuration
    const [result] = await db
      .insert(ssoConfiguration)
      .values({
        ...config,
        updatedAt: new Date(),
      })
      .returning();
    return result;
  }

  // Bedrock usage tracking implementations
  // Legacy bedrockUsage methods removed - use aiUsage methods instead

  // FAQ cache implementations
  async getFaqCacheEntry(questionHash: string): Promise<FaqCache | undefined> {
    const [entry] = await db
      .select()
      .from(faqCache)
      .where(eq(faqCache.questionHash, questionHash));
    return entry;
  }

  async createFaqCacheEntry(entry: InsertFaqCache): Promise<FaqCache> {
    const [result] = await db.insert(faqCache).values(entry).returning();
    return result;
  }

  async updateFaqCacheHit(id: number): Promise<void> {
    await db
      .update(faqCache)
      .set({
        hitCount: sql`${faqCache.hitCount} + 1`,
        lastUsed: new Date(),
      })
      .where(eq(faqCache.id, id));
  }

  async getPopularFaqs(limit: number = 10): Promise<FaqCache[]> {
    return await db
      .select()
      .from(faqCache)
      .orderBy(desc(faqCache.hitCount))
      .limit(limit);
  }

  async clearFaqCache(): Promise<void> {
    await db.delete(faqCache);
  }

  // Company Policy operations
  async createCompanyPolicy(
    policy: InsertCompanyPolicy
  ): Promise<CompanyPolicy> {
    const [result] = await db
      .insert(companyPolicies)
      .values(policy)
      .returning();
    return result;
  }

  async updateCompanyPolicy(
    id: number,
    policy: Partial<InsertCompanyPolicy>
  ): Promise<CompanyPolicy> {
    const [result] = await db
      .update(companyPolicies)
      .set({
        ...policy,
        updatedAt: new Date(),
      })
      .where(eq(companyPolicies.id, id))
      .returning();
    return result;
  }

  async deleteCompanyPolicy(id: number): Promise<void> {
    await db.delete(companyPolicies).where(eq(companyPolicies.id, id));
  }

  async getCompanyPolicyById(id: number): Promise<CompanyPolicy | undefined> {
    const [policy] = await db
      .select()
      .from(companyPolicies)
      .where(eq(companyPolicies.id, id));
    return policy;
  }

  async getAllCompanyPolicies(
    includeInactive: boolean = false
  ): Promise<CompanyPolicy[]> {
    if (includeInactive) {
      return await db
        .select()
        .from(companyPolicies)
        .orderBy(desc(companyPolicies.createdAt));
    }

    return await db
      .select()
      .from(companyPolicies)
      .where(eq(companyPolicies.isActive, true))
      .orderBy(desc(companyPolicies.createdAt));
  }

  async toggleCompanyPolicyStatus(id: number): Promise<CompanyPolicy> {
    const policy = await this.getCompanyPolicyById(id);
    if (!policy) {
      throw new Error("Company policy not found");
    }

    const [result] = await db
      .update(companyPolicies)
      .set({
        isActive: !policy.isActive,
        updatedAt: new Date(),
      })
      .where(eq(companyPolicies.id, id))
      .returning();
    return result;
  }

  // AI Analysis and Learning Methods
  async saveTicketAnalysis(userId: string, analysis: any): Promise<void> {
    // In production, implement proper database storage
    console.log("Saving ticket analysis for user:", userId, analysis);
  }

  async saveComplexityScore(data: any): Promise<void> {
    // In production, implement proper database storage
    console.log("Saving complexity score:", data);
  }

  // Knowledge Base operations
  async createKnowledgeArticle(
    article: InsertKnowledgeArticle
  ): Promise<KnowledgeArticle> {
    const [result] = await db
      .insert(knowledgeArticles)
      .values({
        ...article,
        createdAt: new Date(),
        updatedAt: new Date(),
        status: (article as any).isPublished
          ? "published"
          : (article as any).status || "draft",
        source: (article as any).source || "manual",
        viewCount: 0,
      })
      .returning();
    return result;
  }

  async updateKnowledgeArticle(
    id: number,
    article: Partial<InsertKnowledgeArticle>
  ): Promise<KnowledgeArticle> {
    const [result] = await db
      .update(knowledgeArticles)
      .set({
        ...article,
        status:
          (article as any).isPublished !== undefined
            ? (article as any).isPublished
              ? "published"
              : "draft"
            : (article as any).status,
        source: (article as any).source,
        updatedAt: new Date(),
      })
      .where(eq(knowledgeArticles.id, id))
      .returning();
    return result;
  }

  async deleteKnowledgeArticle(id: number): Promise<void> {
    await db.delete(knowledgeArticles).where(eq(knowledgeArticles.id, id));
  }

  async getKnowledgeArticle(id: number): Promise<KnowledgeArticle | undefined> {
    const [article] = await db
      .select()
      .from(knowledgeArticles)
      .where(eq(knowledgeArticles.id, id));
    return article;
  }

  async getAllKnowledgeArticles(filters?: {
    category?: string;
    isPublished?: boolean;
    createdBy?: string;
    status?: string;
    source?: string;
  }): Promise<KnowledgeArticle[]> {
    let query = db.select().from(knowledgeArticles);

    const conditions = [] as any[];
    if (filters?.category) {
      conditions.push(eq(knowledgeArticles.category, filters.category));
    }
    if (filters?.isPublished !== undefined) {
      conditions.push(eq(knowledgeArticles.isPublished, filters.isPublished));
    }
    if (filters?.createdBy) {
      conditions.push(eq(knowledgeArticles.createdBy, filters.createdBy));
    }
    if (filters?.status) {
      conditions.push(eq(knowledgeArticles.status as any, filters.status));
    }
    if (filters?.source) {
      conditions.push(eq(knowledgeArticles.source as any, filters.source));
    }

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as any;
    }

    return await query.orderBy(desc(knowledgeArticles.createdAt));
  }

  async getPublishedKnowledgeArticles(
    category?: string
  ): Promise<KnowledgeArticle[]> {
    const conditions = [eq(knowledgeArticles.status as any, "published")];
    if (category) conditions.push(eq(knowledgeArticles.category, category));
    return await db
      .select()
      .from(knowledgeArticles)
      .where(and(...conditions))
      .orderBy(desc(knowledgeArticles.usageCount));
  }

  async searchKnowledgeBase(
    query: string,
    category?: string
  ): Promise<KnowledgeArticle[]> {
    const searchTerms = query
      .toLowerCase()
      .split(" ")
      .filter((t) => t.length > 2);
    const conditions = [
      eq(knowledgeArticles.status as any, "published"),
    ] as any[];
    if (searchTerms.length > 0) {
      const searchConditions = searchTerms.map((term) =>
        or(
          ilike(knowledgeArticles.title, containsPattern(term)),
          ilike(knowledgeArticles.content, containsPattern(term)),
          ilike(knowledgeArticles.summary, containsPattern(term))
        )
      );
      conditions.push(or(...searchConditions));
    }
    if (category) conditions.push(eq(knowledgeArticles.category, category));

    return await db
      .select()
      .from(knowledgeArticles)
      .where(and(...conditions))
      .orderBy(
        desc(knowledgeArticles.effectivenessScore),
        desc(knowledgeArticles.usageCount)
      )
      .limit(50);
  }

  async findSimilarKnowledgeArticle(
    title: string
  ): Promise<KnowledgeArticle | undefined> {
    // Simple similarity search - in production could use vector similarity
    const normalizedTitle = title.toLowerCase();
    const words = normalizedTitle.split(" ").filter((word) => word.length > 3);

    if (words.length === 0) return undefined;

    const conditions = words.map((word) =>
      ilike(knowledgeArticles.title, containsPattern(word))
    );

    const [article] = await db
      .select()
      .from(knowledgeArticles)
      .where(or(...conditions))
      .limit(1);

    return article;
  }

  async toggleKnowledgeArticleStatus(id: number): Promise<KnowledgeArticle> {
    const article = await this.getKnowledgeArticle(id);
    if (!article) {
      throw new Error("Knowledge article not found");
    }

    const [result] = await db
      .update(knowledgeArticles)
      .set({
        isPublished: !article.isPublished,
        updatedAt: new Date(),
      })
      .where(eq(knowledgeArticles.id, id))
      .returning();
    return result;
  }

  async incrementKnowledgeArticleUsage(id: number): Promise<void> {
    await db
      .update(knowledgeArticles)
      .set({
        usageCount: sql`${knowledgeArticles.usageCount} + 1`,
      })
      .where(eq(knowledgeArticles.id, id));
  }

  async updateArticleEffectiveness(id: number, rating: number): Promise<void> {
    // The score is a 0..1 fraction (the knowledge page shows it x 100). A 1..5 rating is
    // mapped onto that scale first, so a thumbs-up cannot push the score to 2.75 (275%).
    const article = await this.getKnowledgeArticle(id);
    if (!article) return;

    const currentScore = Number(article.effectivenessScore || 0);
    const asFraction = Math.max(0, Math.min(1, (Number(rating) - 1) / 4));
    const newScore = (currentScore + asFraction) / 2; // Simple average

    await db
      .update(knowledgeArticles)
      .set({
        effectivenessScore: newScore.toString(),
        updatedAt: new Date(),
      })
      .where(eq(knowledgeArticles.id, id));
  }

  async setKnowledgeArticleStatus(
    id: number,
    status: "draft" | "published" | "archived"
  ): Promise<KnowledgeArticle> {
    const [updated] = await db
      .update(knowledgeArticles)
      .set({
        status,
        isPublished: status === "published",
        archivedAt: status === "archived" ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(eq(knowledgeArticles.id, id))
      .returning();
    return updated;
  }

  async incrementKnowledgeArticleView(id: number): Promise<void> {
    await db
      .update(knowledgeArticles)
      .set({ viewCount: sql`${knowledgeArticles.viewCount} + 1` })
      .where(eq(knowledgeArticles.id, id));
  }

  // Learning Queue operations
  async addToLearningQueue(ticketId: number): Promise<LearningQueue> {
    const [result] = await db
      .insert(learningQueue)
      .values({
        ticketId,
        processStatus: "pending",
      })
      .returning();
    return result;
  }

  async getLearningQueueItems(status?: string): Promise<LearningQueue[]> {
    let query = db.select().from(learningQueue);

    if (status) {
      query = query.where(eq(learningQueue.processStatus, status)) as any;
    }

    return await query.orderBy(learningQueue.createdAt);
  }

  async updateLearningQueueItem(
    id: number,
    updates: Partial<InsertLearningQueue>
  ): Promise<LearningQueue> {
    const [result] = await db
      .update(learningQueue)
      .set({
        ...updates,
        processedAt:
          updates.processStatus === "completed" ? new Date() : undefined,
      })
      .where(eq(learningQueue.id, id))
      .returning();
    return result;
  }

  async getRecentResolvedTickets(days: number): Promise<Task[]> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - days);

    return await db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.status, "resolved"),
          sql`${tasks.updatedAt} >= ${cutoffDate}`
        )
      )
      .orderBy(desc(tasks.updatedAt));
  }

  async getResolvedTicketsByDateRange(
    startDate: Date,
    endDate: Date
  ): Promise<Task[]> {
    // Set time to start of day for startDate and end of day for endDate
    const start = new Date(startDate);
    start.setHours(0, 0, 0, 0);
    const end = new Date(endDate);
    end.setHours(23, 59, 59, 999);

    return await db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.status, "resolved"),
          sql`${tasks.updatedAt} >= ${start}`,
          sql`${tasks.updatedAt} <= ${end}`
        )
      )
      .orderBy(desc(tasks.updatedAt));
  }

  async updateKnowledgeLearningStats(stats: any): Promise<void> {
    // Store learning analytics - could be expanded to dedicated table
    console.log("Knowledge learning stats updated:", stats);
  }

  async saveAIAnalytics(analytics: any): Promise<void> {
    console.log("Saving AI analytics:", analytics);
  }

  // (Duplicate Knowledge Base methods removed; primary implementations defined earlier in file)

  // Learning Queue operations implementation
  // Notifications operations
  async getUnreadNotifications(
    userId: string,
    limit: number = 5
  ): Promise<Notification[]> {
    return await db
      .select()
      .from(notifications)
      .where(
        and(eq(notifications.userId, userId), eq(notifications.isRead, false))
      )
      .orderBy(desc(notifications.createdAt))
      .limit(limit);
  }

  async listNotifications(
    userId: string,
    opts: { unreadOnly: boolean; since?: Date; limit: number }
  ): Promise<Notification[]> {
    return await db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, userId),
          opts.unreadOnly ? eq(notifications.isRead, false) : undefined,
          // created_at holds microseconds but a client's cursor comes back in milliseconds:
          // compare at millisecond precision, or the newest row repeats on every poll. The column
          // is UTC wall-clock `timestamp`; pass the ISO string as drizzle's own mapping does (a raw
          // Date param would be sent in the server's local zone).
          opts.since
            ? sql`date_trunc('milliseconds', ${notifications.createdAt}) > ${opts.since.toISOString()}::timestamp`
            : undefined
        )
      )
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .limit(opts.limit);
  }

  async markNotificationsRead(userId: string, ids?: number[]): Promise<number> {
    // Scoped to the owner: an id that belongs to someone else matches nothing.
    const changed = await db
      .update(notifications)
      .set({ isRead: true })
      .where(
        and(
          eq(notifications.userId, userId),
          eq(notifications.isRead, false),
          ids ? inArray(notifications.id, ids) : undefined
        )
      )
      .returning({ id: notifications.id });
    return changed.length;
  }

  async markAllNotificationsRead(userId: string): Promise<void> {
    await db
      .update(notifications)
      .set({ isRead: true })
      .where(
        and(eq(notifications.userId, userId), eq(notifications.isRead, false))
      );
  }

  async createNotification(
    notification: InsertNotification
  ): Promise<Notification> {
    const [result] = await db
      .insert(notifications)
      .values({ ...notification, createdAt: new Date() })
      .returning();
    return result;
  }

  // Stats operations
  async getAgentStats(userId: string): Promise<{
    personal: {
      assignedToMe: number;
      createdByMe: number;
      resolutionRate: number;
      avgResolutionTime: number;
    };
    team?: Array<{
      teamId: number;
      teamName: string;
      totalTickets: number;
      openTickets: number;
      inProgress: number;
      onHold: number;
      resolved: number;
      closed: number;
      highPriority: number;
      urgent: number;
    }>;
  }> {
    // Personal stats: tickets assigned to me
    const assignedTickets = await db
      .select({ count: count() })
      .from(tasks)
      .where(and(eq(tasks.assigneeId, userId), assignedToUserSql));

    const assignedCount = Number(assignedTickets[0]?.count || 0);

    // Personal stats: tickets created by me
    const createdTickets = await db
      .select({ count: count() })
      .from(tasks)
      .where(eq(tasks.createdBy, userId));

    const createdCount = Number(createdTickets[0]?.count || 0);

    // Personal stats: resolution rate and avg resolution time
    const resolvedTickets = await db
      .select({
        count: count(),
        avgTime: sql<number>`AVG(
          EXTRACT(EPOCH FROM (COALESCE(${tasks.resolvedAt}, ${tasks.closedAt}) - ${tasks.createdAt})) / 3600
        )`,
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.assigneeId, userId),
          assignedToUserSql,
          or(eq(tasks.status, "resolved"), eq(tasks.status, "closed"))
        )
      );

    const resolvedCount = Number(resolvedTickets[0]?.count || 0);
    const resolutionRate =
      assignedCount > 0 ? resolvedCount / assignedCount : 0;
    const avgResolutionTime = Number(resolvedTickets[0]?.avgTime || 0);

    // Team stats: the user's teams (only teams the user is enrolled in via teamMembers),
    // counted in one grouped query. highPriority is priority high only and urgent (non-closed)
    // is counted separately: the definitions /api/stats uses.
    const userTeams = await this.getUserTeams(userId);
    const teamRows =
      userTeams.length > 0
        ? await db
            .select({
              teamId: tasks.assigneeTeamId,
              total: count(),
              open: sql<number>`count(*) FILTER (WHERE ${tasks.status} = 'open')`.mapWith(Number),
              inProgress: sql<number>`count(*) FILTER (WHERE ${tasks.status} = 'in_progress')`.mapWith(Number),
              onHold: sql<number>`count(*) FILTER (WHERE ${tasks.status} = 'on_hold')`.mapWith(Number),
              resolved: sql<number>`count(*) FILTER (WHERE ${tasks.status} = 'resolved')`.mapWith(Number),
              closed: sql<number>`count(*) FILTER (WHERE ${tasks.status} = 'closed')`.mapWith(Number),
              highPriority: sql<number>`count(*) FILTER (WHERE ${tasks.priority} = 'high')`.mapWith(Number),
              urgent: sql<number>`count(*) FILTER (WHERE ${tasks.priority} = 'urgent' AND ${tasks.status} <> 'closed')`.mapWith(Number),
            })
            .from(tasks)
            .where(
              and(
                inArray(
                  tasks.assigneeTeamId,
                  userTeams.map((t) => t.id)
                ),
                eq(tasks.assigneeType, "team")
              )
            )
            .groupBy(tasks.assigneeTeamId)
        : [];
    const byTeam = new Map(teamRows.map((r) => [r.teamId, r]));
    const teamStats = userTeams.map((team) => {
      const r = byTeam.get(team.id);
      return {
        teamId: team.id,
        teamName: team.name,
        totalTickets: Number(r?.total ?? 0),
        openTickets: r?.open ?? 0,
        inProgress: r?.inProgress ?? 0,
        onHold: r?.onHold ?? 0,
        resolved: r?.resolved ?? 0,
        closed: r?.closed ?? 0,
        highPriority: r?.highPriority ?? 0,
        urgent: r?.urgent ?? 0,
      };
    });

    return {
      personal: {
        assignedToMe: assignedCount,
        createdByMe: createdCount,
        resolutionRate,
        avgResolutionTime,
      },
      team: teamStats.length > 0 ? teamStats : undefined,
    };
  }

  async getManagerStats(userId: string): Promise<{
    totalTickets: number;
    personal: { assignedToMe: number; createdByMe: number };
    department: Array<{
      departmentId: number;
      departmentName: string;
      totalTickets: number;
      openTickets: number;
      inProgress: number;
      onHold: number;
      resolved: number;
      closed: number;
      highPriority: number;
      urgent: number;
      avgResolutionTime: number;
    }>;
    priorityDistribution: {
      urgent: number;
      high: number;
      medium: number;
      low: number;
    };
    categoryBreakdown: Array<{
      category: string;
      count: number;
      percentage: number;
    }>;
    teamPerformance: Array<{
      teamId: number;
      teamName: string;
      totalTickets: number;
      resolutionRate: number;
      avgResolutionTime: number;
      members: Array<{
        userId: string;
        name: string;
        assigned: number;
        resolved: number;
        resolutionRate: number;
        avgResolutionTime: number;
      }>;
    }>;
  }> {
    // Departments this manager runs, and their teams. The counting below is done by Postgres:
    // one grouped query per question, not one row load or one query per team and member.
    const managerDepartments = await db
      .select()
      .from(departments)
      .where(
        and(
          eq(departments.managerId as any, userId),
          eq(departments.isActive, true)
        )
      )
      .orderBy(asc(departments.id));
    const deptIds = managerDepartments.map((d) => d.id);

    const deptTeams =
      deptIds.length > 0
        ? await db
            .select({ id: teams.id, name: teams.name, departmentId: teams.departmentId })
            .from(teams)
            .where(inArray(teams.departmentId, deptIds))
            .orderBy(asc(teams.id))
        : [];
    const teamIds = deptTeams.map((t) => t.id);

    // R45: `totalTickets`, `priorityDistribution`, `categoryBreakdown` and `personal` use the scope
    // GET /api/stats gives this manager (ticketVisibilityWhere: created, assigned, queued, teammates).
    // The `department` and `teamPerformance` blocks below are deliberately TEAM-QUEUE based: a
    // department's tickets are the ones queued to one of its teams.
    const managerScope = ticketVisibilityWhere({ id: userId, role: "manager" });
    const inDeptTeams: SQL =
      teamIds.length > 0
        ? (and(inArray(tasks.assigneeTeamId, teamIds), eq(tasks.assigneeType, "team")) as SQL)
        : sql`FALSE`;
    const isDone = sql`${tasks.status} IN ('resolved', 'closed')`;
    const hoursToResolve = sql`EXTRACT(EPOCH FROM (COALESCE(${tasks.resolvedAt}, ${tasks.closedAt}) - ${tasks.createdAt})) / 3600`;
    const avgHours = sql<number | null>`AVG(${hoursToResolve}) FILTER (WHERE ${isDone})`;
    const countWhere = (cond: SQL) => sql<number>`count(*) FILTER (WHERE ${cond})`.mapWith(Number);

    // Department counters. highPriority is priority high only, the definition /api/stats uses.
    const deptRows =
      teamIds.length > 0
        ? await db
            .select({
              departmentId: teams.departmentId,
              total: count(),
              open: countWhere(sql`${tasks.status} = 'open'`),
              inProgress: countWhere(sql`${tasks.status} = 'in_progress'`),
              onHold: countWhere(sql`${tasks.status} = 'on_hold'`),
              resolved: countWhere(sql`${tasks.status} = 'resolved'`),
              closed: countWhere(sql`${tasks.status} = 'closed'`),
              highPriority: countWhere(sql`${tasks.priority} = 'high'`),
              urgent: countWhere(sql`${tasks.priority} = 'urgent' AND ${tasks.status} <> 'closed'`),
              avgTime: avgHours,
            })
            .from(tasks)
            .innerJoin(teams, eq(teams.id, tasks.assigneeTeamId))
            .where(inDeptTeams)
            .groupBy(teams.departmentId)
        : [];
    const deptById = new Map(deptRows.map((r) => [r.departmentId, r]));

    const departmentStats = managerDepartments.map((dept) => {
      const r = deptById.get(dept.id);
      return {
        departmentId: dept.id,
        departmentName: dept.name,
        totalTickets: Number(r?.total ?? 0),
        openTickets: r?.open ?? 0,
        inProgress: r?.inProgress ?? 0,
        onHold: r?.onHold ?? 0,
        resolved: r?.resolved ?? 0,
        closed: r?.closed ?? 0,
        highPriority: r?.highPriority ?? 0,
        urgent: r?.urgent ?? 0,
        avgResolutionTime: Number(r?.avgTime ?? 0),
      };
    });

    // Priority distribution across every ticket the manager can see (the /api/stats scope)
    const priorityResult = await db
      .select({ priority: tasks.priority, count: count() })
      .from(tasks)
      .where(managerScope)
      .groupBy(tasks.priority);

    const priorityDistribution = {
      urgent: 0,
      high: 0,
      medium: 0,
      low: 0,
    };

    for (const row of priorityResult) {
      const priority = row.priority?.toLowerCase() || "";
      const n = Number(row.count || 0);
      if (priority === "urgent") priorityDistribution.urgent = n;
      else if (priority === "high") priorityDistribution.high = n;
      else if (priority === "medium") priorityDistribution.medium = n;
      else if (priority === "low") priorityDistribution.low = n;
    }

    const [totals] = await db
      .select({
        total: count(),
        assignedToMe: countWhere(sql`${assignedToUserSql} AND ${tasks.assigneeId} = ${userId}`),
        createdByMe: countWhere(sql`${tasks.createdBy} = ${userId}`),
      })
      .from(tasks)
      .where(managerScope);

    // Category breakdown (same scope)
    const categoryResult = await db
      .select({ category: tasks.category, count: count() })
      .from(tasks)
      .where(managerScope)
      .groupBy(tasks.category);

    const totalCategoryTickets = categoryResult.reduce(
      (sum, row) => sum + Number(row.count || 0),
      0
    );

    const categoryBreakdown = categoryResult.map((row) => ({
      category: row.category || "unknown",
      count: Number(row.count || 0),
      percentage:
        totalCategoryTickets > 0
          ? (Number(row.count || 0) / totalCategoryTickets) * 100
          : 0,
    }));

    // Team performance: ticket counters per team, then each member's assigned and resolved.
    const teamRows =
      teamIds.length > 0
        ? await db
            .select({
              teamId: tasks.assigneeTeamId,
              total: count(),
              done: countWhere(isDone),
              avgTime: avgHours,
            })
            .from(tasks)
            .where(inDeptTeams)
            .groupBy(tasks.assigneeTeamId)
        : [];
    const teamById = new Map(teamRows.map((r) => [r.teamId, r]));

    const memberList =
      teamIds.length > 0
        ? await db
            .select({ teamId: teamMembers.teamId, user: publicUserColumns })
            .from(teamMembers)
            .innerJoin(users, eq(teamMembers.userId, users.id))
            .where(and(inArray(teamMembers.teamId, teamIds), excludeSystemAccounts()))
            .orderBy(asc(teamMembers.id))
        : [];
    const memberIds = Array.from(new Set(memberList.map((m) => m.user.id)));
    const memberRows =
      memberIds.length > 0
        ? await db
            .select({
              userId: tasks.assigneeId,
              assigned: count(),
              resolved: countWhere(isDone),
              avgTime: avgHours,
            })
            .from(tasks)
            .where(and(inArray(tasks.assigneeId, memberIds), assignedToUserSql))
            .groupBy(tasks.assigneeId)
        : [];
    const memberById = new Map(memberRows.map((r) => [r.userId, r]));

    const teamPerformance = deptTeams.map((team) => {
      const r = teamById.get(team.id);
      const totalTickets = Number(r?.total ?? 0);
      const resolvedTickets = r?.done ?? 0;
      return {
        teamId: team.id,
        teamName: team.name,
        totalTickets,
        resolutionRate: totalTickets > 0 ? resolvedTickets / totalTickets : 0,
        avgResolutionTime: Number(r?.avgTime ?? 0),
        members: memberList
          .filter((m) => m.teamId === team.id)
          .map((m) => {
            const mr = memberById.get(m.user.id);
            const assigned = Number(mr?.assigned ?? 0);
            const resolved = mr?.resolved ?? 0;
            return {
              userId: m.user.id,
              name: displayNameOf(m.user),
              assigned,
              resolved,
              resolutionRate: assigned > 0 ? resolved / assigned : 0,
              avgResolutionTime: Number(mr?.avgTime ?? 0),
            };
          }),
      };
    });

    return {
      totalTickets: Number(totals?.total ?? 0),
      personal: {
        assignedToMe: totals?.assignedToMe ?? 0,
        createdByMe: totals?.createdByMe ?? 0,
      },
      department: departmentStats,
      priorityDistribution,
      categoryBreakdown,
      teamPerformance,
    };
  }

  async getS3UsageStats(): Promise<{
    totalStorage: number;
    totalFiles: number;
    dailyUsage: Array<{ date: string; storage: number; files: number }>;
    monthlyUsage: Array<{ month: string; storage: number; files: number }>;
    recentUploads: Array<{
      fileName: string;
      fileSize: number;
      uploadedAt: string;
      taskId: number;
    }>;
  }> {
    // Total storage and file count
    const [totalStats] = await db
      .select({
        totalStorage: sql<number>`COALESCE(SUM(${taskAttachments.fileSize}), 0)`,
        totalFiles: count(),
      })
      .from(taskAttachments);

    const totalStorage = Number(totalStats?.totalStorage || 0);
    const totalFiles = Number(totalStats?.totalFiles || 0);

    // Daily usage trends (last 30 days)
    const dailyUsageResult = await db
      .select({
        date: sql<string>`DATE(${taskAttachments.createdAt})::text`,
        storage: sql<number>`COALESCE(SUM(${taskAttachments.fileSize}), 0)`,
        files: count(),
      })
      .from(taskAttachments)
      .where(sql`${taskAttachments.createdAt} >= NOW() - INTERVAL '30 days'`)
      .groupBy(sql`DATE(${taskAttachments.createdAt})`)
      .orderBy(sql`DATE(${taskAttachments.createdAt}) ASC`);

    const dailyUsage = dailyUsageResult.map((row) => ({
      date: row.date,
      storage: Number(row.storage || 0),
      files: Number(row.files || 0),
    }));

    // Monthly usage trends (last 12 months)
    const monthlyUsageResult = await db
      .select({
        month: sql<string>`TO_CHAR(${taskAttachments.createdAt}, 'YYYY-MM')`,
        storage: sql<number>`COALESCE(SUM(${taskAttachments.fileSize}), 0)`,
        files: count(),
      })
      .from(taskAttachments)
      .where(sql`${taskAttachments.createdAt} >= NOW() - INTERVAL '12 months'`)
      .groupBy(sql`TO_CHAR(${taskAttachments.createdAt}, 'YYYY-MM')`)
      .orderBy(sql`TO_CHAR(${taskAttachments.createdAt}, 'YYYY-MM') ASC`);

    const monthlyUsage = monthlyUsageResult.map((row) => ({
      month: row.month,
      storage: Number(row.storage || 0),
      files: Number(row.files || 0),
    }));

    // Recent uploads (last 20)
    const recentUploadsResult = await db
      .select({
        fileName: taskAttachments.fileName,
        fileSize: taskAttachments.fileSize,
        uploadedAt: taskAttachments.createdAt,
        taskId: taskAttachments.taskId,
      })
      .from(taskAttachments)
      .orderBy(desc(taskAttachments.createdAt))
      .limit(20);

    const recentUploads = recentUploadsResult.map((row) => ({
      fileName: row.fileName,
      fileSize: row.fileSize,
      uploadedAt: row.uploadedAt?.toISOString() || new Date().toISOString(),
      taskId: row.taskId,
    }));

    return {
      totalStorage,
      totalFiles,
      dailyUsage,
      monthlyUsage,
      recentUploads,
    };
  }
}

export const storage = new DatabaseStorage();
