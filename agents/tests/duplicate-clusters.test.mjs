/**
 * The duplicate-cluster digest, without a database or a model.
 *
 * The clustering rule is what a manager acts on ("these seven are one issue"), so it is proven
 * here: the same word normalisation and overlap coefficient the app's create-time duplicate
 * detector uses (server/services/tickets/duplicateMatch.ts), so a cluster this digest calls one
 * issue is a pair the app would also have linked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  clusterLine,
  clusterSimilarity,
  clusterTickets,
  clusterWords,
  digestBody,
  DUPLICATE_CLUSTER_MIN_SIMILARITY,
  MAX_DIGEST_CLUSTERS,
} from '../src/mastra/workflows/duplicate-clusters.ts';

const ticket = (ticketNumber, title, description, createdAt, status = 'open') => ({
  ticketNumber,
  title,
  description,
  category: 'billing',
  status,
  priority: 'medium',
  createdAt,
});

const INVOICE_A = ticket('TKT-2099-0101', 'Invoice export times out', 'The invoice export fails with a timeout at month end.', '2099-01-01T09:00:00.000Z');
const INVOICE_B = ticket('TKT-2099-0102', 'Invoice export timeout', 'Invoice export fails with a timeout again.', '2099-01-02T09:00:00.000Z');
const INVOICE_C = ticket('TKT-2099-0103', 'Export times out for invoices', 'Invoice export is failing with timeout.', '2099-01-03T09:00:00.000Z');
const SSO = ticket('TKT-2099-0104', 'SSO login loop', 'After a password reset the SSO login loops back to sign in.', '2099-01-04T09:00:00.000Z');
const PRINTER = ticket('TKT-2099-0105', 'Printer offline', 'The office printer is offline on the second floor.', '2099-01-05T09:00:00.000Z');

test('the comparison words drop fillers, numbers and dates, as the app does', () => {
  const words = clusterWords('Invoice export fails at 14:30 today, again', 'The invoice export is failing');
  assert.deepEqual([...words].sort(), ['export', 'failing', 'fails', 'invoice']);
});

test('similarity is the overlap coefficient: contained text scores 1, unrelated scores 0', () => {
  assert.equal(clusterSimilarity(clusterWords('invoice export timeout', ''), clusterWords('invoice export timeout', 'again')), 1);
  assert.equal(clusterSimilarity(clusterWords('invoice export', ''), clusterWords('printer offline', '')), 0);
  assert.equal(clusterSimilarity(new Set(), clusterWords('invoice', '')), 0);
});

test('three reports of one problem become ONE cluster, tracker = the oldest', () => {
  const clusters = clusterTickets([INVOICE_B, INVOICE_A, INVOICE_C, SSO, PRINTER]);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].tracker.ticketNumber, INVOICE_A.ticketNumber);
  assert.deepEqual(clusters[0].members.map((member) => member.ticketNumber), [
    INVOICE_A.ticketNumber,
    INVOICE_B.ticketNumber,
    INVOICE_C.ticketNumber,
  ]);
});

test('a single ticket is never a cluster, and an empty queue is empty', () => {
  assert.deepEqual(clusterTickets([SSO]), []);
  assert.deepEqual(clusterTickets([]), []);
  assert.deepEqual(clusterTickets([SSO, PRINTER]), []);
});

test('the biggest cluster comes first, so the most expensive mess is on top', () => {
  const pairA = ticket('TKT-2099-0201', 'VPN drops every hour', 'The VPN disconnects hourly on the laptop.', '2099-02-01T09:00:00.000Z');
  const pairB = ticket('TKT-2099-0202', 'VPN disconnects hourly', 'VPN drops every hour.', '2099-02-02T09:00:00.000Z');
  const clusters = clusterTickets([pairA, pairB, INVOICE_A, INVOICE_B, INVOICE_C]);
  assert.equal(clusters.length, 2);
  assert.equal(clusters[0].members.length, 3, 'the invoice cluster is bigger');
  assert.equal(clusters[0].tracker.ticketNumber, INVOICE_A.ticketNumber);
});

test('the weakest link inside a cluster is the cluster\'s confidence', () => {
  const clusters = clusterTickets([INVOICE_A, INVOICE_B]);
  assert.equal(clusters.length, 1);
  assert.ok(clusters[0].similarity >= DUPLICATE_CLUSTER_MIN_SIMILARITY);
  assert.ok(clusters[0].similarity <= 1);
});

test('a resolved member stays in the cluster and its status is reported, never hidden', () => {
  const resolved = ticket('TKT-2099-0106', 'Invoice export timeout', 'Invoice export fails with timeout.', '2099-01-06T09:00:00.000Z', 'resolved');
  const clusters = clusterTickets([INVOICE_A, INVOICE_B, resolved]);
  assert.equal(clusters.length, 1);
  assert.ok(clusters[0].statuses.includes('resolved'));
});

test('the digest body names the tracker, its followers and the similarity', () => {
  const [cluster] = clusterTickets([INVOICE_A, INVOICE_B, INVOICE_C]);
  const line = clusterLine(cluster);
  assert.match(line, new RegExp(`^${INVOICE_A.ticketNumber} "Invoice export times out"`));
  assert.match(line, new RegExp(`${INVOICE_B.ticketNumber}, ${INVOICE_C.ticketNumber}`));
  assert.match(line, /similarity \d/);
  assert.equal(digestBody([cluster]).split('\n').length, 1);
});

test('a digest is a page, not the whole queue', () => {
  // Twelve DIFFERENT problems, each reported twice: twelve clusters, and the digest shows ten.
  const topics = [
    ['printer', 'Printer offline', 'The printer is offline'],
    ['vpn', 'VPN drops', 'The VPN drops hourly'],
    ['sso', 'SSO loop', 'The SSO login loops'],
    ['invoice', 'Invoice export timeout', 'Invoice export fails'],
    ['payroll', 'Payroll export missing', 'Payroll export is missing'],
    ['laptop', 'Laptop battery swelling', 'Laptop battery is swelling'],
    ['wifi', 'Wifi keeps disconnecting', 'Wifi disconnects constantly'],
    ['badge', 'Badge reader broken', 'Badge reader is broken'],
    ['scanner', 'Scanner jam', 'Scanner jams on duplex'],
    ['mailbox', 'Mailbox quota full', 'Mailbox quota is full'],
    ['phone', 'Phone handset dead', 'Phone handset is dead'],
    ['dock', 'Dock flickers', 'Dock flickers on second monitor'],
  ];
  const many = topics.flatMap(([, title, description], index) =>
    [0, 1].map((copy) =>
      ticket(
        `TKT-2099-1${String(index).padStart(2, '0')}${copy}`,
        title,
        `${description} ${copy === 0 ? 'since monday' : 'again'}.`,
        `2099-03-${String(index * 2 + copy + 1).padStart(2, '0')}T09:00:00.000Z`,
      ),
    ),
  );
  const clusters = clusterTickets(many);
  assert.equal(clusters.length, topics.length, 'each topic is its own cluster');
  assert.equal(digestBody(clusters).split('\n').length, MAX_DIGEST_CLUSTERS);
});

test('the copied rule is the app\'s own, in step (scripts/sync-duplicate-clusters.mjs)', () => {
  // The app image ships only the app tree and this package ships only this one, so the rule lives
  // in both; a drift here would mean the digest and the duplicate detector disagree. The copy has a
  // GENERATED banner, and the two interfaces are written `type` there so the app type-checks in
  // isolation (server/tsconfig.json has no `isolatedModules`); nothing else may differ.
  const appType = (text) =>
    text
      .replace('export interface QueueTicket {', 'export type QueueTicket = {')
      .replace('export interface DuplicateCluster {', 'export type DuplicateCluster = {');
  const copy = readFileSync(new URL('../../server/mastra/duplicate-clusters.ts', import.meta.url), 'utf8');
  const own = readFileSync(new URL('../src/mastra/workflows/duplicate-clusters.ts', import.meta.url), 'utf8');
  assert.ok(copy.endsWith(appType(own)), 'run: node scripts/sync-duplicate-clusters.mjs');
  assert.ok(copy.length > own.length, 'the copy keeps its generated-by banner');
});

/**
 * Step 1 reads the queue through the REAL tool call, so its page reader is tested on the shape a
 * Mastra tool result really has: { content: [{ type: 'text', text: '<json>' }] }. A page the tool
 * did not return must be a FAILURE (the step throws), never an empty queue that reads as
 * "no duplicates".
 */
