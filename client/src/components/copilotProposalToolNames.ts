/**
 * Which proposal tool calls the copilot chat draws as a decision card (CopilotProposalCards.tsx
 * renders them; CopilotPopupLazy.tsx registers them with CopilotKit).
 *
 * Kept here, apart from the CopilotKit import, for two reasons:
 * - It is the part a test can pin: CopilotKit matches a renderer by (agentId, tool name) and only
 *   its own built-in card ignores the agent. A renderer registered under the wrong agent, or with
 *   the MCP namespace stripped from the name, rendered nothing - the customer got "shall I raise a
 *   ticket?" as plain text with no card to confirm.
 * - The list follows the product's agents (shared/assistant), so a renamed agent cannot go bare.
 */
import { ASSISTANT_AGENT_IDS } from "@shared/assistant";

const PROPOSAL_TOOLS = ["propose_ticket", "propose_comment", "propose_close_ticket"] as const;

/** One entry per agent, per tool, under the MCP-namespaced name and the bare one. */
export const COPILOT_PROPOSAL_RENDERERS: ReadonlyArray<{ agentId: string; name: string }> =
  ASSISTANT_AGENT_IDS.flatMap((agentId) => [
    ...PROPOSAL_TOOLS.map((name) => ({ agentId, name: `ticketflow_${name}` })),
    ...PROPOSAL_TOOLS.map((name) => ({ agentId, name })),
  ]) as ReadonlyArray<{ agentId: string; name: string }>;
