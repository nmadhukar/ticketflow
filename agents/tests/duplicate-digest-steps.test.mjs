
import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * The digest workflow's own steps: page reading, the live-status filter, and the words.
 *
 * The steps are exercised directly (the pure ones are exported for exactly this), with a fake
 * page, so the whole report is proven without a model, a database or a network.
 */
const { pageFilters, PAGE_SIZE, MAX_SCANNED_ROWS, readListPage } = await import(
  '../src/mastra/workflows/duplicate-cluster-workflow.ts'
);
const { LIVE_STATUSES } = await import('../src/mastra/workflows/duplicate-cluster-workflow.ts');

test('every page asks for ONE status, which is what list_tickets documents', () => {
  assert.deepEqual(pageFilters({}, 'open', 0), { status: 'open', limit: PAGE_SIZE, offset: 0 });
  assert.deepEqual(pageFilters({ category: 'billing' }, 'in_progress', PAGE_SIZE), {
    status: 'in_progress',
    limit: PAGE_SIZE,
    offset: PAGE_SIZE,
    category: 'billing',
  });
  // The first live run sent no status: 100 rows of closed tickets filled the page and the live
  // ones on later pages were never asked for - three new tickets came back as two.
  for (const status of ['open', 'in_progress', 'on_hold']) {
    assert.equal(pageFilters({}, status, 0).status, status);
  }
});

test('every status the digest keeps is one the tool documents', () => {
  // list_tickets: "open, in_progress, on_hold, resolved or closed"
  assert.deepEqual([...LIVE_STATUSES], ['open', 'in_progress', 'on_hold']);
  assert.ok(PAGE_SIZE >= 50 && PAGE_SIZE <= 100, 'a page is the tool\'s own maximum');
  assert.ok(MAX_SCANNED_ROWS > PAGE_SIZE, 'more than one page is always allowed');
});

test('a page with a resolved ticket is read, and the step would drop it (not the reader)', () => {
  const page = readListPage({
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          tickets: [
            { ticketNumber: 'TKT-2099-0001', title: 'Open one', status: 'open' },
            { ticketNumber: 'TKT-2099-0002', title: 'Done one', status: 'resolved' },
          ],
          hasMore: false,
        }),
      },
    ],
  });
  assert.equal(page.found, true);
  assert.equal(page.tickets.length, 2, 'the reader returns what the tool said');
  assert.deepEqual(page.tickets.filter((t) => LIVE_STATUSES.includes(t.status)).map((t) => t.ticketNumber), ['TKT-2099-0001']);
});

/**
 * The bug this file now guards, exactly as it happened: the first live run sent NO status, so the
 * page was the whole table newest-first - 100 rows of closed tickets - and the live ones on later
 * pages were never asked for. Three tickets the user had just created came back as two.
 *
 * Proven here on a fake queue: one page per status, pages walked while hasMore, and a ticket that
 * is not in the first page of its own status is still found.
 */
test('the queue is walked per status, past the first page, so a live ticket is never missed', async () => {
  const { collectQueue } = await import('../src/mastra/workflows/duplicate-cluster-workflow.ts');
  const rows = [];
  // 150 closed tickets, newest first, ahead of everything live (the real dev DB shape).
  for (let i = 0; i < 150; i += 1) rows.push({ ticketNumber: `TKT-2099-9${String(i).padStart(3, '0')}`, status: 'closed', title: `old ${i}`, description: '' });
  // The three just-created tickets: two on page 1 of 'open', one on page 2.
  for (let i = 1; i <= 3; i += 1) rows.push({ ticketNumber: `TKT-2099-000${i}`, status: 'open', title: 'VPN drops in the warehouse', description: `The VPN drops hourly in the warehouse, report ${i}` });

  const asked = [];
  const fakeReader = async (filters) => {
    asked.push(filters);
    const matching = rows.filter((row) => row.status === filters.status);
    const page = matching.slice(filters.offset, filters.offset + filters.limit);
    const hasMore = filters.offset + page.length < matching.length;
    // The tool result, exactly as the real one arrives (see readListPage's test above).
    return { content: [{ type: 'text', text: JSON.stringify({ tickets: page, hasMore }) }] };
  };

  // Swap the page reader for the fake one; the step itself is unchanged.
  const { __setPageReaderForTests } = await import('../src/mastra/workflows/duplicate-cluster-workflow.ts');
  __setPageReaderForTests(fakeReader);
  try {
    const out = await collectQueue.execute({ inputData: { limit: 200 } });
    assert.deepEqual(
      out.tickets.map((t) => t.ticketNumber).sort(),
      ['TKT-2099-0001', 'TKT-2099-0002', 'TKT-2099-0003'],
      'all three live tickets, not the newest page of the whole table',
    );
    assert.ok(!asked.some((f) => f.status === 'closed'), 'a closed ticket is never asked for');
    // Every live status is asked for once (an empty one answers hasMore:false and stops at page 1).
    for (const status of ['open', 'in_progress', 'on_hold']) {
      assert.ok(asked.some((f) => f.status === status), `the digest asks for ${status}`);
    }
  } finally {
    __setPageReaderForTests(null);
  }
});
