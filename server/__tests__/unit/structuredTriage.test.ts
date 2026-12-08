import type { Task } from "@shared/schema";
import { runStructuredTriage, triageEnabled } from "../../services/ai/structuredTriage";

/**
 * The create-time structured triage client. These tests never reach the sidecar: a fake fetch and a
 * fake run stand in for it, so they pin the contract the routing step depends on -
 *   - off unless ASSISTANT_ENABLED and a real MASTRA_TRIAGE_MODEL;
 *   - never throws: every failure is a null that lets routeTicket fall back;
 *   - the run is opened as the ticket creator's own agent, and always ended;
 *   - only a usable, in-range answer is returned, and a teamId not in the list is never trusted.
 */

const ENABLED: NodeJS.ProcessEnv = { ASSISTANT_ENABLED: "true", MASTRA_TRIAGE_MODEL: "openai/gpt-4o-mini" };

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 1,
    title: "Invoice export times out",
    description: "Exporting the monthly invoice spins then fails with a timeout.",
    createdBy: "customer-1",
    ...overrides,
  } as Task;
}

const TEAMS = [
  { id: 3, name: "Billing", departmentId: 1 },
  { id: 7, name: "Platform", departmentId: 2 },
];

function okFetch(triage: unknown) {
  return jest.fn(async () => new Response(JSON.stringify({ ok: true, model: "openai/gpt-4o-mini", triage }), { status: 200 }));
}

const openRun = () => {
  const end = jest.fn();
  return { openRun: jest.fn(() => ({ runId: "run", agentToken: "agent-token", mcpToken: "mcp-token", end })), end };
};

const userRole = async () => "customer";

describe("structured triage: the switch", () => {
  it("is off unless the assistant is enabled AND a real provider/model id names a triage model", () => {
    expect(triageEnabled({ ASSISTANT_ENABLED: "true" })).toBe(false);
    expect(triageEnabled({ MASTRA_TRIAGE_MODEL: "openai/gpt-4o-mini" })).toBe(false);
    for (const off of ["none", "off", "OFF", "not a model!"]) {
      expect(triageEnabled({ ASSISTANT_ENABLED: "true", MASTRA_TRIAGE_MODEL: off })).toBe(false);
    }
    expect(triageEnabled(ENABLED)).toBe(true);
  });
});

describe("structured triage: the call", () => {
  it("does nothing (no run, no fetch) when the feature is off", async () => {
    const fetchImpl = jest.fn();
    const { openRun: open } = openRun();
    const result = await runStructuredTriage(task(), TEAMS, {
      env: { ASSISTANT_ENABLED: "true" }, fetch: fetchImpl, openRun: open, userRole,
    });
    expect(result).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("opens the run as the creator's agent, calls /api/triage with both tokens, and always ends the run", async () => {
    const fetchImpl = okFetch({
      category: "billing", priority: "high", sentiment: "frustrated", urgencyLevel: 4, suggestedTags: ["invoice"],
      confidence: 0.82, reason: "invoice export billing", needsHumanTriage: false, teamId: 3,
    });
    const { openRun: open, end } = openRun();
    const result = await runStructuredTriage(task(), TEAMS, { env: ENABLED, fetch: fetchImpl, openRun: open, userRole });

    expect(open).toHaveBeenCalledWith("customer-1", "support-assistant");
    expect(end).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as jest.Mock).mock.calls[0];
    expect(String(url)).toContain("/api/triage");
    expect(init.headers.Authorization).toBe("Bearer agent-token");
    expect(init.headers["X-TicketFlow-MCP-Session"]).toBe("mcp-token");
    expect(JSON.parse(init.body)).toMatchObject({ subject: "Invoice export times out", teams: TEAMS });
    expect(result).toEqual({ teamId: 3, departmentId: 1, confidence: 0.82, reason: "invoice export billing", needsHumanTriage: false });
  });

  it("a staff creator opens the run as the ticket assistant", async () => {
    const { openRun: open } = openRun();
    await runStructuredTriage(task({ createdBy: "agent-1" }), TEAMS, {
      env: ENABLED, fetch: okFetch({ confidence: 0.9, reason: "r", needsHumanTriage: false, teamId: 7 }),
      openRun: open, userRole: async () => "agent",
    });
    expect(open).toHaveBeenCalledWith("agent-1", "ticket-assistant");
  });

  it("never trusts a teamId that is not in the live list", async () => {
    const { openRun: open } = openRun();
    const result = await runStructuredTriage(task(), TEAMS, {
      env: ENABLED, fetch: okFetch({ confidence: 0.9, reason: "r", needsHumanTriage: false, teamId: 999 }),
      openRun: open, userRole,
    });
    expect(result).toMatchObject({ teamId: 999, departmentId: null });
  });

  it("returns needsHumanTriage so routing can leave the ticket for a person", async () => {
    const { openRun: open } = openRun();
    const result = await runStructuredTriage(task(), TEAMS, {
      env: ENABLED, fetch: okFetch({ confidence: 0.4, reason: "billing dispute", needsHumanTriage: true, teamId: 3 }),
      openRun: open, userRole,
    });
    expect(result).toMatchObject({ needsHumanTriage: true });
  });

  it("falls back (null) on a 404 (feature off in the sidecar), a non-ok status, or an unusable body", async () => {
    const { openRun: open } = openRun();
    const cases: Array<() => Promise<Response>> = [
      async () => new Response("{}", { status: 404 }),
      async () => new Response("{}", { status: 502 }),
      async () => new Response(JSON.stringify({ ok: false }), { status: 200 }),
      async () => new Response(JSON.stringify({ ok: true, triage: { confidence: 2 } }), { status: 200 }),
      async () => { throw new TypeError("fetch failed"); },
    ];
    for (const fetchImpl of cases) {
      const result = await runStructuredTriage(task(), TEAMS, { env: ENABLED, fetch: fetchImpl as unknown as typeof fetch, openRun: open, userRole });
      expect(result).toBeNull();
    }
  });

  it("falls back (null) when the creator is missing, has no agent role, or the run cannot open", async () => {
    const noCreator = await runStructuredTriage(task({ createdBy: null } as unknown as Partial<Task>), TEAMS, { env: ENABLED, userRole });
    expect(noCreator).toBeNull();

    const noRole = await runStructuredTriage(task(), TEAMS, { env: ENABLED, userRole: async () => "nobody" });
    expect(noRole).toBeNull();

    const cannotOpen = await runStructuredTriage(task(), TEAMS, {
      env: ENABLED, userRole, openRun: () => { throw new Error("no secrets"); },
    });
    expect(cannotOpen).toBeNull();
  });
});
