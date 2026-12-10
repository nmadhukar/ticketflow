import { storage } from "../../storage";
import type { User } from "@shared/schema";
import { createTestApp } from "./helpers/testApp";
import { resetDb } from "./helpers/testDb";
import { createUser } from "./helpers/fixtures";
import { findProvenSolutions } from "../../services/tickets/provenSolutions";

/**
 * Cross-ticket "proven solutions": the memory of what already closed a recurring problem.
 *
 * The point of these tests is the SECURITY and the QUALITY of the precedent the agent is handed:
 *   - only resolved/closed tickets count (an open ticket has no proven fix);
 *   - only STAFF-authored replies count as "the fix" (a customer's "still broken" is not a fix);
 *   - a caller only ever sees resolutions from tickets they can already open (the same rule as the
 *     app: a customer sees their own, an agent their teams');
 *   - the closer-problem ticket ranks first, and there is no match when nothing is similar.
 * No model call: the ranking is deterministic, so the same seed gives the same result.
 */

let ctx: Awaited<ReturnType<typeof createTestApp>>;
let customer: User;
let customer2: User;
let agent: User;

beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await resetDb();
  customer = await createUser({ role: "customer" });
  customer2 = await createUser({ role: "customer" });
  agent = await createUser({ role: "agent" });
});

/** A ticket with the given status, its creator, and an optional staff reply. */
async function seeded(opts: {
  title: string;
  description: string;
  status: "open" | "resolved" | "closed";
  createdBy: string;
  assignedTo?: string;
  staffReply?: string;
  customerReply?: string;
}) {
  const t = await storage.createTask({
    title: opts.title,
    description: opts.description,
    category: "bug",
    status: opts.status,
    createdBy: opts.createdBy,
    assigneeId: opts.assignedTo ?? agent.id,
    assigneeType: "user",
  } as never);
  if (opts.customerReply) await storage.addTaskComment({ taskId: t.id, userId: opts.createdBy, content: opts.customerReply });
  if (opts.staffReply) await storage.addTaskComment({ taskId: t.id, userId: agent.id, content: opts.staffReply });
  return t;
}

describe("proven solutions: what counts as a precedent", () => {
  it("returns a closed/resolved ticket's STAFF reply, not the customer's own words, and never an open ticket", async () => {
    const done = await seeded({
      title: "Invoice export timeout",
      description: "The invoice export spins then fails with a timeout.",
      status: "resolved",
      createdBy: customer.id,
      customerReply: "Still broken, please help.", // not a fix
      staffReply: "Clear the export cache and retry; the 5 MB month is the known cause.",
    });
    await seeded({
      title: "Invoice export times out (again)",
      description: "Invoice export timeout on a large month.",
      status: "open", // not proven yet
      createdBy: customer.id,
      staffReply: "try again",
    });

    const { solutions } = await findProvenSolutions(customer, { query: "invoice export timeout" });
    expect(solutions.map((s) => s.ticketNumber)).toEqual([done.ticketNumber]);
    expect(solutions[0].resolution).toMatch(/Clear the export cache/);
    expect(solutions[0].resolution).not.toMatch(/Still broken/);
    expect(solutions[0].status).toBe("resolved");
  });

  it("ranks the closer problem first and returns nothing when the problem is unrelated", async () => {
    const close = await seeded({
      title: "Invoice export timeout",
      description: "Invoice export fails with a timeout on month end.",
      status: "closed",
      createdBy: customer.id,
      staffReply: "Clear the export cache.",
    });
    await seeded({
      title: "Invoice PDF styling",
      description: "The invoice PDF has a wrong colour header.",
      status: "closed",
      createdBy: customer.id,
      staffReply: "Update the template.",
    });

    const { solutions } = await findProvenSolutions(customer, { query: "invoice export timeout month end" });
    expect(solutions[0].ticketNumber).toBe(close.ticketNumber);
    expect(solutions[0].similarity).toBeGreaterThanOrEqual(0.5);

    const none = await findProvenSolutions(customer, { query: "SSO login loop after password reset" });
    expect(none.solutions).toEqual([]);
    expect(none.returned).toBe(0);
  });

  it("a customer sees only their own precedents; another customer's ticket is never surfaced", async () => {
    await seeded({
      title: "Invoice export timeout",
      description: "Invoice export fails with a timeout.",
      status: "closed",
      createdBy: customer2.id,
      staffReply: "customer2's fix - must not leak",
    });
    const mine = await seeded({
      title: "Invoice export timeout",
      description: "Invoice export fails with a timeout too.",
      status: "closed",
      createdBy: customer.id,
      staffReply: "my fix",
    });

    const { solutions } = await findProvenSolutions(customer, { query: "invoice export timeout" });
    expect(solutions.map((s) => s.ticketNumber)).toEqual([mine.ticketNumber]);
    expect(solutions.every((s) => !s.resolution.includes("customer2's fix"))).toBe(true);
  });

  it("honours the category filter and the limit", async () => {
    await seeded({ title: "Invoice export timeout", description: "Invoice export fails.", status: "closed", createdBy: customer.id, staffReply: "a" });
    await seeded({ title: "Invoice export timeout two", description: "Invoice export fails again.", status: "closed", createdBy: customer.id, staffReply: "b" });
    const bugOnly = await findProvenSolutions(customer, { query: "invoice export", category: "support" });
    expect(bugOnly.solutions).toEqual([]);
    const limited = await findProvenSolutions(customer, { query: "invoice export", limit: 1 });
    expect(limited.solutions).toHaveLength(1);
  });
});