const { readListPage } = await import('../src/mastra/workflows/duplicate-cluster-workflow.ts');

const toolResult = (payload) => ({ content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }] });

test('reads a list_tickets page out of the tool result', () => {
  const page = readListPage(
    toolResult({
      tickets: [
        { ticketNumber: 'TKT-2099-0501', title: 'Invoice export timeout', description: 'Fails.', category: 'billing', status: 'open', priority: 'high', createdAt: '2099-05-01T09:00:00.000Z' },
      ],
      hasMore: true,
    }),
  );
  assert.equal(page.found, true);
  assert.equal(page.hasMore, true);
  assert.equal(page.tickets.length, 1);
  assert.equal(page.tickets[0].ticketNumber, 'TKT-2099-0501');
});

test('a nested tool result is still found', () => {
  const page = readListPage({ messages: [{ role: 'tool', content: toolResult({ tickets: [{ ticketNumber: 'TKT-2099-0502' }], hasMore: false }).content }] });
  assert.equal(page.found, true);
  assert.equal(page.tickets[0].title, '', 'a missing field is empty, never invented');
});

test('prose or an error is NOT a page: the step must fail, not report an empty queue', () => {
  assert.equal(readListPage(toolResult('No tickets were found for this filter.')).found, false);
  assert.equal(readListPage(toolResult({ error: 'FORBIDDEN' })).found, false);
  assert.equal(readListPage(undefined).found, false);
  assert.equal(readListPage({ text: 'I called list_tickets.' }).found, false);
});
