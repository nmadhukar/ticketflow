/**
 * Ledger retention (Agent Continuity Ledger, Idea 6): delete a ticket's ledger thread once it has
 * not changed for LEDGER_RETENTION_DAYS (default 30, matching the staff-history sweep).
 *
 * Runs beside the conversation sweep in retention.ts: same cadence (start-up + every 6h), never
 * keeps the process alive, one replica (two would delete the same expired threads twice - harmless).
 */
import type { Memory } from '@mastra/memory';
import { ledgerRetentionDays } from './config.ts';
import { LEDGER_RESOURCE } from './store.ts';

const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE = 100;

type LedgerMemory = Pick<Memory, 'listThreads' | 'deleteThread'>;

/**
 * Deletes every ledger thread (resource `ticketflow-ledger`) whose last activity is older than the
 * window, oldest first, and returns how many went. Pure-ish: the memory is passed in, so it is
 * testable with a fake.
 */
export async function deleteExpiredLedgerThreads(
  memory: LedgerMemory,
  days: number = ledgerRetentionDays(),
  now: number = Date.now(),
): Promise<number> {
  const cutoff = now - days * DAY_MS;
  let deleted = 0;
  for (;;) {
    // Always page 0: each pass deletes what it read, so the next oldest moves up.
    const { threads } = await memory.listThreads({
      page: 0,
      perPage: PAGE,
      filter: { resourceId: LEDGER_RESOURCE },
      orderBy: { field: 'updatedAt', direction: 'ASC' },
    });
    const expired = threads.filter((thread) => new Date(thread.updatedAt).getTime() < cutoff);
    for (const thread of expired) {
      await memory.deleteThread(thread.id);
      deleted += 1;
    }
    if (expired.length < threads.length || threads.length < PAGE) return deleted;
  }
}

/** Start-up + every 6h; never keeps the process alive. No-op without a memory. */
export function startLedgerRetentionSweep(memory: LedgerMemory | undefined, days: number = ledgerRetentionDays()) {
  if (!memory) return;
  const sweep = () =>
    deleteExpiredLedgerThreads(memory, days)
      .then((n) => n > 0 && console.info(`[ticketflow-agents] deleted ${n} ledger thread(s) older than ${days} days`))
      .catch((error) => console.warn(`[ticketflow-agents] ledger retention sweep failed [${error instanceof Error ? error.name : 'error'}]`));
  void sweep();
  setInterval(sweep, SWEEP_EVERY_MS).unref();
}
