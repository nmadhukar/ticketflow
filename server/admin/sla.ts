/**
 * SLA routes (migration 0038).
 *
 * Admin (policy management):
 *   GET    /api/admin/sla-policies      list policies with the names of their escalation targets
 *   POST   /api/admin/sla-policies      create
 *   PUT    /api/admin/sla-policies/:id  update
 *   DELETE /api/admin/sla-policies/:id  delete (tickets keep their stamps; the FK clears)
 *
 * Staff (scoped to what the caller can see):
 *   GET    /api/tasks/:id/sla           one ticket's SLA view (the same rule as GET /api/tasks/:id)
 *   GET    /api/sla/summary             live counts + at-risk / breached lists
 *
 * The routes are thin adapters over server/services/sla/slaService.ts, like every other ticket
 * route: the rules live in the service, access in the one visibility rule.
 */
import type { Express } from "express";
import { z } from "zod";
import { storage } from "../storage";
import { isAuthenticated } from "../services/auth";
import { getUserId, isAdmin } from "../middleware/admin.middleware";
import { fail, logRouteError } from "../http/errors";
import { requireTaskAccess } from "../permissions/ticketAccess";
import { isStaffRole } from "../permissions/staff";
import {
  createSlaPolicy,
  deleteSlaPolicy,
  getSlaSummary,
  getTicketSla,
  listSlaPolicies,
  updateSlaPolicy,
} from "../services/sla/slaService";
import { SLA_CATEGORY_SELECTORS, SLA_PRIORITY_SELECTORS } from "../services/sla/types";
import { db } from "../storage/db";
import { slaPolicies, users, teams } from "@shared/schema";
import { eq } from "drizzle-orm";

const MIN_MINUTES = 1;
const MAX_MINUTES = 60 * 24 * 365; // one year

const slaPolicyBodySchema = z
  .object({
    name: z.string().trim().min(1, "Name is required").max(120),
    description: z.string().trim().max(2000).nullable().optional(),
    priority: z.string(),
    category: z.string(),
    firstResponseMinutes: z.coerce.number().int().min(MIN_MINUTES).max(MAX_MINUTES),
    resolutionMinutes: z.coerce.number().int().min(MIN_MINUTES).max(MAX_MINUTES),
    isActive: z.boolean().optional().default(true),
    isDefault: z.boolean().optional().default(false),
    escalateToUserId: z.string().trim().max(128).nullable().optional(),
    escalateToTeamId: z.coerce.number().int().positive().nullable().optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (!SLA_PRIORITY_SELECTORS.includes(body.priority as (typeof SLA_PRIORITY_SELECTORS)[number])) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["priority"], message: `Must be one of: ${SLA_PRIORITY_SELECTORS.join(", ")}` });
    }
    if (!SLA_CATEGORY_SELECTORS.includes(body.category as (typeof SLA_CATEGORY_SELECTORS)[number])) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["category"], message: `Must be one of: ${SLA_CATEGORY_SELECTORS.join(", ")}` });
    }
  });

const policySchema = slaPolicyBodySchema;

function validationFail(res: any, error: z.ZodError) {
  return fail(res, 400, "Invalid SLA policy", {
    details: {
      formErrors: [],
      fieldErrors: error.flatten().fieldErrors as Record<string, string[]>,
    },
  });
}

/** The policy row plus the names its foreign keys point at (for the settings table). */
async function withNames(policy: typeof slaPolicies.$inferSelect) {
  let escalateToUserIdName: string | null = null;
  let escalateToTeamIdName: string | null = null;
  if (policy.escalateToUserId) {
    const [u] = await db
      .select({ firstName: users.firstName, lastName: users.lastName, email: users.email })
      .from(users)
      .where(eq(users.id, policy.escalateToUserId))
      .limit(1);
    if (u) escalateToUserIdName = `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() || u.email;
  }
  if (policy.escalateToTeamId) {
    const [t] = await db
      .select({ name: teams.name })
      .from(teams)
      .where(eq(teams.id, policy.escalateToTeamId))
      .limit(1);
    if (t) escalateToTeamIdName = t.name;
  }
  return { ...policy, escalateToUserIdName, escalateToTeamIdName };
}

export function registerSlaRoutes(app: Express): void {
  // ---- Admin: policies ---------------------------------------------------------------------

  app.get("/api/admin/sla-policies", isAuthenticated, isAdmin, async (_req, res) => {
    try {
      const policies = await listSlaPolicies();
      res.json(await Promise.all(policies.map(withNames)));
    } catch (error) {
      logRouteError("Error listing SLA policies", error);
      fail(res, 500, "Failed to fetch SLA policies");
    }
  });

  app.post("/api/admin/sla-policies", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const parsed = policySchema.safeParse(req.body ?? {});
      if (!parsed.success) return validationFail(res, parsed.error);
      const created = await createSlaPolicy(parsed.data as any);
      res.status(201).json(await withNames(created));
    } catch (error: any) {
      if (error?.code === "23503") return fail(res, 400, "The escalation user or team does not exist");
      logRouteError("Error creating SLA policy", error);
      fail(res, 500, "Failed to create SLA policy");
    }
  });

  app.put("/api/admin/sla-policies/:id", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return fail(res, 400, "Invalid policy id");
      const parsed = policySchema.safeParse(req.body ?? {});
      if (!parsed.success) return validationFail(res, parsed.error);
      const updated = await updateSlaPolicy(id, parsed.data as any);
      if (!updated) return fail(res, 404, "SLA policy not found");
      res.json(await withNames(updated));
    } catch (error: any) {
      if (error?.code === "23503") return fail(res, 400, "The escalation user or team does not exist");
      logRouteError("Error updating SLA policy", error);
      fail(res, 500, "Failed to update SLA policy");
    }
  });

  app.delete("/api/admin/sla-policies/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return fail(res, 400, "Invalid policy id");
      const ok = await deleteSlaPolicy(id);
      if (!ok) return fail(res, 404, "SLA policy not found");
      res.status(204).send();
    } catch (error) {
      logRouteError("Error deleting SLA policy", error);
      fail(res, 500, "Failed to delete SLA policy");
    }
  });

  // ---- Staff: ticket SLA view --------------------------------------------------------------

  // NOTE: registered inside registerAdminRoutes, which runs BEFORE /api/tasks/:id (routes/index.ts),
  // so this path must NOT be shadowed; /api/tasks/:id only matches the exact path, but a later
  // registration in this file would be after the /api 404 handler. Express matches the exact path
  // per route, so both orders work; keep this here for locality with the policy routes.
  app.get("/api/tasks/:id/sla", isAuthenticated, requireTaskAccess(), async (req: any, res) => {
    try {
      const taskId = parseInt(req.params.id);
      const task = await storage.getTask(taskId);
      if (!task) return fail(res, 404, "Ticket not found");
      res.json(await getTicketSla(task));
    } catch (error) {
      logRouteError("Error fetching ticket SLA", error);
      fail(res, 500, "Failed to fetch ticket SLA");
    }
  });

  // ---- Staff: SLA summary ------------------------------------------------------------------

  app.get("/api/sla/summary", isAuthenticated, async (req: any, res) => {
    try {
      const user = await storage.getUser(getUserId(req));
      if (!user) return fail(res, 401, "Authentication required");
      if (!isStaffRole(user.role)) return fail(res, 403, "This is a staff-only feature");
      res.json(await getSlaSummary(user));
    } catch (error) {
      logRouteError("Error fetching SLA summary", error);
      fail(res, 500, "Failed to fetch SLA summary");
    }
  });
}
