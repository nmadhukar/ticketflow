/**
 * TicketFlow Database Schema Definition
 *
 * This module defines the complete database schema using Drizzle ORM with PostgreSQL.
 *
 * The schema includes:
 * - User management with authentication and roles
 * - Ticket/task management with full workflow support
 * - Team collaboration and department organization
 * - AI-powered features (auto-responses, knowledge base)
 * - Administrative features (settings, API keys, templates)
 * - Security features (audit trails, session management)
 * - Integration support (Microsoft Teams, email notifications)
 *
 * Key Design Principles:
 * - Strong typing with TypeScript integration
 * - Referential integrity with foreign key constraints
 * - Audit trails for all critical operations
 * - Flexible role-based access control
 * - Optimized indexes for performance
 * - Support for future extensibility
 *
 * Table Relationships:
 * - Users belong to departments and teams
 * - Tasks can be assigned to users or teams
 * - Comments and attachments link to specific tasks
 * - History tracks all changes with user attribution
 * - AI features store analysis and responses
 * - Settings control system behavior and configuration
 */

import {
  pgTable,
  text,
  varchar,
  timestamp,
  jsonb,
  index,
  serial,
  integer,
  boolean,
  decimal,
  unique,
  uniqueIndex,
  primaryKey,
  check,
  uuid,
  bigserial,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { relations, sql } from "drizzle-orm";

// Session storage table for Replit Auth
export const sessions = pgTable(
  "sessions",
  {
    sid: varchar("sid").primaryKey(),
    sess: jsonb("sess").notNull(),
    expire: timestamp("expire").notNull(),
  },
  (table) => [index("IDX_session_expire").on(table.expire)]
);

// User storage table
export const users = pgTable("users", {
  id: varchar("id").primaryKey().notNull(),
  email: varchar("email").unique(),
  password: varchar("password"), // hashed password
  firstName: varchar("first_name"),
  lastName: varchar("last_name"),
  profileImageUrl: varchar("profile_image_url"),
  role: varchar("role", { length: 50 }).notNull().default("customer"), // admin, manager, agent, customer (legacy "user" means agent)
  phone: varchar("phone", { length: 50 }),
  // NOT NULL (migration 0020): a NULL here used to read as "inactive" in every check, a row
  // that silently could not sign in.
  isActive: boolean("is_active").notNull().default(true),
  isApproved: boolean("is_approved").default(false), // Admin must approve before login
  passwordResetToken: varchar("password_reset_token"),
  passwordResetExpires: timestamp("password_reset_expires"),
  // Login lockout (server/services/auth/lockout.ts). Never sent to clients.
  failedLoginAttempts: integer("failed_login_attempts").notNull().default(0),
  lockedUntil: timestamp("locked_until"),
  // R53: when the last failed attempt was claimed; the counter restarts once the lockout window passes.
  lastFailedLoginAt: timestamp("last_failed_login_at"),
  // Set by an admin reset; cleared when the user sets their own password.
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  // Sessions that authenticated before this instant are refused (server/services/auth).
  // Never sent to clients.
  passwordChangedAt: timestamp("password_changed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// User preferences table
export const userPreferences = pgTable("user_preferences", {
  userId: varchar("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" })
    .notNull(),
  // Display Preferences
  theme: varchar("theme", { length: 20 }).default("light"), // light, dark, system
  language: varchar("language", { length: 10 }).default("en"), // en, es, fr, de, zh
  timezone: varchar("timezone", { length: 100 }).default("UTC"), // IANA format
  dateFormat: varchar("date_format", { length: 20 }).default("MM/DD/YYYY"),
  // Notification Preferences
  emailNotifications: boolean("email_notifications").default(true),
  pushNotifications: boolean("push_notifications").default(false),
  taskUpdates: boolean("task_updates").default(true),
  teamUpdates: boolean("team_updates").default(true),
  mentions: boolean("mentions").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Departments table
export const departments = pgTable("departments", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull().unique(),
  description: text("description"),
  managerId: varchar("manager_id"),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Teams table
export const teams = pgTable("teams", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  departmentId: integer("department_id")
    .references(() => departments.id)
    .notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  createdBy: varchar("created_by").references(() => users.id),
});

// Team members junction table
export const teamMembers = pgTable("team_members", {
  id: serial("id").primaryKey(),
  teamId: integer("team_id")
    .references(() => teams.id)
    .notNull(),
  userId: varchar("user_id")
    .references(() => users.id)
    .notNull(),
  role: varchar("role", { length: 50 }).default("member"), // admin, member (deprecated - will be removed)
  joinedAt: timestamp("joined_at").defaultNow(),
});

// Team admins table
export const teamAdmins = pgTable(
  "team_admins",
  {
    id: serial("id").primaryKey(),
    teamId: integer("team_id")
      .references(() => teams.id, { onDelete: "cascade" })
      .notNull(),
    userId: varchar("user_id")
      .references(() => users.id, { onDelete: "cascade" })
      .notNull(),
    grantedBy: varchar("granted_by")
      .references(() => users.id, { onDelete: "restrict" })
      .notNull(),
    grantedAt: timestamp("granted_at").defaultNow(),
    permissions: text("permissions").array(), // Optional: for future extensibility
  },
  (table) => [
    // R50 note: three other tables used `.array().default([])`. drizzle-kit 0.30 reads an empty
    // array default back from Postgres as '{""}' (its introspection splits "" into one empty
    // element), so no declaration of `'{}'` can ever compare equal and every push re-issued
    // SET DEFAULT. Those columns (api_keys.permissions, email_templates.variables,
    // teams_integration_settings.notification_types) therefore have no database default; drizzle
    // inserts still write [] through $defaultFn, and every reader already treats NULL as empty.
    // R50: columns in TABLE order (team_id, user_id). drizzle-kit push reads a unique
    // constraint's columns back in table order, so declaring (user_id, team_id) made every
    // push drop and re-add it. Uniqueness is the same either way.
    unique("unique_team_admin").on(table.teamId, table.userId),
    index("idx_team_admins_team_user").on(table.teamId, table.userId),
    index("idx_team_admins_user").on(table.userId),
    index("idx_team_admins_team").on(table.teamId),
  ]
);

// Team task assignments table
export const teamTaskAssignments = pgTable(
  "team_task_assignments",
  {
    id: serial("id").primaryKey(),
    taskId: integer("task_id")
      .references(() => tasks.id, { onDelete: "cascade" })
      .notNull(),
    teamId: integer("team_id")
      .references(() => teams.id, { onDelete: "cascade" })
      .notNull(),
    assignedUserId: varchar("assigned_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    assignedBy: varchar("assigned_by")
      .references(() => users.id, { onDelete: "set null" })
      .notNull(),
    assignedAt: timestamp("assigned_at").defaultNow(),
    status: varchar("status", { length: 20 }).default("active").notNull(), // 'active', 'completed', 'reassigned', 'cancelled'
    completedAt: timestamp("completed_at"),
    notes: text("notes"),
    priority: varchar("priority", { length: 20 }),
  },
  (table) => [
    index("idx_team_task_assignments_task").on(table.taskId),
    index("idx_team_task_assignments_user").on(table.assignedUserId),
    index("idx_team_task_assignments_team").on(table.teamId),
    index("idx_team_task_assignments_task_status").on(
      table.taskId,
      table.status
    ),
    index("idx_team_task_assignments_team_user").on(
      table.teamId,
      table.assignedUserId
    ),
  ]
);

// Per-prefix, per-year ticket number counter. getNextTicketNumber increments the
// row under a row lock (and seeds it from the numeric max when absent), so two
// concurrent creates never get the same number.
export const ticketNumberCounters = pgTable(
  "ticket_number_counters",
  {
    prefix: varchar("prefix", { length: 20 }).notNull(),
    year: integer("year").notNull(),
    lastNumber: integer("last_number").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.prefix, table.year] })]
);

// SNS MessageIds already handled by POST /api/email/inbound. SNS delivers at least once,
// so the endpoint claims the id first (INSERT ... ON CONFLICT DO NOTHING); a duplicate
// delivery finds the row and does nothing. See migrations/0018_sns_message_dedupe.sql.
export const snsMessageDedupe = pgTable("sns_message_dedupe", {
  messageId: varchar("message_id", { length: 200 }).primaryKey(),
  // 'processing' (claimed, may be re-claimed after 10 minutes) or 'done' (final). Migration 0019.
  status: varchar("status", { length: 20 }).notNull().default("done"),
  // When the current claim was taken.
  receivedAt: timestamp("received_at").defaultNow().notNull(),
});

// Tasks table
export const tasks = pgTable("tasks", {
  id: serial("id").primaryKey(),
  ticketNumber: varchar("ticket_number", { length: 20 }).unique().notNull(), // e.g., TKT-2024-0001
  title: varchar("title", { length: 255 }).notNull(),
  description: text("description"),
  category: varchar("category", { length: 50 }).notNull(), // bug, feature, support, enhancement, incident, request
  status: varchar("status", { length: 50 }).notNull().default("open"), // open, in_progress, resolved, closed, on_hold
  priority: varchar("priority", { length: 20 }).notNull().default("medium"), // low, medium, high, urgent
  severity: varchar("severity", { length: 20 }).default("normal"), // minor, normal, major, critical
  notes: text("notes"), // Progress notes and updates
  assigneeId: varchar("assignee_id").references(() => users.id),
  assigneeType: varchar("assignee_type", { length: 20 }).default("user"), // user, team
  assigneeTeamId: integer("assignee_team_id").references(() => teams.id),
  // A customer's SUGGESTED owner on create (the copilot's routeId). Kept beside the assignment
  // so routing can see what they asked for while still deciding the final team itself.
  suggestedTeamId: integer("suggested_team_id").references(() => teams.id),
  // Duplicate detection (server/services/tickets/duplicateDetector.ts): when a customer reports the
  // same problem twice, the newer ticket points at the ticket that tracks it. Both are set together,
  // and parentTicketId only ever names another ticket of the SAME creator.
  parentTicketId: integer("parent_ticket_id"),
  duplicateOf: varchar("duplicate_of", { length: 20 }), // the parent's ticket number, for the UI
  createdBy: varchar("created_by")
    .references(() => users.id)
    .notNull(),
  dueDate: timestamp("due_date"),
  resolvedAt: timestamp("resolved_at"),
  closedAt: timestamp("closed_at"),
  estimatedHours: integer("estimated_hours"),
  actualHours: integer("actual_hours"),
  tags: text("tags").array(), // Array of tags for better categorization
  // SLA clocks (0038). Written by server/services/sla/slaService.ts only; null until a policy applies.
  slaPolicyId: integer("sla_policy_id").references(() => slaPolicies.id),
  slaFirstResponseDueAt: timestamp("sla_first_response_due_at"),
  slaResolutionDueAt: timestamp("sla_resolution_due_at"),
  slaFirstResponseAt: timestamp("sla_first_response_at"),
  slaBreachedAt: timestamp("sla_breached_at"),
  slaEscalatedAt: timestamp("sla_escalated_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  // Declared here so drizzle-kit push agrees with migration 0037; otherwise push drops them.
  index("tasks_parent_ticket_id_idx").on(table.parentTicketId),
  index("tasks_created_by_status_idx").on(table.createdBy, table.status),
]);

// Task comments/notes
export const taskComments = pgTable("task_comments", {
  id: serial("id").primaryKey(),
  taskId: integer("task_id")
    .references(() => tasks.id)
    .notNull(),
  userId: varchar("user_id")
    .references(() => users.id)
    .notNull(),
  content: text("content").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

// Task history for audit trail
export const taskHistory = pgTable("task_history", {
  id: serial("id").primaryKey(),
  taskId: integer("task_id")
    .references(() => tasks.id)
    .notNull(),
  userId: varchar("user_id")
    .references(() => users.id)
    .notNull(),
  action: varchar("action", { length: 50 }).notNull(), // created, updated, assigned, status_changed, etc.
  oldValue: text("old_value"),
  newValue: text("new_value"),
  field: varchar("field", { length: 50 }), // status, assignee, priority, etc.
  createdAt: timestamp("created_at").defaultNow(),
});

// File attachments for tasks
export const taskAttachments = pgTable("task_attachments", {
  id: serial("id").primaryKey(),
  taskId: integer("task_id")
    .references(() => tasks.id)
    .notNull(),
  userId: varchar("user_id")
    .references(() => users.id)
    .notNull(),
  fileName: varchar("file_name", { length: 255 }).notNull(),
  fileSize: integer("file_size").notNull(), // in bytes
  fileType: varchar("file_type", { length: 100 }).notNull(),
  fileUrl: text("file_url").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

// Company settings (for branding)
export const companySettings = pgTable("company_settings", {
  id: serial("id").primaryKey(),
  companyName: varchar("company_name", { length: 255 })
    .notNull()
    .default("TicketFlow"),
  logoUrl: text("logo_url"),
  primaryColor: varchar("primary_color", { length: 7 }).default("#3b82f6"), // hex color
  ticketPrefix: varchar("ticket_prefix", { length: 10 })
    .notNull()
    .default("TKT"), // Configurable ticket prefix
  defaultTicketPriority: varchar("default_ticket_priority", { length: 20 })
    .notNull()
    .default("medium"), // low, medium, high, urgent
  autoCloseDays: integer("auto_close_days").default(7), // Days after resolved to auto-close (null = disabled)
  timezone: varchar("timezone", { length: 50 }).default("UTC"), // Company timezone (e.g., 'America/New_York', 'Europe/London')
  dateFormat: varchar("date_format", { length: 20 }).default("YYYY-MM-DD"), // Date display format
  timeFormat: varchar("time_format", { length: 10 }).default("24h"), // '12h' or '24h'
  maxFileUploadSize: integer("max_file_upload_size").default(10), // Maximum file upload size in MB
  maintenanceMode: boolean("maintenance_mode").default(false), // System maintenance flag
  updatedBy: varchar("updated_by").references(() => users.id),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// API keys for third-party integrations
export const apiKeys = pgTable(
  "api_keys",
  {
    id: serial("id").primaryKey(),
    userId: varchar("user_id")
      .references(() => users.id)
      .notNull(),
    name: varchar("name", { length: 255 }).notNull(),
    keyHash: varchar("key_hash", { length: 255 }).notNull(), // "sha256:" + hex of the key; never the key
    keyPrefix: varchar("key_prefix", { length: 10 }).notNull(), // first few chars for identification
    permissions: text("permissions").array().$defaultFn(() => []), // array of permission strings; R50: no DB default (see note at teamAdmins)
    lastUsedAt: timestamp("last_used_at"),
    expiresAt: timestamp("expires_at"),
    isActive: boolean("is_active").default(true),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (table) => [
    // drizzle-kit push ignores a changed `where`: changing the predicate needs a NEW index name.
    // Partial on purpose: `drizzle-kit push` applies this to databases that still
    // hold legacy rows (key_hash = plaintext, possibly duplicated), and a full
    // unique index would fail on them. Legacy values never start with "sha256:".
    uniqueIndex("api_keys_key_hash_sha256_uniq")
      .on(table.keyHash)
      .where(sql`${table.keyHash} LIKE 'sha256:%'`),
  ]
);

// AWS Bedrock settings for AI features (consolidated - includes credentials, cost limits, and AI settings)
export const bedrockSettings = pgTable("bedrock_settings", {
  id: serial("id").primaryKey(),
  // AWS Bedrock credentials
  bedrockAccessKeyId: varchar("bedrock_access_key_id", { length: 255 }),
  bedrockSecretAccessKey: varchar("bedrock_secret_access_key", { length: 255 }), // encrypted
  bedrockRegion: varchar("bedrock_region", { length: 50 }).default("us-east-1"),
  bedrockModelId: varchar("bedrock_model_id", { length: 100 }).default(
    "amazon.titan-text-express-v1"
  ),
  // Cost Limits (from cost-limits.json)
  dailyLimitUsd: decimal("daily_limit_usd", {
    precision: 10,
    scale: 2,
  }).default("50.0"),
  monthlyLimitUsd: decimal("monthly_limit_usd", {
    precision: 10,
    scale: 2,
  }).default("100.0"),
  maxTokensPerRequest: integer("max_tokens_per_request").default(3000),
  // AI Settings - Auto-Response (from ai-settings.json)
  autoResponseEnabled: boolean("auto_response_enabled").default(true),
  confidenceThreshold: decimal("confidence_threshold", {
    precision: 3,
    scale: 2,
  }).default("0.7"),
  maxResponseLength: integer("max_response_length").default(1000),
  responseTimeout: integer("response_timeout").default(30),
  // AI Settings - Knowledge Base (from ai-settings.json)
  autoLearnEnabled: boolean("auto_learn_enabled").default(true),
  minResolutionScore: decimal("min_resolution_score", {
    precision: 3,
    scale: 2,
  }).default("0.8"),
  articleApprovalRequired: boolean("article_approval_required").default(true),
  // AI Settings - Escalation (from ai-settings.json)
  complexityThreshold: integer("complexity_threshold").default(70),
  escalationEnabled: boolean("escalation_enabled").default(true),
  escalationTeamId: integer("escalation_team_id").references(() => teams.id),
  autoRoutingEnabled: boolean("auto_routing_enabled").default(false),
  // AI Settings - Model Configuration (from ai-settings.json)
  temperature: decimal("temperature", { precision: 3, scale: 2 }).default(
    "0.3"
  ),
  maxTokens: integer("max_tokens").default(2000),
  maxRequestsPerMinute: integer("max_requests_per_minute").default(20),
  // Configuration metadata
  isActive: boolean("is_active").default(true),
  updatedBy: varchar("updated_by").references(() => users.id),
  updatedAt: timestamp("updated_at").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
});

// Provider-neutral AI configuration. A fixed row protects model selection from legacy settings.
export const aiSettings = pgTable("ai_settings", {
  id: integer("id").primaryKey().default(1),
  modelId: varchar("model_id", { length: 255 }).notNull().default("deepseek/deepseek-v4-pro"),
  autoResponseEnabled: boolean("auto_response_enabled").default(true),
  confidenceThreshold: decimal("confidence_threshold", { precision: 3, scale: 2 }).default("0.7"),
  maxResponseLength: integer("max_response_length").default(1000),
  responseTimeout: integer("response_timeout").default(30),
  autoLearnEnabled: boolean("auto_learn_enabled").default(true),
  minResolutionScore: decimal("min_resolution_score", { precision: 3, scale: 2 }).default("0.8"),
  articleApprovalRequired: boolean("article_approval_required").default(true),
  complexityThreshold: integer("complexity_threshold").default(70),
  escalationEnabled: boolean("escalation_enabled").default(true),
  escalationTeamId: integer("escalation_team_id").references(() => teams.id),
  autoRoutingEnabled: boolean("auto_routing_enabled").default(false),
  temperature: decimal("temperature", { precision: 3, scale: 2 }).default("0.3"),
  maxTokens: integer("max_tokens").default(2000),
  dailyLimitUsd: decimal("daily_limit_usd", { precision: 10, scale: 2 }).default("50.0"),
  monthlyLimitUsd: decimal("monthly_limit_usd", { precision: 10, scale: 2 }).default("100.0"),
  maxTokensPerRequest: integer("max_tokens_per_request").default(3000),
  maxRequestsPerMinute: integer("max_requests_per_minute").default(20),
  isActive: boolean("is_active").default(true),
  updatedBy: varchar("updated_by").references(() => users.id),
  updatedAt: timestamp("updated_at").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [check("ai_settings_singleton_id", sql`${table.id} = 1`)]);

// Multi-provider email configuration
export const emailProviders = pgTable("email_providers", {
  id: serial("id").primaryKey(),
  // one active provider at a time
  provider: varchar("provider", { length: 20 }) // mailtrap | aws-ses | smtp | mailgun | sendgrid | custom
    .notNull()
    .default("mailtrap"),
  fromEmail: varchar("from_email", { length: 255 }).notNull(),
  fromName: varchar("from_name", { length: 255 })
    .notNull()
    .default("TicketFlow"),
  metadata: jsonb("metadata")
    .$type<Record<string, any>>()
    .notNull()
    .default({}),
  isActive: boolean("is_active").notNull().default(true),
  updatedBy: varchar("updated_by").references(() => users.id),
  updatedAt: timestamp("updated_at").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
});

// Email templates
export const emailTemplates = pgTable("email_templates", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull().unique(), // ticket_created, ticket_updated, etc.
  subject: varchar("subject", { length: 255 }).notNull(),
  body: text("body").notNull(), // HTML template with variables
  variables: text("variables").array().$defaultFn(() => []), // available template variables
  isActive: boolean("is_active").default(true),
  updatedBy: varchar("updated_by").references(() => users.id),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Relations
export const usersRelations = relations(users, ({ many }) => ({
  createdTasks: many(tasks, { relationName: "taskCreator" }),
  assignedTasks: many(tasks, { relationName: "taskAssignee" }),
  teamMemberships: many(teamMembers),
  teamAdmins: many(teamAdmins, { relationName: "teamAdminUser" }),
  teamAdminGrantedBy: many(teamAdmins, { relationName: "teamAdminGrantedBy" }),
  comments: many(taskComments),
  history: many(taskHistory),
  attachments: many(taskAttachments),
  apiKeys: many(apiKeys),
  assignedTaskAssignments: many(teamTaskAssignments, {
    relationName: "assignedUser",
  }),
  assignedByTaskAssignments: many(teamTaskAssignments, {
    relationName: "assignedByUser",
  }),
}));

export const teamsRelations = relations(teams, ({ one, many }) => ({
  creator: one(users, {
    fields: [teams.createdBy],
    references: [users.id],
  }),
  department: one(departments, {
    fields: [teams.departmentId],
    references: [departments.id],
  }),
  members: many(teamMembers),
  admins: many(teamAdmins),
  assignedTasks: many(tasks, { relationName: "teamAssignedTasks" }),
  taskAssignments: many(teamTaskAssignments),
}));

export const teamMembersRelations = relations(teamMembers, ({ one }) => ({
  team: one(teams, {
    fields: [teamMembers.teamId],
    references: [teams.id],
  }),
  user: one(users, {
    fields: [teamMembers.userId],
    references: [users.id],
  }),
}));

export const teamAdminsRelations = relations(teamAdmins, ({ one }) => ({
  team: one(teams, {
    fields: [teamAdmins.teamId],
    references: [teams.id],
  }),
  user: one(users, {
    fields: [teamAdmins.userId],
    references: [users.id],
    relationName: "teamAdminUser",
  }),
  grantedByUser: one(users, {
    fields: [teamAdmins.grantedBy],
    references: [users.id],
    relationName: "teamAdminGrantedBy",
  }),
}));

export const teamTaskAssignmentsRelations = relations(
  teamTaskAssignments,
  ({ one }) => ({
    task: one(tasks, {
      fields: [teamTaskAssignments.taskId],
      references: [tasks.id],
    }),
    team: one(teams, {
      fields: [teamTaskAssignments.teamId],
      references: [teams.id],
    }),
    assignedUser: one(users, {
      fields: [teamTaskAssignments.assignedUserId],
      references: [users.id],
      relationName: "assignedUser",
    }),
    assignedByUser: one(users, {
      fields: [teamTaskAssignments.assignedBy],
      references: [users.id],
      relationName: "assignedByUser",
    }),
  })
);

export const tasksRelations = relations(tasks, ({ one, many }) => ({
  creator: one(users, {
    fields: [tasks.createdBy],
    references: [users.id],
    relationName: "taskCreator",
  }),
  assignee: one(users, {
    fields: [tasks.assigneeId],
    references: [users.id],
    relationName: "taskAssignee",
  }),
  assigneeTeam: one(teams, {
    fields: [tasks.assigneeTeamId],
    references: [teams.id],
    relationName: "teamAssignedTasks",
  }),
  comments: many(taskComments),
  history: many(taskHistory),
  attachments: many(taskAttachments),
  teamTaskAssignments: many(teamTaskAssignments),
}));

export const taskCommentsRelations = relations(taskComments, ({ one }) => ({
  task: one(tasks, {
    fields: [taskComments.taskId],
    references: [tasks.id],
  }),
  user: one(users, {
    fields: [taskComments.userId],
    references: [users.id],
  }),
}));

export const taskHistoryRelations = relations(taskHistory, ({ one }) => ({
  task: one(tasks, {
    fields: [taskHistory.taskId],
    references: [tasks.id],
  }),
  user: one(users, {
    fields: [taskHistory.userId],
    references: [users.id],
  }),
}));

export const taskAttachmentsRelations = relations(
  taskAttachments,
  ({ one }) => ({
    task: one(tasks, {
      fields: [taskAttachments.taskId],
      references: [tasks.id],
    }),
    user: one(users, {
      fields: [taskAttachments.userId],
      references: [users.id],
    }),
  })
);

export const apiKeysRelations = relations(apiKeys, ({ one }) => ({
  user: one(users, {
    fields: [apiKeys.userId],
    references: [users.id],
  }),
}));

// Zod schemas
export const insertTaskSchema = createInsertSchema(tasks)
  .omit({
    id: true,
    ticketNumber: true, // server-generated
    createdAt: true,
    updatedAt: true,
  })
  .extend({
    assigneeId: z.string().nullable().optional(),
    assigneeTeamId: z.number().nullable().optional(),
    // Enforced here and by the startup fixup, not by a column constraint:
    // production applies the schema before the fixup runs.
    assigneeType: z.enum(["user", "team"]).optional(),
    dueDate: z
      .string()
      .datetime()
      .nullable()
      .optional()
      .or(z.string().nullable().optional()),
  });

export const insertTeamSchema = createInsertSchema(teams).omit({
  id: true,
  createdAt: true,
});

export const insertTaskCommentSchema = createInsertSchema(taskComments).omit({
  id: true,
  createdAt: true,
});

export const insertTeamMemberSchema = createInsertSchema(teamMembers).omit({
  id: true,
  joinedAt: true,
});

// Insert schemas for new tables
export const insertTaskAttachmentSchema = createInsertSchema(
  taskAttachments
).omit({
  id: true,
  createdAt: true,
});

export const insertCompanySettingsSchema = createInsertSchema(
  companySettings
).omit({
  id: true,
  updatedAt: true,
});

export const insertBedrockSettingsSchema = createInsertSchema(
  bedrockSettings
).omit({
  id: true,
  updatedAt: true,
  createdAt: true,
});

export const insertEmailProviderSchema = createInsertSchema(
  emailProviders
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertEmailTemplateSchema = createInsertSchema(
  emailTemplates
).omit({
  id: true,
  updatedAt: true,
});

// User insert schema
export const insertUserSchema = createInsertSchema(users).omit({
  createdAt: true,
  updatedAt: true,
  passwordResetToken: true,
  passwordResetExpires: true,
});

// Types
export type UpsertUser = typeof users.$inferInsert;
export type User = typeof users.$inferSelect;
export type InsertUser = z.infer<typeof insertUserSchema>;
export type UserPreferences = typeof userPreferences.$inferSelect;
export type InsertUserPreferences = typeof userPreferences.$inferInsert;
export type EmailProvider = typeof emailProviders.$inferSelect;
export type InsertEmailProvider = z.infer<typeof insertEmailProviderSchema>;

// Help documentation table
export const helpDocuments = pgTable("help_documents", {
  id: serial("id").primaryKey(),
  title: varchar("title").notNull(),
  filename: varchar("filename").notNull(),
  content: text("content").notNull(), // Extracted text content for search
  fileData: text("file_data").notNull(), // Base64 encoded file data
  // R90 (migration 0030): the uploaded file's text, for search and MCP reads. Null: no file,
  // an unsupported type or a file that did not parse. Server-written only.
  extractedText: text("extracted_text"),
  uploadedBy: varchar("uploaded_by").references(() => users.id),
  category: varchar("category"),
  tags: text("tags").array(),
  viewCount: integer("view_count").default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// AI Chat messages table
export const aiChatMessages = pgTable("ai_chat_messages", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id")
    .references(() => users.id)
    .notNull(),
  sessionId: varchar("session_id").notNull(), // Group messages by chat session
  role: varchar("role", { length: 20 }).notNull(), // 'user' or 'assistant'
  content: text("content").notNull(),
  relatedDocumentIds: integer("related_document_ids").array(), // IDs of help documents referenced
  createdAt: timestamp("created_at").defaultNow(),
});

// User invitations table
export const userInvitations = pgTable("user_invitations", {
  id: serial("id").primaryKey(),
  email: varchar("email").notNull(),
  firstName: varchar("first_name"),
  lastName: varchar("last_name"),
  role: varchar("role", { length: 50 }).notNull().default("agent"),
  department: varchar("department", { length: 100 }),
  departmentId: integer("department_id").references(() => departments.id),
  invitedBy: varchar("invited_by")
    .references(() => users.id)
    .notNull(),
  invitationToken: varchar("invitation_token").unique().notNull(),
  status: varchar("status", { length: 20 }).notNull().default("pending"), // pending, accepted, expired
  expiresAt: timestamp("expires_at").notNull(),
  acceptedAt: timestamp("accepted_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Microsoft Teams integration settings
export const teamsIntegrationSettings = pgTable("teams_integration_settings", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id")
    .references(() => users.id)
    .notNull()
    .unique(),
  enabled: boolean("enabled").default(false),
  teamId: varchar("team_id"),
  teamName: varchar("team_name"),
  channelId: varchar("channel_id"),
  channelName: varchar("channel_name"),
  webhookUrl: text("webhook_url"),
  notificationTypes: text("notification_types").array().$defaultFn(() => []), // ticket_created, ticket_updated, ticket_assigned, etc.
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// AI usage tracking (from bedrock-usage.json)
export const aiUsage = pgTable(
  "ai_usage",
  {
    id: serial("id").primaryKey(),
    timestamp: timestamp("timestamp").notNull().defaultNow(),
    modelId: varchar("model_id", { length: 255 }).notNull(),
    requestedModelId: varchar("requested_model_id", { length: 255 }),
    generationId: varchar("generation_id", { length: 255 }),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    estimatedCost: decimal("estimated_cost", {
      precision: 10,
      scale: 6,
    }).notNull(),
    verifiedCostUsd: decimal("verified_cost_usd", { precision: 10, scale: 6 }),
    billingStatus: varchar("billing_status", { length: 16 }).notNull().default("estimated"),
    operation: varchar("operation", { length: 100 }).notNull(),
    userId: varchar("user_id").references(() => users.id),
    ticketId: integer("ticket_id").references(() => tasks.id),
    createdAt: timestamp("created_at").defaultNow(),
    // In-app assistant runs only (migration 0033): links the run's cost to assistant_usage_events.
    assistantRunId: uuid("assistant_run_id"),
  },
  (table) => [
    index("idx_ai_usage_timestamp").on(table.timestamp),
    index("idx_ai_usage_operation").on(table.operation),
    index("idx_ai_usage_user_id").on(table.userId),
    index("idx_ai_usage_ticket_id").on(table.ticketId),
    index("idx_ai_usage_model_id").on(table.modelId),
    index("idx_ai_usage_assistant_run_id").on(table.assistantRunId),
    uniqueIndex("ai_usage_generation_id_uniq").on(table.generationId).where(sql`${table.generationId} IS NOT NULL`),
    check("ai_usage_billing_status_check", sql`${table.billingStatus} IN ('estimated', 'verified')`),
    index("idx_ai_usage_timestamp_operation").on(
      table.timestamp,
      table.operation
    ),
  ]
);

// FAQ cache for frequently asked questions
export const faqCache = pgTable("faq_cache", {
  id: serial("id").primaryKey(),
  questionHash: varchar("question_hash", { length: 64 }).notNull().unique(), // SHA-256 hash of normalized question
  originalQuestion: text("original_question").notNull(),
  normalizedQuestion: text("normalized_question").notNull(),
  answer: text("answer").notNull(),
  hitCount: integer("hit_count").notNull().default(1),
  lastUsed: timestamp("last_used").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
});

// Company Policy Documents table
export const companyPolicies = pgTable("company_policies", {
  id: serial("id").primaryKey(),
  title: varchar("title", { length: 255 }).notNull(),
  description: text("description"),
  content: text("content"), // Extracted text content for search (nullable for binary files)
  fileData: text("file_data").notNull(), // Base64 encoded file data
  // R90 (migration 0030): the uploaded file's text, as help_documents.extracted_text.
  extractedText: text("extracted_text"),
  fileName: varchar("file_name", { length: 255 }).notNull(),
  fileSize: integer("file_size").notNull(),
  mimeType: varchar("mime_type", { length: 100 }).notNull(),
  uploadedBy: varchar("uploaded_by")
    .notNull()
    .references(() => users.id),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export type HelpDocument = typeof helpDocuments.$inferSelect;
export type InsertHelpDocument = typeof helpDocuments.$inferInsert;
export type AiChatMessage = typeof aiChatMessages.$inferSelect;
export type InsertAiChatMessage = typeof aiChatMessages.$inferInsert;
export type Task = typeof tasks.$inferSelect;
export type InsertTask = z.infer<typeof insertTaskSchema>;
export type Team = typeof teams.$inferSelect;
export type InsertTeam = z.infer<typeof insertTeamSchema>;
export type TaskComment = typeof taskComments.$inferSelect;
export type InsertTaskComment = z.infer<typeof insertTaskCommentSchema>;
export type TeamMember = typeof teamMembers.$inferSelect;
export type InsertTeamMember = z.infer<typeof insertTeamMemberSchema>;
export type TeamAdmin = typeof teamAdmins.$inferSelect;
export type InsertTeamAdmin = typeof teamAdmins.$inferInsert;
export type TeamTaskAssignment = typeof teamTaskAssignments.$inferSelect;
export type InsertTeamTaskAssignment = typeof teamTaskAssignments.$inferInsert;
export type TaskHistory = typeof taskHistory.$inferSelect;
export type TaskAttachment = typeof taskAttachments.$inferSelect;
export type InsertTaskAttachment = z.infer<typeof insertTaskAttachmentSchema>;
export type CompanySettings = typeof companySettings.$inferSelect;
export type InsertCompanySettings = z.infer<typeof insertCompanySettingsSchema>;
export type ApiKey = typeof apiKeys.$inferSelect;
// No zod insert schema on purpose: a key row is built by the server only
// (server/services/auth/apiKeys.ts), never parsed from a request body.
export type InsertApiKey = typeof apiKeys.$inferInsert;
export type BedrockSettings = typeof bedrockSettings.$inferSelect;
export type AISettings = typeof aiSettings.$inferSelect;
export type InsertBedrockSettings = z.infer<typeof insertBedrockSettingsSchema>;
export type EmailTemplate = typeof emailTemplates.$inferSelect;
export type InsertEmailTemplate = z.infer<typeof insertEmailTemplateSchema>;

// User Guides table
export const userGuides = pgTable("user_guides", {
  id: serial("id").primaryKey(),
  title: varchar("title", { length: 255 }).notNull(),
  description: text("description"),
  category: varchar("category", { length: 100 }).notNull(),
  type: varchar("type", { length: 50 }).notNull(), // 'scribehow', 'html', 'video'
  content: text("content").notNull(), // For HTML content or embed codes
  scribehowUrl: varchar("scribehow_url", { length: 500 }), // For Scribehow links
  videoUrl: varchar("video_url", { length: 500 }), // For video embeds
  tags: text("tags").array(), // For searchability
  isPublished: boolean("is_published").default(true),
  viewCount: integer("view_count").default(0),
  createdBy: varchar("created_by")
    .references(() => users.id)
    .notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// User Guide Categories table
export const userGuideCategories = pgTable("user_guide_categories", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull().unique(),
  description: text("description"),
  icon: varchar("icon", { length: 50 }), // Icon name for UI
  displayOrder: integer("display_order").default(0),
  createdAt: timestamp("created_at").defaultNow(),
});

// Create schemas
export const insertUserGuideSchema = createInsertSchema(userGuides).omit({
  id: true,
  viewCount: true,
  createdAt: true,
  updatedAt: true,
});

export const insertUserGuideCategorySchema = createInsertSchema(
  userGuideCategories
).omit({
  id: true,
  createdAt: true,
});

export type UserGuide = typeof userGuides.$inferSelect;
export type InsertUserGuide = z.infer<typeof insertUserGuideSchema>;
export type UserGuideCategory = typeof userGuideCategories.$inferSelect;
export type InsertUserGuideCategory = z.infer<
  typeof insertUserGuideCategorySchema
>;

// Department schemas and types
export const insertDepartmentSchema = createInsertSchema(departments).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type Department = typeof departments.$inferSelect;
export type InsertDepartment = z.infer<typeof insertDepartmentSchema>;

// User invitation schemas and types
export const insertUserInvitationSchema = createInsertSchema(userInvitations)
  .omit({
    id: true,
    invitationToken: true,
    acceptedAt: true,
    createdAt: true,
    // R43: the department does nothing; zod strips it from a body that carries it.
    department: true,
    departmentId: true,
  })
  .extend({
    expiresAt: z.string().datetime(),
  });

export type UserInvitation = typeof userInvitations.$inferSelect;
export type InsertUserInvitation = z.infer<typeof insertUserInvitationSchema>;

// Teams integration schemas and types
export const insertTeamsIntegrationSettingsSchema = createInsertSchema(
  teamsIntegrationSettings
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type TeamsIntegrationSettings =
  typeof teamsIntegrationSettings.$inferSelect;
export type InsertTeamsIntegrationSettings = z.infer<
  typeof insertTeamsIntegrationSettingsSchema
>;

// SSO Configuration table for storing Microsoft 365 SSO settings
export const ssoConfiguration = pgTable("sso_configuration", {
  id: serial("id").primaryKey(),
  clientId: varchar("client_id"),
  clientSecret: varchar("client_secret"),
  tenantId: varchar("tenant_id"),
  updatedBy: varchar("updated_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// SSO configuration schemas and types
export const insertSsoConfigurationSchema = createInsertSchema(
  ssoConfiguration
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type SsoConfiguration = typeof ssoConfiguration.$inferSelect;
export type InsertSsoConfiguration = z.infer<
  typeof insertSsoConfigurationSchema
>;

// AI usage schemas and types
export const insertAIUsageSchema = createInsertSchema(aiUsage).omit({
  id: true,
  createdAt: true,
});
export type AIUsage = typeof aiUsage.$inferSelect;
export type InsertAIUsage = z.infer<typeof insertAIUsageSchema>;

// FAQ cache schemas and types
export const insertFaqCacheSchema = createInsertSchema(faqCache).omit({
  id: true,
  createdAt: true,
  lastUsed: true,
  hitCount: true,
});

export type FaqCache = typeof faqCache.$inferSelect;
export type InsertFaqCache = z.infer<typeof insertFaqCacheSchema>;

// Company Policy schemas and types
export const insertCompanyPolicySchema = createInsertSchema(
  companyPolicies
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertCompanyPolicy = z.infer<typeof insertCompanyPolicySchema>;
export type CompanyPolicy = typeof companyPolicies.$inferSelect;

// AI Auto-response system tables for smart helpdesk
export const ticketAutoResponses = pgTable("ticket_auto_responses", {
  id: serial("id").primaryKey(),
  ticketId: integer("ticket_id")
    .references(() => tasks.id)
    .notNull(),
  aiResponse: text("ai_response").notNull(),
  confidenceScore: decimal("confidence_score", {
    precision: 3,
    scale: 2,
  }).notNull(),
  wasHelpful: boolean("was_helpful"),
  wasApplied: boolean("was_applied").default(false),
  // R48: when the draft was applied (0021). NULL for a draft never applied and for a row applied
  // before the column existed.
  appliedAt: timestamp("applied_at"),
  respondedBy: varchar("responded_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
});

// Knowledge articles from resolved tickets
export const knowledgeArticles = pgTable("knowledge_articles", {
  id: serial("id").primaryKey(),
  title: varchar("title", { length: 255 }).notNull(),
  content: text("content").notNull(),
  summary: text("summary"),
  sourceTicketIds: integer("source_ticket_ids").array(),
  category: varchar("category", { length: 100 }),
  tags: varchar("tags", { length: 100 }).array(),
  usageCount: integer("usage_count").default(0),
  effectivenessScore: decimal("effectiveness_score", {
    precision: 3,
    scale: 2,
  }),
  // Deprecated in favor of status; kept for backward compatibility
  isPublished: boolean("is_published").default(false),
  // New lifecycle/status fields
  status: varchar("status", { length: 20 }).default("draft"), // draft, published, archived
  source: varchar("source", { length: 20 }).default("manual"), // manual, ai_generated
  viewCount: integer("view_count").default(0),
  helpfulVotes: integer("helpful_votes").default(0),
  unhelpfulVotes: integer("unhelpful_votes").default(0),
  archivedAt: timestamp("archived_at"),
  lastUsed: timestamp("last_used"),
  createdBy: varchar("created_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Knowledge article embeddings for semantic search
export const knowledgeEmbeddings = pgTable("knowledge_embeddings", {
  id: serial("id").primaryKey(),
  articleId: integer("article_id")
    .references(() => knowledgeArticles.id)
    .notNull()
    .unique(),
  embedding: jsonb("embedding").notNull(), // Store vector as JSON array
  embeddingModel: varchar("embedding_model", { length: 100 }).default(
    "amazon.titan-embed-text-v1"
  ),
  createdAt: timestamp("created_at").defaultNow(),
});

// Feedback on AI responses and knowledge articles
export const aiFeedback = pgTable("ai_feedback", {
  id: serial("id").primaryKey(),
  feedbackType: varchar("feedback_type", { length: 50 }).notNull(), // 'auto_response', 'knowledge_article'
  referenceId: integer("reference_id").notNull(), // ID of the auto_response or knowledge_article
  userId: varchar("user_id")
    .references(() => users.id)
    .notNull(),
  rating: integer("rating").notNull(), // 1 (thumbs down) or 5 (thumbs up)
  comment: text("comment"),
  ticketId: integer("ticket_id").references(() => tasks.id),
  createdAt: timestamp("created_at").defaultNow(),
});

// Resolution patterns extracted from tickets
export const resolutionPatterns = pgTable("resolution_patterns", {
  id: serial("id").primaryKey(),
  pattern: text("pattern").notNull(),
  category: varchar("category", { length: 100 }),
  frequency: integer("frequency").default(1),
  successRate: decimal("success_rate", { precision: 3, scale: 2 }),
  sourceTicketIds: integer("source_ticket_ids").array(),
  extractedAt: timestamp("extracted_at").defaultNow(),
  lastUsed: timestamp("last_used"),
});

// Knowledge base learning queue for batch processing
export const learningQueue = pgTable("learning_queue", {
  id: serial("id").primaryKey(),
  ticketId: integer("ticket_id")
    .references(() => tasks.id)
    .notNull(),
  processStatus: varchar("process_status", { length: 50 }).default("pending"), // pending, processing, completed, failed
  processingAttempts: integer("processing_attempts").default(0),
  processedAt: timestamp("processed_at"),
  error: text("error"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Escalation rules for complex tickets
export const escalationRules = pgTable("escalation_rules", {
  id: serial("id").primaryKey(),
  ruleName: varchar("rule_name", { length: 100 }).notNull(),
  description: text("description"),
  conditions: jsonb("conditions").notNull(), // JSON object with rule conditions
  targetRole: varchar("target_role", { length: 50 }).notNull(),
  targetUserId: varchar("target_user_id").references(() => users.id),
  targetTeamId: integer("target_team_id").references(() => teams.id),
  priority: integer("priority").default(0),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Ticket complexity scores
export const ticketComplexityScores = pgTable("ticket_complexity_scores", {
  id: serial("id").primaryKey(),
  ticketId: integer("ticket_id")
    .references(() => tasks.id)
    .notNull()
    .unique(),
  complexityScore: integer("complexity_score").notNull(), // 0-100
  factors: jsonb("factors").notNull(), // Breakdown of complexity factors
  aiAnalysis: text("ai_analysis"),
  calculatedAt: timestamp("calculated_at").defaultNow(),
});

// Schemas for new smart helpdesk tables
export const insertTicketAutoResponseSchema = createInsertSchema(
  ticketAutoResponses
).omit({
  id: true,
  createdAt: true,
});

export const insertKnowledgeArticleSchema = createInsertSchema(
  knowledgeArticles
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  usageCount: true,
});

export const insertEscalationRuleSchema = createInsertSchema(
  escalationRules
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertTicketComplexityScoreSchema = createInsertSchema(
  ticketComplexityScores
).omit({
  id: true,
  calculatedAt: true,
});

// User notifications table (optional persistence for in-app notifications)
export const notifications = pgTable("notifications", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").references(() => users.id),
  title: varchar("title", { length: 255 }).notNull(),
  content: text("content").notNull(),
  type: varchar("type", { length: 50 }).notNull(), // task_assigned, comment_added, system
  relatedTaskId: integer("related_task_id"),
  isRead: boolean("is_read").default(false),
  createdAt: timestamp("created_at").defaultNow(),
});

// Types for new smart helpdesk tables
export type TicketAutoResponse = typeof ticketAutoResponses.$inferSelect;
export type InsertTicketAutoResponse = z.infer<
  typeof insertTicketAutoResponseSchema
>;
export type KnowledgeArticle = typeof knowledgeArticles.$inferSelect;
export type InsertKnowledgeArticle = z.infer<
  typeof insertKnowledgeArticleSchema
>;
export type EscalationRule = typeof escalationRules.$inferSelect;
export type InsertEscalationRule = z.infer<typeof insertEscalationRuleSchema>;
export type TicketComplexityScore = typeof ticketComplexityScores.$inferSelect;
export type InsertTicketComplexityScore = z.infer<
  typeof insertTicketComplexityScoreSchema
>;

export const insertNotificationSchema = createInsertSchema(notifications).omit({
  id: true,
  createdAt: true,
});
export type Notification = typeof notifications.$inferSelect;
export type InsertNotification = z.infer<typeof insertNotificationSchema>;

export const insertKnowledgeEmbeddingSchema = createInsertSchema(
  knowledgeEmbeddings
).omit({
  id: true,
  createdAt: true,
});

export const insertAiFeedbackSchema = createInsertSchema(aiFeedback).omit({
  id: true,
  createdAt: true,
});

export const insertResolutionPatternSchema = createInsertSchema(
  resolutionPatterns
).omit({
  id: true,
  extractedAt: true,
  lastUsed: true,
});

export const insertLearningQueueSchema = createInsertSchema(learningQueue).omit(
  {
    id: true,
    createdAt: true,
    processedAt: true,
  }
);

// Types for knowledge base tables (removed duplicates)
export type KnowledgeEmbedding = typeof knowledgeEmbeddings.$inferSelect;
export type InsertKnowledgeEmbedding = z.infer<
  typeof insertKnowledgeEmbeddingSchema
>;
export type AiFeedback = typeof aiFeedback.$inferSelect;
export type InsertAiFeedback = z.infer<typeof insertAiFeedbackSchema>;
export type ResolutionPattern = typeof resolutionPatterns.$inferSelect;
export type InsertResolutionPattern = z.infer<
  typeof insertResolutionPatternSchema
>;
export type LearningQueue = typeof learningQueue.$inferSelect;
export type InsertLearningQueue = z.infer<typeof insertLearningQueueSchema>;

/**
 * Writes the in-app assistant proposed (migration 0035). The assistant never writes a ticket or a
 * comment itself: it records a proposal here, the user sees it as a card, and only their Confirm
 * (POST /api/assistant/proposals/:id/confirm) executes it, once, as that user, through the normal
 * ticket service. See server/assistant/proposals.ts.
 *
 * `payload` is the proposed text; it is cleared 7 days after the proposal is decided, and the row
 * is deleted after 90 days. `payload_sha256` stays, so a duplicate can be recognised without it.
 */
export const assistantWriteProposals = pgTable(
  "assistant_write_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: varchar("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    agentId: varchar("agent_id", { length: 40 }).notNull(),
    runId: uuid("run_id").notNull(),
    action: varchar("action", { length: 32 }).notNull(),
    ticketId: integer("ticket_id").references(() => tasks.id, { onDelete: "cascade" }),
    payload: jsonb("payload"),
    payloadSha256: varchar("payload_sha256", { length: 64 }).notNull(),
    status: varchar("status", { length: 16 }).notNull().default("pending"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    expiresAt: timestamp("expires_at").notNull(),
    decidedAt: timestamp("decided_at"),
    resultRef: varchar("result_ref", { length: 40 }),
    failureCode: varchar("failure_code", { length: 40 }),
  },
  (table) => [
    index("idx_assistant_proposals_dedupe").on(table.userId, table.action, table.payloadSha256, table.createdAt),
    index("idx_assistant_proposals_status_expires").on(table.status, table.expiresAt),
    index("idx_assistant_proposals_created_at").on(table.createdAt),
    check(
      "assistant_proposals_action_check",
      sql`${table.action} IN ('create_ticket', 'add_comment', 'close_ticket')`,
    ),
    check(
      "assistant_proposals_status_check",
      sql`${table.status} IN ('pending', 'executing', 'executed', 'rejected', 'expired', 'failed')`
    ),
  ]
);

export type AssistantWriteProposal = typeof assistantWriteProposals.$inferSelect;

/**
 * One row per in-app assistant run (migration 0033): outcome, timing, tools and proposals. No
 * content, tokens or cost: ai_usage holds cost, linked by ai_usage.assistant_run_id. Kept 90 days.
 */
export const assistantUsageEvents = pgTable(
  "assistant_usage_events",
  {
    id: serial("id").primaryKey(),
    runId: uuid("run_id").notNull().unique(),
    agentId: varchar("agent_id", { length: 40 }).notNull(),
    userId: varchar("user_id").references(() => users.id, { onDelete: "set null" }),
    provider: varchar("provider", { length: 40 }),
    model: varchar("model", { length: 255 }),
    startedAt: timestamp("started_at").notNull(),
    durationMs: integer("duration_ms").notNull(),
    status: varchar("status", { length: 16 }).notNull(),
    errorCategory: varchar("error_category", { length: 40 }),
    stepCount: integer("step_count").notNull().default(0),
    // No default: drizzle-kit cannot compare an array default and would re-apply it on every push.
    toolNames: text("tool_names").array().notNull(),
    proposalCount: integer("proposal_count").notNull().default(0),
  },
  (table) => [
    index("idx_assistant_usage_started_at").on(table.startedAt),
    index("idx_assistant_usage_agent_started").on(table.agentId, table.startedAt),
    index("idx_assistant_usage_user_id").on(table.userId),
    check("assistant_usage_status_check", sql`${table.status} IN ('completed', 'failed', 'stopped', 'refused')`),
  ]
);

export type AssistantUsageEvent = typeof assistantUsageEvents.$inferSelect;

/**
 * The in-app assistant's durable security record (migration 0034). Codes and ids only: never a
 * token, message, ticket content or raw IP (ip_hash is keyed). No foreign keys, so a record outlives
 * the user or ticket it names. Kept 365 days.
 */
export const ASSISTANT_AUDIT_EVENT_TYPES = [
  "mcp_auth_refused",
  "renew_refused",
  "run_refused",
  "write_proposed",
  "write_confirmed",
  "write_rejected",
  "write_executed",
  "write_failed",
  "write_refused",
  "history_withheld",
  "history_deleted",
] as const;
export type AssistantAuditEventType = (typeof ASSISTANT_AUDIT_EVENT_TYPES)[number];

export const assistantAuditEvents = pgTable(
  "assistant_audit_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    occurredAt: timestamp("occurred_at").notNull().defaultNow(),
    eventType: varchar("event_type", { length: 32 }).notNull(),
    actorUserId: varchar("actor_user_id"),
    agentId: varchar("agent_id", { length: 40 }),
    runId: uuid("run_id"),
    proposalId: uuid("proposal_id"),
    ticketId: integer("ticket_id"),
    reason: varchar("reason", { length: 80 }),
    ipHash: varchar("ip_hash", { length: 32 }),
    details: jsonb("details"),
  },
  (table) => [
    index("idx_assistant_audit_occurred_at").on(table.occurredAt),
    index("idx_assistant_audit_type_occurred").on(table.eventType, table.occurredAt),
    index("idx_assistant_audit_actor").on(table.actorUserId),
    check(
      "assistant_audit_event_type_check",
      sql`${table.eventType} IN ('mcp_auth_refused', 'renew_refused', 'run_refused', 'write_proposed', 'write_confirmed', 'write_rejected', 'write_executed', 'write_failed', 'write_refused', 'history_withheld', 'history_deleted')`
    ),
  ]
);

export type AssistantAuditEvent = typeof assistantAuditEvents.$inferSelect;

/**
 * 0038 SLA policies and per-ticket SLA clocks.
 *
 * A policy is a small rule set: which tickets it covers (priority and optional category, both
 * closed sets, '*' meaning any), how long the first staff response and the resolution may take
 * (minutes, measured on the 24/7 clock), and who is told when someone escalates. One policy can be
 * flagged default; a ticket picks the most specific active policy that matches it.
 *
 * The per-ticket clock lives on `tasks` (slaFirstResponseDueAt, slaResolutionDueAt, slaBreachedAt,
 * slaEscalatedAt) so a ticket row tells its SLA state without a join. sla_policy_id records which
 * policy applied.
 */
export const slaPolicies = pgTable(
  "sla_policies",
  {
    id: serial("id").primaryKey(),
    name: varchar("name", { length: 120 }).notNull(),
    description: text("description"),
    /** Closed set; '*' means any priority. */
    priority: varchar("priority", { length: 20 }).notNull().default("*"),
    /** Closed set; '*' means any category. */
    category: varchar("category", { length: 50 }).notNull().default("*"),
    /** Minutes to the first staff response (measured from creation). */
    firstResponseMinutes: integer("first_response_minutes").notNull(),
    /** Minutes to resolution (measured from creation). */
    resolutionMinutes: integer("resolution_minutes").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    isDefault: boolean("is_default").notNull().default(false),
    /** Who an escalated ticket is handed to; null means notify managers/admins of the ticket's scope. */
    escalateToUserId: varchar("escalate_to_user_id").references(() => users.id),
    escalateToTeamId: integer("escalate_to_team_id").references(() => teams.id),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
  },
  (table) => [
    index("sla_policies_priority_category_idx").on(table.priority, table.category),
  ]
);

export type SlaPolicy = typeof slaPolicies.$inferSelect;
export type InsertSlaPolicy = typeof slaPolicies.$inferInsert;

/** SLA columns added to `tasks` (0038). Kept in one place so the schema and the fixup agree. */
export const TASK_SLA_COLUMNS = [
  "sla_policy_id",
  "sla_first_response_due_at",
  "sla_resolution_due_at",
  "sla_first_response_at",
  "sla_breached_at",
  "sla_escalated_at",
] as const;
