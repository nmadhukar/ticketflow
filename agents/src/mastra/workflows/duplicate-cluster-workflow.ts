/**
 * The QUEUE-level duplicate digest: one run over the open queue that finds tickets reporting the
 * same problem and words ONE card per cluster, naming the tracker the rest should follow.
 *
 * WHY. The per-ticket agents help with one ticket at a time. The expensive part of a helpdesk is
 * the same problem arriving seven times (one outage, one broken export), which shows up as seven
 * threads and seven replies. `check_duplicate` (the app's create-time rule) already says when a NEW
 * ticket repeats an OLD one; this workflow applies that same rule to the whole open queue at once,
 * newest page first, so a manager can merge/close the duplicates before answering each one.
 *
 * WHAT DECIDES A CLUSTER. Not the model: `duplicate-clusters.ts` (the same normalisation and overlap
 * coefficient as the app's duplicateMatch.ts) groups the tickets, and the tracker is the oldest.
 * The card is composed from that data - "these tickets are one issue, follow TKT-... for updates" -
 * so a queue always produces the same words, and no wording can ever invent a link.
 *
 * WHAT IT WRITES. NOTHING. Step `link-duplicates` is the only one that could, and it is a
 * deliberate no-op: merging is the app's decision (duplicateDetector.ts markDuplicate, behind staff
 * permissions), and a workflow running under an API key must not move tickets. When an app-side
 * merge endpoint exists, this step is the one place to call it.
 *
 * NO MODEL ANYWHERE. Step 1 calls list_tickets directly (digest-tools.ts), step 3 composes the
 * words from the cluster data. The first live run proved why: a model with no run behind it had no
 * tools, spent the turn re-reading tickets, and produced nothing. The digest is a report of a
 * decision already made, so it needs a tool and a formatter, not a language model - and it works
 * with no model key at all.
 *
 * WHO IT SEES. The run the caller passes: a live run sees that person's queue, and Studio (no run)
 * falls back to its seeded eval account (mcp.ts). The app still authorises every call with the one
 * visibility rule (server/permissions/ticketAccess.ts).
 */
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { listVisibleTicketPage } from '../digest-tools.ts';
import {
  clusterTickets,
  MAX_DIGEST_CLUSTERS,
  type DuplicateCluster,
  type QueueTicket,
} from './duplicate-clusters.ts';

/** The statuses work is still open in. Filtered HERE, from the statuses the tool returned. */
export const LIVE_STATUSES = ['open', 'in_progress', 'on_hold'] as const;

/** What a caller may ask for. Every field optional, so a bare Run works. */
export const digestInput = z.object({
  limit: z.number().int().min(2).max(500).optional().describe('How many live tickets to read (default 200)'),
  category: z.string().trim().min(1).max(50).optional().describe('Only this category'),
  maxClusters: z.number().int().min(1).max(MAX_DIGEST_CLUSTERS).optional().describe('At most this many clusters in the digest'),
});

const collected = z.object({
  tickets: z.array(
    z.object({
      ticketNumber: z.string(),
      title: z.string(),
      description: z.string(),
      category: z.string(),
      status: z.string(),
      priority: z.string(),
      createdAt: z.string(),
    }),
  ),
  maxClusters: z.number().int(),
});

const clustered = z.object({
  tickets: collected.shape.tickets,
  /** How many open tickets were read, before clustering (the digest's totalOpen). */
  liveTickets: z.number().int(),
  clusters: z.array(
    z.object({
      tracker: z.string(),
      members: z.array(z.string()),
      similarity: z.number(),
      statuses: z.array(z.string()),
    }),
  ),
});

const digest = z.object({
  totalOpen: z.number().int(),
  clusters: clustered.shape.clusters,
  summary: z.string(),
  /** The card text per cluster, in the same order. Empty when there is nothing to merge. */
  cards: z.array(z.string()),
});

