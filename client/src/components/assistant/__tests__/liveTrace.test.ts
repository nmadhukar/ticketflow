import { baseToolName, labelForTool, traceSummary } from "../liveTrace";
import { nextStep } from "../traceReducer";

/**
 * The live "Thinking" pane's pure half. Tool names arrive in two shapes (MCP-namespaced
 * `ticketflow_get_ticket` and bare `get_ticket`) and an unknown/new tool must still show up, so
 * the table is keyed on the name after the namespace is stripped and every case is checked for
 * both shapes.
 */
describe("liveTrace: tool labels", () => {
  it("strips the MCP namespace", () => {
    expect(baseToolName("ticketflow_get_ticket")).toBe("get_ticket");
    expect(baseToolName("get_ticket")).toBe("get_ticket");
    expect(baseToolName("TICKETFLOW_list_tickets")).toBe("list_tickets");
  });

  it("labels the common calls, running and done", () => {
    expect(labelForTool("ticketflow_get_ticket", false)).toBe("Reading the ticket…");
    expect(labelForTool("ticketflow_get_ticket", true)).toBe("Read the ticket");
    expect(labelForTool("search_proven_solutions", false)).toBe("Searching proven solutions…");
    expect(labelForTool("ticketflow_search_proven_solutions", true)).toBe("Searched proven solutions");
    expect(labelForTool("ticketflow_propose_comment", false)).toBe("Preparing a draft card…");
    expect(labelForTool("propose_comment", true)).toBe("Prepared a draft card");
    expect(labelForTool("ticketflow_check_duplicate", false)).toBe("Checking for duplicates…");
    expect(labelForTool("ticketflow_reopen_postmortem", false)).toBe("Analysing the reopen…");
  });

  it("prefers the more specific rule (duplicate before ticket)", () => {
    expect(labelForTool("ticketflow_check_duplicate", true)).toBe("Checked for duplicates");
    expect(labelForTool("check_duplicate", false)).toBe("Checking for duplicates…");
  });

  it("falls back to a humanised name for an unknown tool", () => {
    expect(labelForTool("ticketflow_run_magic_wand", false)).toBe("Running run_magic_wand…");
    expect(labelForTool("run_magic_wand", true)).toBe("Run magic wand — done");
    expect(labelForTool("", false)).not.toBe("");
  });

  it("summarises the finished trace", () => {
    expect(traceSummary(1, 400)).toBe("1 step · under a second");
    expect(traceSummary(3, 1400)).toBe("3 steps · duration: 1.4s");
  });
});

describe("nextStep: the trace reducer", () => {
  it("appends a started step as running", () => {
    expect(nextStep([], { id: "a", name: "get_ticket", status: "running" })).toEqual([{ id: "a", name: "get_ticket", status: "running" }]);
  });

  it("marks a known step done, and a second done for it changes nothing", () => {
    const running = [{ id: "a", name: "get_ticket", status: "running" as const }];
    const done = nextStep(running, { id: "a", status: "done" });
    expect(done).toEqual([{ id: "a", name: "get_ticket", status: "done" }]);
    expect(nextStep(done, { id: "a", status: "done" })).toBe(done);
  });

  it("does not regress a finished step to running", () => {
    const done = [{ id: "a", name: "get_ticket", status: "done" as const }];
    expect(nextStep(done, { id: "a", name: "get_ticket", status: "running" })).toBe(done);
  });

  it("keeps an unnamed step name when a later event names it", () => {
    const started = nextStep([], { id: "a", status: "running" });
    expect(started).toEqual([{ id: "a", name: "", status: "running" }]);
  });
});
