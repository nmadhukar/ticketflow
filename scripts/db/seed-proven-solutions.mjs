// Seeds ONE closed ticket with a staff-authored fix, so the "proven solutions" tool has a real
// precedent to find in a demo. Idempotent: a second run changes nothing.
//
//   node scripts/db/seed-proven-solutions.mjs
//
// It uses DATABASE_URL (the database owner's connection, e.g. inside the app container). The ticket is
// owned by the seeded eval customer and assigned to the seeded eval agent, so both Studio accounts can
// see it:
//   - the ticket is CLOSED and its fix is a comment by eval-staff (a staff role -> counts as a fix);
//   - the wording matches the recurring "invoice export timeout" problem, so a query about it ranks
//     this ticket first.
//
// Safe to run whenever: the ticket is upserted by number, and the demo comment is added only once.
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const TICKET = {
  ticketNumber: 'TKT-2099-0004',
  title: 'Invoice export times out on month-end',
  description: 'Exporting the monthly invoice report spins for a while, then fails with a timeout.',
  category: 'bug',
  status: 'closed',
  priority: 'high',
};
const FIX = 'Clear the export cache, then retry; a month over 5 MB is the known cause. Verified on 2099-03.';
const CUSTOMER_ID = 'eval-customer';
const STAFF_ID = 'eval-staff';

/** Refuse a remote database that does not say eval/test: these accounts must never appear in a real one. */
function allowCheck(env) {
  const url = env.DATABASE_URL?.trim() ?? '';
  if (!url) throw new Error('DATABASE_URL is required.');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('DATABASE_URL is not a URL.');
  }
  const database = parsed.pathname.replace(/^\//, '');
  const host = parsed.hostname;
  const local = /^(localhost|127\.0\.0\.1|::1|postgres)$/i.test(host);
  if (!local && !/(eval|test)/i.test(database)) {
    throw new Error(`refusing to seed "${database}" on ${host}: name must contain "eval"/"test", or the host must be local.`);
  }
  return url;
}

export async function seed(env = process.env, log = console.log) {
  const url = allowCheck(env);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const users = await client.query('SELECT id FROM users WHERE id = ANY($1::text[])', [[CUSTOMER_ID, STAFF_ID]]);
    const have = new Set(users.rows.map((r) => r.id));
    if (!have.has(CUSTOMER_ID) || !have.has(STAFF_ID)) {
      throw new Error('the eval users are missing: run scripts/db/seed-eval-users.mjs first (eval-customer, eval-staff).');
    }

    const up = await client.query(
      `INSERT INTO tasks (ticket_number, title, description, category, status, priority, assignee_id, assignee_type, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'user', $8)
       ON CONFLICT (ticket_number) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description,
         status = EXCLUDED.status, priority = EXCLUDED.priority, assignee_id = EXCLUDED.assignee_id, updated_at = now()
       RETURNING id`,
      [TICKET.ticketNumber, TICKET.title, TICKET.description, TICKET.category, TICKET.status, TICKET.priority, STAFF_ID, CUSTOMER_ID],
    );
    const taskId = up.rows[0].id;

    // The staff fix, once only (a second run finds it there).
    const existing = await client.query(
      `SELECT id FROM task_comments WHERE task_id = $1 AND user_id = $2 AND content = $3 LIMIT 1`,
      [taskId, STAFF_ID, FIX],
    );
    if (existing.rowCount === 0) {
      await client.query(`INSERT INTO task_comments (task_id, user_id, content) VALUES ($1, $2, $3)`, [taskId, STAFF_ID, FIX]);
    }
    log(`proven-solutions: ${TICKET.ticketNumber} (${TICKET.status}) with a staff fix is in place.`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  seed().catch((error) => {
    console.error(`proven-solutions: ${error.message}`);
    process.exit(1);
  });
}