/**
 * The queue half: the Mastra duplicate-cluster digest clusters tickets by the SAME rule, reading a
 * real queue row. This is where "the copy is a copy" meets a database - a stored title and
 * description go through clusterWords exactly as a fetched page does, so a cluster the digest
 * reports is a cluster over the rows staff actually see.
 */
import { clusterTickets, clusterWords } from "../../mastra/duplicate-clusters";
import { extraEvalUserIds } from "../../assistant/evalRuns";

/**
 * The dev eval route's extra accounts: an empty list must keep the door closed, which is the
 * deployed shape (EVAL_EXTRA_USER_IDS is not set anywhere but docker-compose.studio.yml).
 */
describe("the queue digest's dev run door", () => {
  it("opens a staff run only for the ids a local operator names", () => {
    expect([...extraEvalUserIds({})]).toEqual([]);
    const named = extraEvalUserIds({ EVAL_EXTRA_USER_IDS: " admin-1 , manager-2 ,, " });
    expect([...named].sort()).toEqual(["admin-1", "manager-2"]);
  });
});

describe("duplicate clusters over a real queue", () => {
  it("groups open reports of one problem, tracker oldest, and never another customer's ticket", async () => {
    const a = await seeded({
      title: "Invoice export times out",
      description: "The invoice export fails with a timeout.",
      status: "open",
      createdBy: customer.id,
    });
    const b = await seeded({
      title: "Invoice export timeout",
      description: "Invoice export fails with a timeout again.",
      status: "open",
      createdBy: customer.id,
    });
    const other = await seeded({
      title: "SSO login loop",
      description: "After a reset the SSO login loops.",
      status: "open",
      createdBy: customer2.id,
    });

    const rows = [a, b, other].map((task) => ({
      ticketNumber: task.ticketNumber,
      title: task.title,
      description: task.description ?? "",
      category: task.category,
      status: task.status,
      priority: task.priority,
      createdAt: task.createdAt.toISOString(),
    }));

    const clusters = clusterTickets(rows);
    expect(clusters).toHaveLength(1);
    expect(clusters[0].tracker.ticketNumber).toBe(a.ticketNumber);
    expect(clusters[0].members.map((m) => m.ticketNumber)).toEqual([a.ticketNumber, b.ticketNumber]);
  });

  it("the words a stored ticket yields are its own, not the customer's", () => {
    // A quick guard against the copy drifting into a different normaliser: the same two strings
    // used across the app and the sidecar must produce the same comparison words. "times" is a
    // date/line-rate word (DATE_OR_TIME_WORDS), so it is dropped on both sides.
    expect([...clusterWords("Invoice export fails at 14:30 today", "The invoice export times out")].sort()).toEqual(
      ["export", "fails", "invoice"].sort(),
    );
    expect([...clusterWords("Invoice export times out", "")].sort()).toEqual(["export", "invoice"]);
  });
});