/** One list_tickets page: the tool returns JSON text, which is the only thing this step trusts. */
export function readListPage(chunk: unknown): { tickets: QueueTicket[]; hasMore: boolean; found: boolean } {
  const texts: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    const content = record.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          texts.push((part as { text: string }).text);
        }
      }
    }
    for (const child of Object.values(record)) visit(child, depth + 1);
  };
  visit(chunk, 0);

  for (const text of texts) {
    const start = text.indexOf('{');
    if (start === -1) continue;
    try {
      const parsed = JSON.parse(text.slice(start)) as { tickets?: unknown; hasMore?: unknown };
      if (!Array.isArray(parsed.tickets)) continue;
      const tickets = parsed.tickets
        .map((row) => row as Record<string, unknown>)
        .filter((row) => typeof row.ticketNumber === 'string')
        .map((row) => ({
          ticketNumber: String(row.ticketNumber),
          title: typeof row.title === 'string' ? row.title : '',
          description: typeof row.description === 'string' ? row.description : '',
          category: typeof row.category === 'string' ? row.category : '',
          status: typeof row.status === 'string' ? row.status : '',
          priority: typeof row.priority === 'string' ? row.priority : '',
          createdAt: typeof row.createdAt === 'string' ? row.createdAt : '',
        }));
      return { tickets, hasMore: parsed.hasMore === true, found: true };
    } catch {
      // A non-JSON page is not a ticket list; try the next text part.
    }
  }
  return { tickets: [], hasMore: false, found: false };
}

/** Page size for one list_tickets call (the tool's maximum). */
export const PAGE_SIZE = 100;
/** A digest reads at most this many rows per status: an open queue bigger than this is not a page. */
export const MAX_SCANNED_ROWS = 500;
/** How many live tickets a digest collects when the caller does not say. */
export const DEFAULT_DIGEST_LIMIT = 200;

/**
 * The exact call one page makes. A status is REQUIRED here: the tool reads ONE status per call, and
 * mixing them in a page is what dropped tickets (see collectQueue). Only the filters the tool
 * documents are sent, with the types it validates.
 */
export function pageFilters(
  input: { category?: string },
  status: string,
  offset: number,
): Record<string, unknown> {
  return { status, limit: PAGE_SIZE, offset, ...(input.category ? { category: input.category } : {}) };
}

/** One page, read straight from the tool and parsed here (digest-tools.ts). */
// eslint-disable-next-line prefer-const -- reassigned by __setPageReaderForTests only.
let pageReader = (filters: Record<string, unknown>, requestContext: unknown) =>
  listVisibleTicketPage(filters, requestContext);

/**
 * Replaces the tool call for a test, so the paging walk is proven without MCP or a database.
 * `null` restores the real reader. Not used in production.
 */
export function __setPageReaderForTests(reader: typeof pageReader | null): void {
  pageReader = reader ?? ((filters, requestContext) => listVisibleTicketPage(filters, requestContext));
}

async function readListPageOnce(filters: Record<string, unknown>, requestContext: unknown): Promise<ReturnType<typeof readListPage>> {
  return readListPage(await pageReader(filters, requestContext));
}

/** Step 1: read the queue with the real tool. */
export const collectQueue = createStep({
  id: 'collect-queue',
  description:
    'Reads the visible queue (list_tickets), page by page, and keeps the tickets that are still open. ' +
    'No status filter is sent: the statuses are filtered here, so a label the tool does not take cannot silently empty the digest.',
  inputSchema: digestInput,
  outputSchema: collected,
  execute: async ({ inputData, requestContext }) => {
    const limit = inputData.limit ?? DEFAULT_DIGEST_LIMIT;
    const maxClusters = inputData.maxClusters ?? MAX_DIGEST_CLUSTERS;
    const live = new Set<string>(LIVE_STATUSES);
    const tickets: QueueTicket[] = [];
    const seen = new Set<string>();
    // The queue is one status at a time (list_tickets takes ONE status), so the pages are read per
    // live status. Without this every page was the whole table: the newest 25 rows were mostly
    // closed tickets, the live ones were filtered out locally, and page 2 was never asked for -
    // three just-created tickets came back as two.
    let scanned = 0;
    for (const status of LIVE_STATUSES) {
      for (let offset = 0; offset < limit && scanned < MAX_SCANNED_ROWS; offset += PAGE_SIZE) {
        const page = await readListPageOnce(pageFilters(inputData, status, offset), requestContext);
        if (!page.found) {
          throw new Error(`collect-queue: list_tickets returned no ${status} page (the tool failed or is unreachable)`);
        }
        scanned += page.tickets.length;
        for (const ticket of page.tickets) {
          if (seen.has(ticket.ticketNumber)) continue;
          seen.add(ticket.ticketNumber);
          if (!live.has(ticket.status)) continue;
          tickets.push(ticket);
          if (tickets.length >= limit) break;
        }
        if (!page.hasMore || tickets.length >= limit) break;
      }
      if (tickets.length >= limit) break;
    }
    return { tickets, maxClusters };
  },
});

