import { requestLedgerUpdate, type LedgerClientDeps } from "../../services/tickets/ledgerClient";

/**
 * The ledger sidecar client (ledgerClient.ts): the run is opened as the AI system user's system
 * run, POSTs to the sidecar /ledger with the run's two tokens, ends the run in finally, and never
 * throws. Off unless ASSISTANT_ENABLED and ASSISTANT_LEDGER_ENABLED are both "true".
 */
const ON = { ASSISTANT_ENABLED: "true", ASSISTANT_LEDGER_ENABLED: "true", ASSISTANT_AGENT_URL: "http://agents.test:4111" } as NodeJS.ProcessEnv;

function deps(status = 200, over: Partial<LedgerClientDeps> = {}) {
  const started: string[] = [];
  const ended: string[] = [];
  const calls: Array<{ url: string; body: unknown; headers: Record<string, string> }> = [];
  const d: LedgerClientDeps = {
    env: ON,
    openRun: async () => {
      started.push("system");
      return { runId: "run-1", agentToken: "agent-token", mcpToken: "mcp-token", end: () => ended.push("run-1") };
    },
    fetch: (async (url: URL, init: RequestInit) => {
      calls.push({
        url: url.toString(),
        body: JSON.parse(String(init.body ?? "{}")),
        headers: Object.fromEntries(new Headers(init.headers).entries()),
      });
      return new Response(null, { status });
    }) as typeof fetch,
    ...over,
  };
  return { d, started, ended, calls };
}

describe("ledgerClient.requestLedgerUpdate", () => {
  it("POSTs to the sidecar /ledger with the run's tokens and ends the run", async () => {
    const { d, started, ended, calls } = deps(200);
    await expect(requestLedgerUpdate(151, d)).resolves.toBe(true);
    expect(started).toEqual(["system"]);
    expect(ended).toEqual(["run-1"]);
    // Bare path, like /triage and /postmortem (custom apiRoutes have no /api prefix).
    expect(calls[0].url).toBe("http://agents.test:4111/ledger");
    expect(calls[0].body).toEqual({ ticketId: 151 });
    expect(calls[0].headers.authorization).toBe("Bearer agent-token");
    expect(calls[0].headers["x-ticketflow-mcp-session"]).toBe("mcp-token");
  });

  it("is a no-op (no run, no fetch) unless the app has the ledger switch on too", async () => {
    for (const env of [{}, { ASSISTANT_ENABLED: "true" }, { ASSISTANT_LEDGER_ENABLED: "true" }]) {
      const { d, started, calls } = deps(200, { env });
      await expect(requestLedgerUpdate(151, d)).resolves.toBe(false);
      expect(started).toEqual([]);
      expect(calls).toEqual([]);
    }
  });

  it("a missing AI system user (ensureAiSystemUser null) is a no-op, not an error", async () => {
    const { d, calls } = deps(200, { openRun: async () => null });
    await expect(requestLedgerUpdate(151, d)).resolves.toBe(false);
    expect(calls).toEqual([]);
  });

  it("a non-2xx sidecar answer returns false, the run still ends, nothing is thrown", async () => {
    const { d, ended } = deps(502);
    await expect(requestLedgerUpdate(151, d)).resolves.toBe(false);
    expect(ended).toEqual(["run-1"]);
  });

  it("an unreachable sidecar logs the error type only and returns false", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const { d, ended } = deps(200, {
      fetch: (async () => {
        throw new TypeError("fetch failed to http://secret-host/ledger");
      }) as typeof fetch,
    });
    await expect(requestLedgerUpdate(151, d)).resolves.toBe(false);
    expect(ended).toEqual(["run-1"]);
    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain("secret-host");
    spy.mockRestore();
  });

  it("a bad ticket id is ignored without opening a run", async () => {
    const { d, started } = deps(200);
    for (const bad of [0, -3, 1.5, Number.NaN]) {
      await expect(requestLedgerUpdate(bad, d)).resolves.toBe(false);
    }
    expect(started).toEqual([]);
  });
});
