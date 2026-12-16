import { ASSISTANT_AGENT_IDS } from "@shared/assistant";
import { COPILOT_POSTMORTEM_RENDERERS, COPILOT_PROPOSAL_RENDERERS } from "../copilotProposalToolNames";

/**
 * The copilot's proposal cards are matched by (agentId, tool name). CopilotKit only lets its own
 * built-in card ignore the agent, so a renderer registered under the wrong agent - or with the MCP
 * namespace stripped from the name - silently rendered nothing: the customer got "shall I raise a
 * ticket?" as plain text with no card to press Confirm on.
 */
const PROPOSALS = [
  "ticketflow_propose_ticket",
  "ticketflow_propose_comment",
  "ticketflow_propose_close_ticket",
  "propose_ticket",
  "propose_comment",
  "propose_close_ticket",
];

describe("copilot proposal renderers", () => {
  it("covers every proposal tool, namespaced and bare, for every agent", () => {
    const registered = new Set(COPILOT_PROPOSAL_RENDERERS.map((r) => `${r.agentId}|${r.name}`));
    for (const agentId of ASSISTANT_AGENT_IDS) {
      for (const name of PROPOSALS) {
        expect(registered.has(`${agentId}|${name}`)).toBe(true);
      }
    }
  });

  it("draws the reopen postmortem under the popup's agent id, namespaced and bare", () => {
    const registered = new Set(COPILOT_POSTMORTEM_RENDERERS.map((r) => `${r.agentId}|${r.name}`));
    expect(registered.has("default|ticketflow_reopen_postmortem")).toBe(true);
    expect(registered.has("default|reopen_postmortem")).toBe(true);
  });
});
