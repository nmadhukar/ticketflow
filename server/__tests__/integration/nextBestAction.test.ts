import { storage } from "../../storage";
import type { User } from "@shared/schema";
import { createTestApp } from "./helpers/testApp";
import { resetDb } from "./helpers/testDb";
import { createUser } from "./helpers/fixtures";
import { computeNextBestAction } from "../../services/tickets/nextBestAction";

/**
 * NEXT BEST ACTION: one deterministic read that ranks "what to do now" for one ticket.
 *
 * The three inputs are the app's OWN rules, so the test pins the decision, not a model's:
 *   - answer:  a closed ticket whose STAFF reply resolved a similar problem (the proven-solutions
 *              scope and similarity);
 *   - merge:   a live duplicate of the SAME customer (the create-time duplicate detector);
 *   - stall:   days of silence with no staff reply (ticket history).
 */

let ctx: Awaited<ReturnType<typeof createTestApp>>;
let customer: User;
let other: User;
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
  other = await createUser({ role: "customer" });
  agent = await createUser({ role: "agent" });
});

/** A ticket with the given status, its creator, and an optional staff reply. */
async function seeded(opts: {
  title: string;
  description: string;
  status: "open" | "closed";
  createdBy: string;
  staffReply?: string;
}) {
  const task = await storage.createTask({
    title: opts.title,
    description: opts.description,
    category: "bug",
    status: opts.status,
    createdBy: opts.createdBy,
    assigneeId: agent.id,
    assigneeType: "user",
  } as never);
  if (opts.staffReply) await storage.addTaskComment({ taskId: task.id, userId: agent.id, content: opts.staffReply });
  return task;
}

describe("next best action", () => {
  it("offers the proven fix and the live duplicate, ranked, for the same customer's repeat ticket", async () => {
    const closed = await seeded({
      title: "Invoice export times out",
      description: "The invoice export fails with a timeout.",
      status: "closed",
      createdBy: customer.id,
      staffReply: "Clear the export cache and retry; the 5 MB month is the known cause.",
    });
    // Two LIVE reports of the same problem: the duplicate rule needs a live tracker, not the closed
    // precedent (a closed ticket is not a tracker any more). The older one becomes the tracker.
    await seeded({
      title: "Invoice export times out",
      description: "The invoice export fails with a timeout again.",
      status: "open",
      createdBy: customer.id,
    });
    const live2 = await seeded({
      title: "Invoice export times out",
      description: "The invoice export fails with a timeout once more.",
      status: "open",
      createdBy: customer.id,
    });

    const task = (await storage.getTask(live2.id))!;
    const result = await computeNextBestAction(customer, task);
    const actions = result.actions.map((a) => a.action);

    expect(actions).toContain("answer");
    expect(actions).toContain("merge");
    // Ranked by confidence, highest first.
    for (let i = 1; i < result.actions.length; i += 1) {
      expect(result.actions[i - 1].confidence).toBeGreaterThanOrEqual(result.actions[i].confidence);
    }
    expect(result.actions.find((a) => a.action === "answer")!.evidence.join(" ")).toContain(closed.ticketNumber);
  });

  it("says 'review' when there is nothing to act on: no precedent, no duplicate, recent", async () => {
    const lone = await seeded({
      title: "Badge reader broken in the east wing",
      description: "The badge reader in the east wing is broken since this morning.",
      status: "open",
      createdBy: other.id,
    });
    const task = (await storage.getTask(lone.id))!;
    const result = await computeNextBestAction(other, task);
    expect(result.actions.map((a) => a.action)).toEqual(["review"]);
    expect(result.actions[0].confidence).toBe(0);
  });

  it("flags a stale ticket that no staff member has ever replied to as an escalation", async () => {
    const stale = await seeded({
      title: "Laptop battery swelling",
      description: "The laptop battery is swelling on the left side.",
      status: "open",
      createdBy: customer.id,
    });
    const task = (await storage.getTask(stale.id))!;
    // Ten days after it was created, the stall rule must fire and say why.
    const tenDaysLater = Date.now() + 10 * 86_400_000;
    const result = await computeNextBestAction(customer, task, tenDaysLater);

    expect(result.awaitingFirstReply).toBe(true);
    expect(result.daysSinceActivity).toBeGreaterThanOrEqual(9);
    const escalate = result.actions.find((a) => a.action === "escalate");
    expect(escalate).toBeDefined();
    expect(escalate!.headline).toMatch(/no staff reply/);
  });

  it("never surfaces another customer's precedent or duplicate", async () => {
    // A closed precedent and a live duplicate, both belonging to `other`.
    await seeded({
      title: "Invoice export times out",
      description: "The invoice export fails with a timeout.",
      status: "closed",
      createdBy: other.id,
      staffReply: "other customer's fix - must not leak",
    });
    await seeded({
      title: "Invoice export timeout",
      description: "Invoice export fails with a timeout again.",
      status: "open",
      createdBy: other.id,
    });
    // The viewer's own unrelated ticket.
    const mine = await seeded({
      title: "Invoice export timeout",
      description: "Invoice export fails with a timeout.",
      status: "open",
      createdBy: customer.id,
    });

    const task = (await storage.getTask(mine.id))!;
    const result = await computeNextBestAction(customer, task);
    const evidence = result.actions.flatMap((a) => a.evidence).join(" ");
    expect(evidence).not.toContain("must not leak");
  });
});
