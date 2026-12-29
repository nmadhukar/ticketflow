/**
 * Ledger retention (agents/src/mastra/ledger/retention.ts): ledger threads (resource
 * `ticketflow-ledger`) older than LEDGER_RETENTION_DAYS (30 default) are deleted; younger ones and
 * another resource are kept. Proven with a fake memory, no store.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deleteExpiredLedgerThreads } from '../src/mastra/ledger/retention.ts';
import { ledgerRetentionDays } from '../src/mastra/ledger/config.ts';
import { LEDGER_RESOURCE } from '../src/mastra/ledger/store.ts';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-28T12:00:00Z');

function ledgerMemory(rows) {
  let threads = rows.map(({ id, age, resourceId = LEDGER_RESOURCE }) => ({
    id,
    resourceId,
    updatedAt: new Date(NOW - age * DAY).toISOString(),
  }));
  const deleted = [];
  return {
    deleted,
    listCalls: [],
    memory: {
      listThreads: async (args) => {
        const filter = args?.filter?.resourceId;
        if (filter) {
          if (!(globalThis.__seenFilter)) globalThis.__seenFilter = [];
          globalThis.__seenFilter.push(filter);
        }
        const matched = threads
          .filter((t) => !filter || t.resourceId === filter)
          .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
          .slice(0, args?.perPage ?? 100);
        return { threads: matched };
      },
      deleteThread: async (id) => {
        deleted.push(id);
        threads = threads.filter((t) => t.id !== id);
      },
    },
  };
}

test('ledger retention defaults to 30 days and reads LEDGER_RETENTION_DAYS', () => {
  assert.equal(ledgerRetentionDays({}), 30);
  assert.equal(ledgerRetentionDays({ LEDGER_RETENTION_DAYS: '14' }), 14);
  assert.equal(ledgerRetentionDays({ LEDGER_RETENTION_DAYS: '0' }), 30, 'out of range falls back to 30');
});

test('deletes ledger threads idle longer than the window, keeps the rest, never touches another resource', async () => {
  const { memory, deleted } = ledgerMemory([
    { id: 'ticket:1', age: 31 },
    { id: 'ticket:2', age: 29 },
    { id: 'ticket:3', age: 45 },
    { id: 'ticket:4', age: 1 },
    { id: 'ticket:5', age: 30.5 },
    { id: 'u:staff-1:conv', age: 90, resourceId: 'user:staff-1' },
  ]);
  globalThis.__seenFilter = [];
  const n = await deleteExpiredLedgerThreads(memory, 30, NOW);
  assert.equal(n, 3);
  assert.deepEqual(deleted.sort(), ['ticket:1', 'ticket:3', 'ticket:5']);
  assert.ok(globalThis.__seenFilter.every((f) => f === LEDGER_RESOURCE), 'the query is scoped to the ledger resource');
  delete globalThis.__seenFilter;
});

test('works through more than one page', async () => {
  const rows = Array.from({ length: 250 }, (_, i) => ({ id: `ticket:${i}`, age: 40 }));
  rows.push({ id: 'ticket:young', age: 2 });
  const { memory, deleted } = ledgerMemory(rows);
  assert.equal(await deleteExpiredLedgerThreads(memory, 30, NOW), 250);
  assert.equal(deleted.length, 250);
});
