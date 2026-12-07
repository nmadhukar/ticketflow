import { describe, it, expect, afterAll, beforeAll } from "@jest/globals";
import { eq, like, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "../../storage/db";
import { tasks, users } from "@shared/schema";
import { findDuplicate } from "../../services/tickets/duplicateDetector";

/** Two fixture customers, created here so the suite does not depend on seed data. */
const CUSTOMER_A = randomUUID();
const CUSTOMER_B = randomUUID();

/**
 * The database half of real-time duplicate detection: the SAME customer's LIVE tickets are compared
 * and the best match is returned. Seeded inside a transaction-like window and removed afterwards; the
 * marker "DUPFIX" in every title is how the cleanup finds exactly these rows.
 */
const row = (overrides: Record<string, unknown> = {}) => ({
  title: "DUPFIX VPN keeps disconnecting every ten minutes",
  description: "My VPN drops every ten minutes and I have to reconnect each time",
  category: "bug",
  status: "open",
  priority: "medium",
  ...overrides,
});

const created: number[] = [];

beforeAll(async () => {
  await db
    .insert(users)
    .values([
      { id: CUSTOMER_A, email: `dup-a-${CUSTOMER_A}@test.local`, name: "Dup A", role: "customer", passwordHash: "x" },
      { id: CUSTOMER_B, email: `dup-b-${CUSTOMER_B}@test.local`, name: "Dup B", role: "customer", passwordHash: "x" },
    ] as never)
    .onConflictDoNothing();
});

async function seed(number: string, createdBy: string, overrides: Record<string, unknown> = {}) {
  await db.delete(tasks).where(eq(tasks.ticketNumber, number));
  const [t] = await db
    .insert(tasks)
    .values({ ticketNumber: number, createdBy, ...row(overrides) } as never)
    .returning({ id: tasks.id });
  created.push(t.id);
  return t.id;
}

afterAll(async () => {
  await db.delete(tasks).where(like(tasks.ticketNumber, "TKT-DUPTEST-%"));
  await db.delete(users).where(inArray(users.id, [CUSTOMER_A, CUSTOMER_B]));
});

describe("duplicate detection: the database query", () => {
  it("finds the customer's own live ticket that reports the same problem", async () => {
    const parentId = await seed("TKT-DUPTEST-0001", CUSTOMER_A);
    const childId = await seed("TKT-DUPTEST-0002", CUSTOMER_A);
    const otherId = await seed("TKT-DUPTEST-0003", CUSTOMER_A, {
      title: "DUPFIX March invoice charged twice",
      description: "The March invoice charged me twice for the same seat",
      category: "support",
    });

    const child = (await db.select().from(tasks).where(eq(tasks.id, childId)))[0];
    const match = await findDuplicate(child);

    expect(match).not.toBeNull();
    expect(match!.parent.id).toBe(parentId);
    expect(match!.parent.ticketNumber).toBe("TKT-DUPTEST-0001");
    expect(match!.similarity).toBeGreaterThanOrEqual(0.5);

    // The unrelated ticket is not a duplicate of the child.
    const other = (await db.select().from(tasks).where(eq(tasks.id, otherId)))[0];
    const unrelated = await findDuplicate({ ...other, id: other.id, title: other.title, description: other.description });
    expect(unrelated?.parent.id).not.toBe(parentId);
  });

  it("never matches another customer's ticket, even with identical text", async () => {
    await seed("TKT-DUPTEST-0001", CUSTOMER_A);
    const bId = await seed("TKT-DUPTEST-0004", CUSTOMER_B);
    const b = (await db.select().from(tasks).where(eq(tasks.id, bId)))[0];
    const match = await findDuplicate(b);
    expect(match).toBeNull();
  });

  it("does not use a resolved parent: it is not a tracker any more", async () => {
    await seed("TKT-DUPTEST-0001", CUSTOMER_A, { status: "resolved" });
    const childId = await seed("TKT-DUPTEST-0002", CUSTOMER_A);
    const child = (await db.select().from(tasks).where(eq(tasks.id, childId)))[0];
    expect(await findDuplicate(child)).toBeNull();
  });
});
