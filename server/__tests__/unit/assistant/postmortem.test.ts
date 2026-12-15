import type { User } from "../../../../shared/schema";
import { reopenPostmortem, type PostmortemDeps } from "../../../assistant/postmortem";
import { TicketError } from "../../../services/tickets/ticketError";

/**
 * The reopen postmortem bridge (assistant/postmortem.ts).
 *
 * It must do exactly three things and nothing more: refuse a ticket the caller cannot see BEFORE
 * touching the sidecar, ask the sidecar as that one user inside one run, and report "no saved run"
 * rather than guessing when the sidecar is off, down or empty.
 */
const user = { id: "staff-1", role: "agent" } as User;
const ON = { ASSISTANT_ENABLED: "true", ASSISTANT_STAFF_HISTORY: "true" } as NodeJS.ProcessEnv;

function deps(responses: Array<{ status: number; body?: unknown }>, over: Partial<PostmortemDeps> = {}) {
  const started: string[] = [];
  const ended: string[] = [];
  const calls: Array<{ url: string; body: unknown; headers: Record<string, string> }> = [];
  const d: PostmortemDeps = {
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
        body: JSON.parse(String(init.body ?? "{}")),
        headers: Object.fromEntries(new Headers(init.headers).entries()),
      });
      const next = responses.shift() ?? { status: 500 };
      return new Response(next.body === undefined ? null : JSON.stringify(next.body), { status: next.status });
    }) as typeof fetch,
    loadTicket: async () => ({ ticketNumber: "TKT-2026-0007" }),
    ...over,
  };
  return { d, started, ended, calls };
}

const OURS = {
  available: true,
  likelyCause: "ungrounded",
  suggestedNextTool: "search_proven_solutions",
  headline: "The first answer rested on nothing.",
  originalAnswerFindings: [{ source: "grounding-judge", detail: "claims rest on nothing" }],
  rulesOnly: false,
  note: "Judged from the saved run only. Read-only: nothing was changed.",
};

describe("reopen postmortem", () => {
  it("asks the sidecar as this user, in one run, and stamps the resolved ticket number", async () => {
    const { d, started, ended, calls } = deps([{ status: 200, body: OURS }]);
    const result = await reopenPostmortem(d, user, 7, "thread-ok");

    expect(started).toEqual(["staff-1/ticket-assistant"]);
    expect(ended).toEqual(["run-1"]);
    // Custom Mastra apiRoutes mount at the BARE path, not under /api.
    expect(calls[0].url).toBe("http://agents.test:4111/postmortem");
    expect(calls[0].body).toEqual({ threadId: "thread-ok" });
    expect(calls[0].headers.authorization).toBe("Bearer agent-token");
    expect(calls[0].headers["x-ticketflow-mcp-session"]).toBe("mcp-token");
    // The ticket number comes from the access-checked read, not from the sidecar.
    expect(result).toMatchObject({ available: true, ticketNumber: "TKT-2026-0007", likelyCause: "ungrounded" });
  });

  it("refuses a ticket the caller cannot see before any sidecar call is made", async () => {
    const { d, started } = deps([{ status: 200, body: OURS }], {
      loadTicket: async () => {
        throw new TicketError("NOT_FOUND", "Ticket not found");
      },
    });
    await expect(reopenPostmortem(d, user, 7, "thread-ok")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(started).toEqual([]);
  });

  it("is 'no saved run' when the assistant or staff history is off, without calling anything", async () => {
    for (const env of [{}, { ASSISTANT_ENABLED: "true" }, { ASSISTANT_STAFF_HISTORY: "true" }]) {
      const { d, started } = deps([{ status: 200, body: OURS }], { env });
      await expect(reopenPostmortem(d, user, 7, "t")).resolves.toEqual({ available: false, unavailable: "no saved run" });
      expect(started).toEqual([]);
    }
  });

  it("a 404 from the sidecar (feature off) and a 5xx are both 'no saved run'", async () => {
    for (const status of [404, 500, 403]) {
      const { d, ended } = deps([{ status }]);
      await expect(reopenPostmortem(d, user, 7, "t")).resolves.toEqual({ available: false, unavailable: "no saved run" });
      expect(ended).toEqual(["run-1"]);
    }
  });

  it("an unreachable sidecar is 'no saved run', never a thrown error", async () => {
    const { d } = deps([], {
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    await expect(reopenPostmortem(d, user, 7, "t")).resolves.toEqual({ available: false, unavailable: "no saved run" });
  });

  it("an answer that is not a real analysis is not passed off as one", async () => {
    const { d } = deps([{ status: 200, body: { available: true } }]); // no likelyCause
    await expect(reopenPostmortem(d, user, 7, "t")).resolves.toEqual({ available: false, unavailable: "no saved run" });
  });

  it("a silent run's verdict (no-answer) is kept, with its own next tool", async () => {
    const silent = { ...OURS, likelyCause: "no-answer", suggestedNextTool: "next_best_action", originalAnswerFindings: [] };
    const { d } = deps([{ status: 200, body: silent }]);
    await expect(reopenPostmortem(d, user, 7, "t")).resolves.toMatchObject({ available: true, likelyCause: "no-answer", suggestedNextTool: "next_best_action" });
  });
});
