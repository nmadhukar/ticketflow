import React from "react";
import { render, screen } from "@testing-library/react";
import { parsePostmortem, PostmortemCard, type PostmortemView } from "../PostmortemCard";

/**
 * The reopen postmortem card.
 *
 * Two things it must never get wrong, and both are pinned here:
 *   1. "no saved run" must never read as an all-clear;
 *   2. a rules-only verdict must say so, on the card, next to the cause.
 */
const analysis: PostmortemView = {
  available: true,
  ticketNumber: "TKT-2026-0007",
  likelyCause: "wrong-fix",
  suggestedNextTool: "search_proven_solutions",
  headline: "The fix itself did not work.",
  originalAnswerFindings: [
    { source: "grounding-judge", detail: "every claim traces to the evidence" },
    { source: "answer", detail: "the run reused search_proven_solutions" },
  ],
  rulesOnly: false,
  note: "Judged from the saved run only; nothing was changed.",
};

/** Wrapped the way the MCP SDK and then the agent layer each wrap a tool result. */
const mcpWrapped = (value: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});

describe("parsePostmortem", () => {
  it("finds the analysis however the MCP and agent layers wrapped it", () => {
    expect(parsePostmortem(JSON.stringify(analysis))).toMatchObject({ available: true, likelyCause: "wrong-fix" });
    expect(parsePostmortem(JSON.stringify(mcpWrapped(analysis)))).toMatchObject({ available: true });
    expect(parsePostmortem(JSON.stringify({ structuredContent: mcpWrapped(analysis) }))).toMatchObject({ available: true });
    // The same nesting the copilot produces: a list of message parts.
    expect(parsePostmortem([{ type: "text", text: JSON.stringify(analysis) }])).toMatchObject({ available: true });
  });

  it("keeps 'no saved run' as its own answer, not as a verdict", () => {
    expect(parsePostmortem(JSON.stringify({ available: false, unavailable: "no saved run" }))).toEqual({
      available: false,
      unavailable: "no saved run",
    });
  });

  it("refuses half an analysis rather than inventing certainty", () => {
    // A cause with no evidence graded, an unknown cause, and an unknown next tool are all "no card".
    expect(parsePostmortem(JSON.stringify({ available: true, likelyCause: "wrong-fix" }))).toBeNull();
    expect(parsePostmortem(JSON.stringify({ ...analysis, likelyCause: "user-error" }))).toBeNull();
    expect(parsePostmortem(JSON.stringify({ ...analysis, suggestedNextTool: "delete_ticket" }))).toBeNull();
  });

  it("returns nothing for a refusal or garbage", () => {
    expect(parsePostmortem(JSON.stringify(mcpWrapped({ code: "NOT_FOUND", message: "Ticket not found" })))).toBeNull();
    expect(parsePostmortem("not json")).toBeNull();
    expect(parsePostmortem(undefined)).toBeNull();
  });
});

describe("PostmortemCard", () => {
  it("shows the cause, the evidence and one next step, and offers no button", () => {
    render(<PostmortemCard postmortem={analysis} />);
    expect(screen.getByText("Why did this ticket come back?")).toBeInTheDocument();
    expect(screen.getByText("Fix did not work")).toBeInTheDocument();
    expect(screen.getByText(/The fix itself did not work/)).toBeInTheDocument();
    expect(screen.getByText(/every claim traces to the evidence/)).toBeInTheDocument();
    expect(screen.getByText(/Look for a different proven fix/)).toBeInTheDocument();
    // Read-only by construction: nothing to confirm, nothing to discard.
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says so when the verdict rests on rules alone", () => {
    render(<PostmortemCard postmortem={{ ...analysis, rulesOnly: true }} />);
    expect(screen.getByTestId("assistant-postmortem-note")).toHaveTextContent(/Rules only/);
    expect(screen.getByTestId("assistant-postmortem-note")).toHaveTextContent(/no judge model/);
  });

  it("never renders 'no saved run' as an all-clear", () => {
    render(<PostmortemCard postmortem={{ available: false, unavailable: "no saved run" }} />);
    expect(screen.getByText("No saved conversation to analyse")).toBeInTheDocument();
    expect(screen.getByText(/This is not an all-clear/)).toBeInTheDocument();
    expect(screen.getByText(/Nothing was changed/)).toBeInTheDocument();
    // It must not borrow a cause badge: there was no cause to find.
    expect(screen.queryByText("Made something up")).toBeNull();
    expect(screen.queryByText("Fix did not work")).toBeNull();
  });

  it("nowhere claims anything was modified", () => {
    // Affirmative claims only. "nothing was changed" is the reassurance the card is supposed to give
    // (and is asserted in the no-saved-run test), so it is stripped before the check.
    const CLAIMED_WRITE = /\b(has been|was) (updated|closed|reopened|posted|changed)\b/i;
    for (const postmortem of [analysis, { ...analysis, rulesOnly: true }, { available: false, unavailable: "no saved run" } as const]) {
      const { unmount } = render(<PostmortemCard postmortem={postmortem} />);
      const text = (screen.getByTestId("assistant-postmortem").textContent ?? "").replace(/nothing was changed/gi, "");
      expect(text).not.toMatch(CLAIMED_WRITE);
      unmount();
    }
  });
});
