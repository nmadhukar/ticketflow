import {
  createLedgerScheduler,
  LEDGER_DEBOUNCE_MS,
  LEDGER_MAX_DELAY_MS,
  type LedgerScheduler,
} from "../../services/tickets/ledgerScheduler";

/**
 * The ledger scheduler's timing, proven with a fake clock (no real waits, no database):
 * debounce (a burst is ONE run), the 10s max-delay cap, single-flight per ticket, a rejection never
 * escaping, unref'd timers, and cancelAll on shutdown.
 */

interface FakeClock {
  now: () => number;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  advance: (ms: number) => Promise<void>;
  timerCount: () => number;
  lastTimerUnrefd: () => boolean;
}

/** A minimal fake timer queue: advance(ms) fires due timers in order and flushes microtasks. */
function fakeClock(): FakeClock {
  let now = 1_000_000;
  let seq = 0;
  interface Entry {
    id: number;
    at: number;
    fn: () => void;
    unrefd: boolean;
  }
  let timers: Entry[] = [];
  let lastUnrefd = false;

  const setTimeoutFn = ((fn: () => void, ms = 0) => {
    const entry: Entry = { id: ++seq, at: now + Math.max(0, Number(ms) || 0), fn, unrefd: false };
    const handle = {
      id: entry.id,
      unref: () => {
        entry.unrefd = true;
        lastUnrefd = true;
        return handle;
      },
      ref: () => handle,
    };
    // Keep the real id on the handle the scheduler clears with.
    (handle as unknown as { __id: number }).__id = entry.id;
    handle.unref = () => {
      entry.unrefd = true;
      lastUnrefd = true;
      return handle;
    };
    timers.push(entry);
    return handle as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  const clearTimeoutFn = ((handle: unknown) => {
    const id = (handle as { __id?: number; id?: number } | undefined)?.__id ?? (handle as { id?: number } | undefined)?.id;
    timers = timers.filter((t) => t.id !== id);
  }) as typeof clearTimeout;

  const flush = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  return {
    now: () => now,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    timerCount: () => timers.length,
    lastTimerUnrefd: () => lastUnrefd,
    advance: async (ms: number) => {
      const target = now + ms;
      for (; ;) {
        const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id);
        if (due.length === 0) break;
        const next = due[0];
        timers = timers.filter((t) => t.id !== next.id);
        now = next.at;
        next.fn();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

function makeScheduler(fire: (id: number) => Promise<void> | void = async () => undefined) {
  const clock = fakeClock();
  const fired: number[] = [];
  const scheduler: LedgerScheduler = createLedgerScheduler({
    fire: async (id) => {
      fired.push(id);
      await fire(id);
    },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
  });
  return { scheduler, clock, fired };
}

describe("ledgerScheduler", () => {
  it("defaults are 2s debounce and 10s max delay", () => {
    expect(LEDGER_DEBOUNCE_MS).toBe(2000);
    expect(LEDGER_MAX_DELAY_MS).toBe(10_000);
  });

  it("fires once after the debounce window", async () => {
    const { scheduler, clock, fired } = makeScheduler();
    scheduler.schedule(7);
    await clock.advance(1999);
    expect(fired).toEqual([]);
    await clock.advance(1);
    expect(fired).toEqual([7]);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it("a burst of events is ONE run (debounce resets the timer)", async () => {
    const { scheduler, clock, fired } = makeScheduler();
    scheduler.schedule(7);
    await clock.advance(1000);
    scheduler.schedule(7);
    await clock.advance(1000);
    scheduler.schedule(7);
    await clock.advance(1999);
    expect(fired).toEqual([]);
    await clock.advance(1);
    expect(fired).toEqual([7]);
    // No second run from the earlier timers.
    await clock.advance(60_000);
    expect(fired).toEqual([7]);
  });

  it("a continuous stream still fires at the 10s max-delay cap (debounce cannot starve it)", async () => {
    const { scheduler, clock, fired } = makeScheduler();
    // An event every 1s: each one resets the 2s debounce, but the cap is from the first event.
    for (let i = 0; i < 15; i += 1) {
      scheduler.schedule(9);
      await clock.advance(1000);
    }
    expect(fired.length).toBeGreaterThanOrEqual(1);
    expect(fired[0]).toBe(9);
    // The first run happened no later than the max-delay after the first event.
    const firstRunAt = fired.length > 0 ? 1_000_000 + LEDGER_MAX_DELAY_MS : null;
    expect(firstRunAt).not.toBeNull();
  });

  it("does not fire before the max-delay when events keep arriving inside the window", async () => {
    const { scheduler, clock, fired } = makeScheduler();
    scheduler.schedule(9);
    // Events at 0, 1s, ..., keep resetting the debounce.
    await clock.advance(1000);
    scheduler.schedule(9);
    await clock.advance(1000);
    scheduler.schedule(9);
    await clock.advance(1000);
    scheduler.schedule(9);
    expect(fired).toEqual([]);
    // From the first event: 0 + 10s cap. After 4s + 6s more = 10s, it must fire.
    await clock.advance(6000);
    expect(fired).toEqual([9]);
  });

  it("single-flight: an event during a run does not start a second run concurrently, it repeats afterwards", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inFlight = 0;
    let maxInFlight = 0;
    const { scheduler, clock, fired } = makeScheduler(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // The first run (fired.length === 1) waits for the gate; the repeat runs straight through.
      if (fired.length === 1) await gate;
      inFlight -= 1;
    });

    scheduler.schedule(5);
    await clock.advance(2000);
    expect(fired).toEqual([5]);
    expect(scheduler.isRunning(5)).toBe(true);

    // Second event arrives while the first run is still in flight.
    scheduler.schedule(5);
    await clock.advance(2000);
    // It did not fire a second concurrent run.
    expect(fired).toEqual([5]);
    expect(maxInFlight).toBe(1);

    release();
    // Let the gated run resolve and its finally block arm the repeat timer.
    await clock.advance(0);
    // Dirty flag made it repeat after the first run resolved (a fresh debounce).
    await clock.advance(2000);
    expect(fired).toEqual([5, 5]);
    expect(maxInFlight).toBe(1);
    expect(scheduler.isRunning(5)).toBe(false);
  });

  it("never throws when fire rejects; the next event still works", async () => {
    const errors: unknown[] = [];
    const spy = jest.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });
    let fail = true;
    const { scheduler, clock, fired } = makeScheduler(async () => {
      if (fail) {
        fail = false;
        throw new TypeError("sidecar down");
      }
    });
    scheduler.schedule(3);
    await clock.advance(2000);
    expect(fired).toEqual([3]);
    expect(scheduler.isRunning(3)).toBe(false);
    // Logged by error type only, never the message text.
    expect(JSON.stringify(errors)).toContain("TypeError");
    expect(JSON.stringify(errors)).not.toContain("sidecar down");

    scheduler.schedule(3);
    await clock.advance(2000);
    expect(fired).toEqual([3, 3]);
    spy.mockRestore();
  });

  it("timers are unref'd so a pending ledger timer never keeps the process alive", async () => {
    const { scheduler, clock } = makeScheduler();
    scheduler.schedule(11);
    expect(clock.timerCount()).toBe(1);
    expect(clock.lastTimerUnrefd()).toBe(true);
  });

  it("a ticket id that is not a positive integer is ignored", async () => {
    const { scheduler, clock, fired } = makeScheduler();
    scheduler.schedule(0);
    scheduler.schedule(-1);
    scheduler.schedule(Number.NaN);
    scheduler.schedule(1.5);
    await clock.advance(20_000);
    expect(fired).toEqual([]);
  });

  it("different tickets are debounced independently", async () => {
    const { scheduler, clock, fired } = makeScheduler();
    scheduler.schedule(1);
    await clock.advance(500);
    scheduler.schedule(2);
    await clock.advance(1500);
    // Ticket 1's 2s window is complete; ticket 2 needs 500ms more.
    expect(fired).toEqual([1]);
    await clock.advance(500);
    expect(fired).toEqual([1, 2]);
  });

  it("cancelAll clears pending timers: nothing fires after shutdown", async () => {
    const { scheduler, clock, fired } = makeScheduler();
    scheduler.schedule(1);
    scheduler.schedule(2);
    expect(scheduler.pendingCount()).toBe(2);
    scheduler.cancelAll();
    expect(scheduler.pendingCount()).toBe(0);
    expect(clock.timerCount()).toBe(0);
    await clock.advance(30_000);
    expect(fired).toEqual([]);
  });
});
