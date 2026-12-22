import { eq } from "drizzle-orm";
import { db } from "../../storage/db";
import { tasks, taskHistory, notifications, teamMembers } from "@shared/schema";
import { createTestApp } from "./helpers/testApp";
import { resetDb } from "./helpers/testDb";
import { createTeam, createTicketAs, createUser, loginAs } from "./helpers/fixtures";
import {
  createSlaPolicy,
  listSlaPolicies,
  sweepSla,
  getTicketSla,
} from "../../services/sla/slaService";
import { ensureAiSystemUser } from "../../utils/aiSystemUser";

/**
 * SLA policies and escalation end to end: a policy applies clocks on create, a staff comment stops
 * the first-response clock, a breached ticket is stamped and escalated once, and the admin policy
 * routes are admin-only.
 */
describe("SLA policies, clocks and escalation", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await resetDb();
    await ensureAiSystemUser();
  });

  async function adminAgent() {
    const admin = await createUser({ role: "admin" });
    const agent = await loginAs(ctx.app, admin);
    return { admin, agent };
  }

  it("creates a policy through the admin route, lists it, and rejects a non-admin", async () => {
    const { agent } = await adminAgent();
    const created = await agent.post("/api/admin/sla-policies").send({
      name: "Urgent bugs",
      priority: "urgent",
      category: "bug",
      firstResponseMinutes: 30,
      resolutionMinutes: 240,
      isDefault: true,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "Urgent bugs", priority: "urgent", category: "bug" });

    const list = await agent.get("/api/admin/sla-policies");
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);

    const customer = await createUser({ role: "customer" });
    const customerAgent = await loginAs(ctx.app, customer);
    const forbidden = await customerAgent.post("/api/admin/sla-policies").send({
      name: "Nope",
      firstResponseMinutes: 30,
      resolutionMinutes: 60,
    });
    expect(forbidden.status).toBe(403);
  });

  it("applies the matching policy on ticket create and exposes the SLA view", async () => {
    await createSlaPolicy({
      name: "Urgent",
      priority: "urgent",
      category: "*",
      firstResponseMinutes: 30,
      resolutionMinutes: 120,
      isActive: true,
      isDefault: false,
    });
    const customer = await createUser({ role: "customer" });
    const customerAgent = await loginAs(ctx.app, customer);
    const res = await createTicketAs(customerAgent, { title: "Urgent thing", priority: "urgent" });
    expect(res.status).toBe(201);
    const id = res.body.id as number;

    const row = (await db.select().from(tasks).where(eq(tasks.id, id)).limit(1))[0];
    expect(row.slaPolicyId).not.toBeNull();
    expect(row.slaFirstResponseDueAt).not.toBeNull();
    expect(row.slaResolutionDueAt).not.toBeNull();
    // First response clock is 30 minutes after creation.
    expect(new Date(row.slaFirstResponseDueAt!).getTime() - new Date(row.createdAt!).getTime()).toBe(30 * 60_000);

    const sla = await customerAgent.get(`/api/tasks/${id}/sla`);
    expect(sla.status).toBe(200);
    expect(sla.body.policy.name).toBe("Urgent");
    // 30 minutes to first response puts the fresh ticket inside the 60-minute at-risk window.
    expect(sla.body.state).toBe("at_risk");
  });

  it("a staff comment stamps the first response clock; a customer comment does not", async () => {
    await createSlaPolicy({
      name: "Any",
      priority: "*",
      category: "*",
      firstResponseMinutes: 30,
      resolutionMinutes: 120,
      isActive: true,
      isDefault: true,
    });
    const team = await createTeam(await createUser({ role: "admin" }));
    const staff = await createUser({ role: "agent" });
    await db.insert(teamMembers).values({ teamId: team.id, userId: staff.id, role: "member" });
    const customer = await createUser({ role: "customer" });
    const customerAgent = await loginAs(ctx.app, customer);
    const created = await createTicketAs(customerAgent, {
      title: "Needs help",
      teamId: team.id,
    });
    expect(created.status).toBe(201);
    const id = created.body.id as number;

    // Customer comment: clock keeps running.
    const c1 = await customerAgent.post(`/api/tasks/${id}/comments`).send({ content: "Any update on this ticket?" });
    expect(c1.status).toBe(201);
    let row = (await db.select().from(tasks).where(eq(tasks.id, id)).limit(1))[0];
    expect(row.slaFirstResponseAt).toBeNull();

    // Staff comment: the first-response clock stops.
    const staffAgent = await loginAs(ctx.app, staff);
    const c2 = await staffAgent.post(`/api/tasks/${id}/comments`).send({ content: "Looking into it now" });
    expect(c2.status).toBe(201);
    row = (await db.select().from(tasks).where(eq(tasks.id, id)).limit(1))[0];
    expect(row.slaFirstResponseAt).not.toBeNull();
  });

  it("sweeps a breached ticket once: stamps, escalates to the policy team, notifies and is idempotent", async () => {
    const admin = await createUser({ role: "admin" });
    const escalationTeam = await createTeam(admin);
    const escalationAgent = await createUser({ role: "agent" });
    await db.insert(teamMembers).values({
      teamId: escalationTeam.id,
      userId: escalationAgent.id,
      role: "member",
    });
    const policy = await createSlaPolicy({
      name: "Fast",
      priority: "*",
      category: "*",
      firstResponseMinutes: 30,
      resolutionMinutes: 60,
      isActive: true,
      isDefault: true,
      escalateToTeamId: escalationTeam.id,
    });
    const customer = await createUser({ role: "customer" });
    const customerAgent = await loginAs(ctx.app, customer);
    const created = await createTicketAs(customerAgent, { title: "Will breach" });
    const id = created.body.id as number;

    // Move the ticket's clocks into the past (the ticket was created moments ago).
    const past = new Date(Date.now() - 10 * 60_000);
    await db
      .update(tasks)
      .set({ slaFirstResponseDueAt: past, slaResolutionDueAt: past })
      .where(eq(tasks.id, id));

    const first = await sweepSla();
    expect(first.breached).toContain(id);
    expect(first.escalated).toContain(id);

    const row = (await db.select().from(tasks).where(eq(tasks.id, id)).limit(1))[0];
    expect(row.slaBreachedAt).not.toBeNull();
    expect(row.slaEscalatedAt).not.toBeNull();
    expect(row.assigneeType).toBe("team");
    expect(row.assigneeTeamId).toBe(escalationTeam.id);

    const history = await db.select().from(taskHistory).where(eq(taskHistory.taskId, id));
    expect(history.some((h) => h.action === "sla_breached")).toBe(true);
    const notes = await db.select().from(notifications).where(eq(notifications.type, "sla_breached"));
    expect(notes.some((n) => n.userId === escalationAgent.id && n.relatedTaskId === id)).toBe(true);

    // Second sweep: nothing new (idempotent).
    const second = await sweepSla();
    expect(second.breached).not.toContain(id);
    expect(second.escalated).not.toContain(id);

    // The ticket's SLA view says breached + escalated.
    const sla = await getTicketSla(row);
    expect(sla.state).toBe("breached");
    expect(sla.escalatedAt).not.toBeNull();
    expect(policy.id).toBe(row.slaPolicyId);
  });

  it("the SLA summary counts only tickets the caller can see and is staff-only", async () => {
    await createSlaPolicy({
      name: "Any",
      priority: "*",
      category: "*",
      firstResponseMinutes: 30,
      resolutionMinutes: 120,
      isActive: true,
      isDefault: true,
    });
    const customer = await createUser({ role: "customer" });
    const customerAgent = await loginAs(ctx.app, customer);
    const created = await createTicketAs(customerAgent, { title: "Summary ticket" });
    const id = created.body.id as number;

    const customerSummary = await customerAgent.get("/api/sla/summary");
    expect(customerSummary.status).toBe(403);

    const admin = await adminAgent();
    const summary = await admin.agent.get("/api/sla/summary");
    expect(summary.status).toBe(200);
    expect(summary.body.totalTracked).toBeGreaterThanOrEqual(1);

    // Breach it and confirm it shows up in the breached list.
    const past = new Date(Date.now() - 10 * 60_000);
    await db.update(tasks).set({ slaResolutionDueAt: past }).where(eq(tasks.id, id));
    const after = await admin.agent.get("/api/sla/summary");
    expect(after.body.ticketsBreached.some((t: any) => t.id === id)).toBe(true);
  });

  it("a priority change re-picks the policy and moves the clocks", async () => {
    await createSlaPolicy({
      name: "Low",
      priority: "low",
      category: "*",
      firstResponseMinutes: 60,
      resolutionMinutes: 480,
      isActive: true,
      isDefault: true,
    });
    await createSlaPolicy({
      name: "Urgent",
      priority: "urgent",
      category: "*",
      firstResponseMinutes: 15,
      resolutionMinutes: 60,
      isActive: true,
      isDefault: false,
    });
    const customer = await createUser({ role: "customer" });
    const customerAgent = await loginAs(ctx.app, customer);
    const created = await createTicketAs(customerAgent, { title: "Will be urgent", priority: "low" });
    const id = created.body.id as number;
    const before = (await db.select().from(tasks).where(eq(tasks.id, id)).limit(1))[0];
    expect(before.slaPolicyId).toBe((await listSlaPolicies()).find((p) => p.name === "Low")!.id);

    // Staff sets the ticket urgent. The agent may change priority on a ticket they can see:
    // the customer routes it to the agent's team, so it is in the agent's scope.
    const agentUser = await createUser({ role: "agent" });
    const team = await createTeam(agentUser);
    const staffAgent = await loginAs(ctx.app, agentUser);
    const staffCreated = await createTicketAs(staffAgent, {
      title: "Will be urgent",
      priority: "low",
      teamId: team.id,
    });
    expect(staffCreated.status).toBe(201);
    const staffId = staffCreated.body.id as number;
    const patched = await staffAgent.patch(`/api/tasks/${staffId}`).send({ priority: "urgent" });
    expect(patched.status).toBe(200);

    const after = (await db.select().from(tasks).where(eq(tasks.id, staffId)).limit(1))[0];
    expect(after.slaPolicyId).toBe((await listSlaPolicies()).find((p) => p.name === "Urgent")!.id);
    expect(
      new Date(after.slaFirstResponseDueAt!).getTime() - new Date(after.createdAt!).getTime()
    ).toBe(15 * 60_000);
  });
});
