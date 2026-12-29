import type { User } from "../../../../shared/schema";
import { getTicketLedger, type LedgerReadDeps } from "../../../services/tickets/ledgerRead";
import { refreshTicketLedger } from "../../../services/tickets/ledgerRefresh";
import { TicketError } from "../../../services/tickets/ticketError";

/**
 * The ledger read + refresh bridges (ledgerRead.ts, ledgerRefresh.ts):
 * access is checked BEFORE the sidecar is called, the sidecar is asked as that user in one run
 * (run ended in finally), and "no ledger" is reported honestly instead of guessing.
 */
const user = { id: "staff-1", role: "agent" } as User;
const ON = { ASSISTANT_ENABLED: "true", ASSISTANT_LEDGER_ENABLED: "true" } as NodeJS.ProcessEnv;

const LEDGER = {
  version: 1,
  ticketNumber: "TKT-2026-0151",
  ticketId: 151,
  updatedAt: "2026-12-09T10:00:00.000Z",
  lastEventId: 4,
  summary: "Export times out.",
  currentHypothesis: null,
  nextBestStep: null,
  openQuestions: [],
  triedAndFailed: [],
  timeline: [],
};

function deps(responses: Array<{ status: number; body?: unknown }>, over: Partial<LedgerReadDeps> = {}) {
  const started: string[] = [];
  const ended: string[] = [];
  const calls: Array<{ url: string; headers: Record<string, string>; body?: unknown }> = [];
  const d: LedgerReadDeps = {
    env: ON,
    agentUrl: "http://agents.test:4111",
    runs: async () =>
      ({
        start: (userId: string, agentId: string) => {
          started.push(`${userId}/${agentId}`);
          return { runId: "run-1", agentToken: "agent-token", mcpToken: "mcp-token" };
        },
        end: (runId: string) => ended.push(runId),
      }) as never,
    fetch: (async (url: URL, init: RequestInit) => {
      calls.push({
        url: url.toString(),
        headers: Object.fromEntries(new Headers(init.headers).entries()),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      const next = responses.shift() ?? { status: 500 };
      return new Response(next.body === undefined ? null : JSON.stringify(next.body), { status: next.status });
    }) as typeof fetch,
    loadTicket: async () => ({ ticketNumber: "TKT-2026-0151" }),
    ...over,
  };
  return { d, started, ended, calls };
}

describe("getTicketLedger", () => {
  it("reads GET /ledger as this user in one run and returns the ledger", async () => {
    const { d, started, ended, calls } = deps([{ status: 200, body: { available: true, ledger: LEDGER } }]);
    await expect(getTicketLedger(d, user, 151)).resolves.toEqual({ available: true, ledger: LEDGER });
    expect(started).toEqual(["staff-1/ticket-assistant"]);
    expect(ended).toEqual(["run-1"]);
    expect(calls[0].url).toBe("http://agents.test:4111/ledger?ticketId=151");
    expect(calls[0].headers.authorization).toBe("Bearer agent-token");
    expect(calls[0].headers["x-ticketflow-mcp-session"]).toBe("mcp-token");
  });

  it("refuses a ticket the caller cannot see BEFORE any sidecar call", async () => {
    const { d, started } = deps([{ status: 200, body: { available: true, ledger: LEDGER } }], {
      loadTicket: async () => {
        throw new TicketError("NOT_FOUND", "Ticket not found");
      },
    });
    await expect(getTicketLedger(d, user, 151)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(started).toEqual([]);
  });

  it("is 'no ledger' when the feature is off, without calling anything", async () => {
    for (const env of [{}, { ASSISTANT_ENABLED: "true" }, { ASSISTANT_LEDGER_ENABLED: "true" }]) {
      const { d, started } = deps([{ status: 200, body: { available: true, ledger: LEDGER } }], { env });
      await expect(getTicketLedger(d, user, 151)).resolves.toEqual({ available: false, unavailable: "no ledger" });
      expect(started).toEqual([]);
    }
  });

  it("404 (off), 5xx, an unreachable sidecar and a malformed answer are all 'no ledger'", async () => {
    for (const r of [{ status: 404 }, { status: 500 }, { status: 200, body: { available: true } }]) {
      const { d, ended } = deps([r]);
      await expect(getTicketLedger(d, user, 151)).resolves.toEqual({ available: false, unavailable: "no ledger" });
      expect(ended).toEqual(["run-1"]);
    }
    const down = deps([], {
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    await expect(getTicketLedger(down.d, user, 151)).resolves.toEqual({ available: false, unavailable: "no ledger" });
  });
});

describe("refreshTicketLedger", () => {
  it("POSTs /ledger as this user and returns changed + ledger", async () => {
    const { d, started, ended, calls } = deps([{ status: 200, body: { ok: true, changed: true, ledger: LEDGER } }]);
    await expect(refreshTicketLedger(d, user, 151)).resolves.toEqual({ available: true, changed: true, ledger: LEDGER });
    expect(started).toEqual(["staff-1/ticket-assistant"]);
    expect(ended).toEqual(["run-1"]);
    expect(calls[0].url).toBe("http://agents.test:4111/ledger");
    expect(calls[0].body).toEqual({ ticketId: 151 });
  });

  it("refuses a ticket the caller cannot see BEFORE any sidecar call", async () => {
    const { d, started } = deps([], {
      loadTicket: async () => {
        throw new TicketError("FORBIDDEN", "Access denied");
      },
    });
    await expect(refreshTicketLedger(d, user, 151)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(started).toEqual([]);
  });

  it("is 'ledger unavailable' when the feature is off or the sidecar fails", async () => {
    const off = deps([{ status: 200, body: { ok: true } }], { env: {} });
    await expect(refreshTicketLedger(off.d, user, 151)).resolves.toEqual({ available: false, unavailable: "ledger unavailable" });
    const fail = deps([{ status: 502 }]);
    await expect(refreshTicketLedger(fail.d, user, 151)).resolves.toEqual({ available: false, unavailable: "ledger unavailable" });
  });
});