/** Step 2: group them. Deterministic (duplicate-clusters.ts), so the manager can re-run it. */
export const clusterQueue = createStep({
  id: 'cluster-queue',
  description: 'Groups tickets that report the same problem. The rule is the app\'s duplicate detector.',
  inputSchema: collected,
  outputSchema: clustered,
  execute: async ({ inputData }) => {
    const clusters = clusterTickets(inputData.tickets).slice(0, inputData.maxClusters);
    return {
      tickets: inputData.tickets,
      liveTickets: inputData.tickets.length,
      clusters: clusters.map((cluster: DuplicateCluster) => ({
        tracker: cluster.tracker.ticketNumber,
        members: cluster.members.map((member) => member.ticketNumber),
        similarity: cluster.similarity,
        statuses: cluster.statuses,
      })),
    };
  },
});

/**
 * Step 3: word the digest and one card per cluster.
 *
 * NO MODEL. The digest is a report of a decision that is already made, so wording it is a
 * formatting job: a model here could only reword, and the first live run showed what a model with
 * tools does instead (it went looking for tickets). Composing the text from the cluster data also
 * means the digest works with no model key at all, and that the same queue always produces the same
 * words - which is what a manager reviewing it wants.
 */
export const writeDigest = createStep({
  id: 'write-digest',
  description: 'Composes the manager digest and one "keep this tracker" card per cluster. No model, no reads.',
  inputSchema: clustered,
  outputSchema: digest,
  execute: async ({ inputData }) => {
    const clusters = clusterTickets(inputData.tickets).slice(0, inputData.clusters.length);
    if (clusters.length === 0) {
      return {
        totalOpen: inputData.liveTickets,
        clusters: [],
        summary: `No duplicate clusters among ${inputData.liveTickets} open ticket(s).`,
        cards: [],
      };
    }
    const covered = clusters.reduce((total, cluster) => total + cluster.members.length, 0);
    const summary =
      `${clusters.length} cluster(s) cover ${covered} open ticket(s): ` +
      clusters.map((cluster) => `${cluster.tracker.ticketNumber} keeps ${cluster.members.length - 1}`).join(', ') +
      '. Merging each cluster onto its tracker removes the duplicate threads without losing a report.';
    const cards = clusters.map((cluster) => {
      const followers = cluster.members.slice(1).map((member) => member.ticketNumber);
      return (
        `${cluster.tracker.ticketNumber} "${cluster.tracker.title}": ` +
        `${followers.join(', ')} report the same problem; follow ${cluster.tracker.ticketNumber} for updates.`
      );
    });
    return {
      totalOpen: inputData.liveTickets,
      clusters: inputData.clusters,
      summary,
      cards,
    };
  },
});

/**
 * Step 4: the link, deliberately closed.
 *
 * Linking a duplicate is a WRITE, and its one correct implementation is the app's
 * duplicateDetector.ts markDuplicate (history, comment, Teams, permissions). This workflow runs
 * under an API key, so it reports what it WOULD link and changes nothing; the digest is the
 * manager's cue. Keeping the step means the shape is here when the app exposes a merge endpoint,
 * and the output is honest today: nothing was closed.
 */
const linkDuplicates = createStep({
  id: 'link-duplicates',
  description: 'Reports the links it would make. Writes nothing: merging stays a staff decision in the app.',
  inputSchema: digest,
  outputSchema: digest.extend({ linked: z.number().int(), note: z.string(), cards: z.array(z.string()) }),
  execute: async ({ inputData }) => ({
    ...inputData,
    linked: 0,
    note:
      inputData.clusters.length === 0
        ? 'nothing to link'
        : `${inputData.clusters.length} cluster(s) ready for a manager to merge; this workflow never writes.`,
  }),
});

export const duplicateClusterDigest = createWorkflow({
  id: 'duplicate-cluster-digest',
  description:
    'One run over the open queue: group tickets that report the same problem (the app\'s duplicate rule) and word one card per cluster.',
  inputSchema: digestInput,
  outputSchema: digest.extend({ linked: z.number().int(), note: z.string(), cards: z.array(z.string()) }),
})
  .then(collectQueue)
  .then(clusterQueue)
  .then(writeDigest)
  .then(linkDuplicates)
  .commit();
