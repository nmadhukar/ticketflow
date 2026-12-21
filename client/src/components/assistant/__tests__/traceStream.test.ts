import { applyEvent, finishTrace, IDLE_TRACE, parseSseLine, type TurnTrace } from "../traceStream";

/**
 * The live "Thinking" trace's pure half: SSE line parsing, the AG-UI event reducer (RUN_STARTED,
 * TOOL_CALL_START/ARGS/END/RESULT, RUN_FINISHED), and the elapsed summary. The pane's rendering
 * (thinking pane element, timer) sits on top of this state.
 */
describe("parseSseLine", () => {
  it("parses an AG-UI data line", () => {
    expect(parseSseLine('data: {"type":"RUN_STARTED","runId":"r1"}')).toEqual({ type: "RUN_STARTED", runId: "r1" });
  });

  it("ignores non-data lines, [DONE] and junk", () => {
    expect(parseSseLine("event: message")).toBeNull();
    expect(parseSseLine("data: [DONE]")).toBeNull();
    expect(parseSseLine("data: {not json")).toBeNull();
    expect(parseSseLine("")).toBeNull();
  });
});

describe("applyEvent: the AG-UI reducer", () => {
  const t0 = 1000;

  it("RUN_STARTED opens a live trace with a start time and expands it", () => {
    const t = applyEvent(IDLE_TRACE, { type: "RUN_STARTED" }, t0);
    expect(t.live).toBe(true);
    expect(t.open).toBe(true);
    expect(t.startedAt).toBe(t0);
    expect(t.steps).toEqual([]);
  });

  it("a tool call goes running → done, in order, keeping its label name", () => {
    let t: TurnTrace = applyEvent(IDLE_TRACE, { type: "RUN_STARTED" }, t0);
    t = applyEvent(t, { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "ticketflow_get_ticket" }, t0);
    expect(t.steps).toEqual([{ id: "c1", name: "ticketflow_get_ticket", status: "running" }]);
    t = applyEvent(t, { type: "TOOL_CALL_END", toolCallId: "c1" }, t0);
    expect(t.steps).toEqual([{ id: "c1", name: "ticketflow_get_ticket", status: "done" }]);
  });

  it("TOOL_CALL_ARGS names a step the start event left unnamed, and never duplicates a step", () => {
    let t: TurnTrace = applyEvent(IDLE_TRACE, { type: "RUN_STARTED" }, t0);
    t = applyEvent(t, { type: "TOOL_CALL_START", toolCallId: "c1" }, t0);
    t = applyEvent(t, { type: "TOOL_CALL_ARGS", toolCallId: "c1", toolCallName: "search_knowledge" }, t0);
    expect(t.steps).toEqual([{ id: "c1", name: "search_knowledge", status: "running" }]);
    t = applyEvent(t, { type: "TOOL_CALL_ARGS", toolCallId: "c1", toolCallName: "search_knowledge" }, t0);
    expect(t.steps).toHaveLength(1);
  });

  it("TOOL_CALL_RESULT (streamed tool calls) marks the step done", () => {
    let t: TurnTrace = applyEvent(IDLE_TRACE, { type: "RUN_STARTED" }, t0);
    t = applyEvent(t, { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "get_ticket" }, t0);
    t = applyEvent(t, { type: "TOOL_CALL_RESULT", toolCallId: "c1" }, t0);
    expect(t.steps[0].status).toBe("done");
  });

  it("RUN_FINISHED ends the trace, measures elapsed time and collapses it", () => {
    let t: TurnTrace = applyEvent(IDLE_TRACE, { type: "RUN_STARTED" }, t0);
    t = applyEvent(t, { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "get_ticket" }, t0);
    t = applyEvent(t, { type: "RUN_FINISHED" }, t0 + 1400);
    expect(t.live).toBe(false);
    expect(t.open).toBe(false);
    expect(t.elapsedMs).toBe(1400);
    // A step still running when the stream ends is shown done, never left spinning.
    expect(t.steps[0].status).toBe("done");
  });

  it("RUN_ERROR also ends the trace (never leaves it live)", () => {
    let t = applyEvent(IDLE_TRACE, { type: "RUN_STARTED" }, t0);
    t = applyEvent(t, { type: "RUN_ERROR" }, t0 + 500);
    expect(t.live).toBe(false);
    expect(t.elapsedMs).toBe(500);
  });

  it("an unknown event changes nothing", () => {
    const t = applyEvent(IDLE_TRACE, { type: "TEXT_MESSAGE_CONTENT", delta: "hi" }, t0);
    expect(t).toBe(IDLE_TRACE);
  });
});

describe("finishTrace", () => {
  it("is a no-op on an idle trace", () => {
    expect(finishTrace(IDLE_TRACE, 999)).toBe(IDLE_TRACE);
  });
});
