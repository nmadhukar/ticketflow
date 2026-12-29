/**
 * Debounced ticket-ledger updates (Agent Continuity Ledger, Idea 6).
 *
 * A ticket can change several times in one burst (save + comment + assignee). Each event calls
 * `scheduleLedgerUpdate(id)`; this module turns the burst into ONE ledger run per ticket:
 *
 *   - DEBOUNCE 2s: a later event inside the window resets the timer.
 *   - MAX-DELAY 10s: a stream that keeps resetting still fires once, so a ticket is never starved.
 *   - SINGLE-FLIGHT per ticket: one run at a time; an event that arrives during a run marks the
 *     ticket dirty and the run is repeated once the first one resolves.
 *   - unref'd timers: a pending timer never keeps the process (or Jest) alive.
 *   - NEVER THROWS into the caller: a failed ledger run is logged by error type only.
 *   - `cancelLedgerUpdates()` on shutdown clears every pending timer.
 *
 * The real `fire` is `./ledgerClient.requestLedgerUpdate`; tests inject their own `fire`,
 * `setTimeout`/`clearTimeout` and `now` to prove the timings without waiting.
 */

/** Debounce window: a burst inside this is one run. */
export const LEDGER_DEBOUNCE_MS = 2000;
/** Hard cap from the first event in a burst: the run fires at the latest this long after it. */
export const LEDGER_MAX_DELAY_MS = 10_000;

export interface LedgerSchedulerDeps {
  /** Schedules the actual ledger run for one ticket. Must never throw; rejections are swallowed. */
  fire: (ticketId: number) => Promise<void> | void;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  now?: () => number;
  debounceMs?: number;
  maxDelayMs?: number;
}

export interface LedgerScheduler {
  /** Called on every ticket event. Returns immediately; the run happens after the debounce. */
  schedule: (ticketId: number) => void;
  /** Clears every pending timer (shutdown). Does not wait for a run already in flight. */
  cancelAll: () => void;
  /** Number of tickets with a pending timer (tests). */
  pendingCount: () => number;
  /** True while a run for this ticket is in flight (tests). */
  isRunning: (ticketId: number) => boolean;
}

export function createLedgerScheduler(deps: LedgerSchedulerDeps): LedgerScheduler {
  const setT = deps.setTimeout ?? setTimeout;
  const clearT = deps.clearTimeout ?? clearTimeout;
  const now = deps.now ?? Date.now;
  const debounceMs = deps.debounceMs ?? LEDGER_DEBOUNCE_MS;
  const maxDelayMs = deps.maxDelayMs ?? LEDGER_MAX_DELAY_MS;

  const pending = new Map<number, { timer: ReturnType<typeof setTimeout>; firstAt: number }>();
  const running = new Set<number>();
  const dirty = new Set<number>();

  /** Arms the timer for a ticket: debounce from now, never past maxDelay from the first event. */
  function arm(ticketId: number, firstAt: number): void {
    const due = Math.min(now() + debounceMs, firstAt + maxDelayMs);
    const delay = Math.max(0, due - now());
    const timer = setT(() => {
      pending.delete(ticketId);
      void run(ticketId);
    }, delay);
    // A pending ledger timer must never hold the process open (or Jest's event loop).
    (timer as { unref?: () => void }).unref?.();
    pending.set(ticketId, { timer, firstAt });
  }

  async function run(ticketId: number): Promise<void> {
    if (running.has(ticketId)) {
      // One run per ticket at a time: remember that another event arrived and repeat afterwards.
      dirty.add(ticketId);
      return;
    }
    running.add(ticketId);
    try {
      await deps.fire(ticketId);
    } catch (error) {
      console.error(`ledger update failed [${error instanceof Error ? error.name : "error"}]`);
    } finally {
      running.delete(ticketId);
      if (dirty.delete(ticketId)) schedule(ticketId);
    }
  }

  function schedule(ticketId: number): void {
    if (!Number.isInteger(ticketId) || ticketId <= 0) return;
    const existing = pending.get(ticketId);
    if (existing) {
      clearT(existing.timer);
      // Debounce: reset the timer, but keep the original first-event time for the max-delay cap.
      arm(ticketId, existing.firstAt);
      return;
    }
    arm(ticketId, now());
  }

  function cancelAll(): void {
    pending.forEach((entry) => clearT(entry.timer));
    pending.clear();
    // A run that is already in flight cannot be cancelled; it ends on its own and its dirty flag is
    // left alone so a shutdown does not silently drop a needed re-run.
  }

  return {
    schedule,
    cancelAll,
    pendingCount: () => pending.size,
    isRunning: (ticketId: number) => running.has(ticketId),
  };
}

/**
 * The process-wide scheduler used by the ticket hooks. `fire` is loaded lazily so importing this
 * module (routes, tests) never pulls in the database or the assistant configuration.
 */
let defaultScheduler: LedgerScheduler | undefined;

function getDefaultScheduler(): LedgerScheduler {
  defaultScheduler ??= createLedgerScheduler({
    fire: async (ticketId) => {
      const { requestLedgerUpdate } = await import("./ledgerClient");
      await requestLedgerUpdate(ticketId);
    },
  });
  return defaultScheduler;
}

export function scheduleLedgerUpdate(ticketId: number): void {
  getDefaultScheduler().schedule(ticketId);
}

export function cancelLedgerUpdates(): void {
  defaultScheduler?.cancelAll();
}

/** Test seam: replace the process-wide scheduler (null restores the default one). Not used in production. */
export function __setLedgerSchedulerForTests(scheduler: LedgerScheduler | null): void {
  defaultScheduler = scheduler ?? undefined;
}

/** Test seam: the current default scheduler (to assert pending timers), if one was created. */
export function __getLedgerSchedulerForTests(): LedgerScheduler | undefined {
  return defaultScheduler;
}
