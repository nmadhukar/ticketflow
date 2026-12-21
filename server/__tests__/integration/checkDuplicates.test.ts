import request from "supertest";
import type { User } from "@shared/schema";
import { storage } from "../../storage";
import { createTestApp } from "./helpers/testApp";
import { resetDb } from "./helpers/testDb";
import { createUser, loginAs } from "./helpers/fixtures";

/**
 * Real-time duplicate detection route: POST /api/tickets/check-duplicates.
 *
 * The create modal calls this as the user types a title/description. It must:
 *   - return live tickets (open/in_progress/on_hold) that are visible to the caller and similar
 *     to the typed text, with id + ticketNumber + title + similarity;
 *   - never return another customer's ticket to a customer;
 *   - ignore closed/resolved tickets (they are not trackers) and unrelated text;
 *   - refuse a missing title with a validation error.
 */

let ctx: Awaited<ReturnType<typeof createTestApp>>;
let customer: User;
let otherCustomer: User;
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
  otherCustomer = await createUser({ role: "customer" });
  agent = await createUser({ role: "agent" });
});

async function seeded(opts: {
  title: string;
  description: string;
  status?: "open" | "in_progress" | "on_hold" | "resolved" | "closed";
  createdBy: string;
  assigneeId?: string;
}) {
  return storage.createTask({
    title: opts.title,
    description: opts.description,
    category: "bug",
    priority: "medium",
    status: opts.status ?? "open",
    createdBy: opts.createdBy,
    ...(opts.assigneeId ? { assigneeId: opts.assigneeId, assigneeType: "user" } : {}),
  } as never);
}

describe("POST /api/tickets/check-duplicates", () => {
  it("returns the similar live ticket of the same customer with its id, number and similarity", async () => {
    const existing = await seeded({
      title: "Billing export times out for the September statement",
      description: "The billing export times out every time for the September statement.",
      createdBy: customer.id,
    });
    const asCustomer = await loginAs(ctx.app, customer);

    const res = await asCustomer.post("/api/tickets/check-duplicates").send({
      title: "Billing export timing out again",
      description: "The September billing export keeps timing out since this morning.",
    });

    expect(res.status).toBe(200);
    expect(res.body.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: existing.id,
          ticketNumber: existing.ticketNumber,
          title: existing.title,
          status: "open",
          similarity: expect.any(Number),
        }),
      ])
    );
    expect(res.body.matches[0].similarity).toBeGreaterThanOrEqual(0.5);
  });

  it("does not return a closed ticket: it is not a tracker any more", async () => {
    await seeded({
      title: "Billing export times out for the September statement",
      description: "The billing export times out every time for the September statement.",
      status: "resolved",
      createdBy: customer.id,
    });
    const asCustomer = await loginAs(ctx.app, customer);

    const res = await asCustomer.post("/api/tickets/check-duplicates").send({
      title: "Billing export timing out again",
      description: "The September billing export keeps timing out since this morning.",
    });

    expect(res.status).toBe(200);
    expect(res.body.matches).toEqual([]);
  });

  it("never shows a customer another customer's ticket", async () => {
    const theirs = await seeded({
      title: "Billing export times out for the September statement",
      description: "The billing export times out every time for the September statement.",
      createdBy: otherCustomer.id,
    });
    const asCustomer = await loginAs(ctx.app, customer);

    const res = await asCustomer.post("/api/tickets/check-duplicates").send({
      title: "Billing export times out for the September statement",
      description: "The billing export times out every time for the September statement.",
    });

    expect(res.status).toBe(200);
    expect(res.body.matches.map((m: { id: number }) => m.id)).not.toContain(theirs.id);
  });

  it("returns nothing for an unrelated problem", async () => {
    await seeded({
      title: "Billing export times out for the September statement",
      description: "The billing export times out every time for the September statement.",
      createdBy: customer.id,
    });
    const asCustomer = await loginAs(ctx.app, customer);

    const res = await asCustomer.post("/api/tickets/check-duplicates").send({
      title: "VPN drops every ten minutes",
      description: "My VPN connection disconnects and I have to reconnect each time.",
    });

    expect(res.status).toBe(200);
    expect(res.body.matches).toEqual([]);
  });

  it("staff see a similar ticket in their scope, ranked best match first", async () => {
    const weaker = await seeded({
      title: "Billing export times out for the September statement",
      description: "Billing export times out.",
      createdBy: customer.id,
      assigneeId: agent.id,
    });
    const stronger = await seeded({
      title: "Billing export times out for the September statement",
      description: "The billing export times out every time for the September statement.",
      createdBy: otherCustomer.id,
      assigneeId: agent.id,
    });
    const asAgent = await loginAs(ctx.app, agent);

    const res = await asAgent.post("/api/tickets/check-duplicates").send({
      title: "Billing export times out for the September statement",
      description: "The billing export times out every time for the September statement.",
    });

    expect(res.status).toBe(200);
    const ids = res.body.matches.map((m: { id: number }) => m.id);
    expect(ids).toContain(weaker.id);
    expect(ids).toContain(stronger.id);
    const scores = res.body.matches.map((m: { similarity: number }) => m.similarity);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  it("refuses a missing title", async () => {
    const asCustomer = await loginAs(ctx.app, customer);
    const res = await request(ctx.app)
      .post("/api/tickets/check-duplicates")
      .send({ description: "No title here" });
    // Unauthenticated: the route is behind isAuthenticated.
    expect(res.status).toBe(401);

    const authed = await asCustomer.post("/api/tickets/check-duplicates").send({ title: "   ", description: "x" });
    expect(authed.status).toBe(400);
    expect(authed.body.error).toBe("validation_failed");
  });
});
