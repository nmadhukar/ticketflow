/**
 * Which proposal tool calls the copilot chat draws as a decision card (CopilotProposalCards.tsx
 * renders them; CopilotPopupLazy.tsx registers them with CopilotKit).
 *
 * The reopen postmortem is listed the same way: it is a tool call whose result the copilot draws
 * as a read-only card (PostmortemCard). It is registered under the copilot's own agent id
 * ("default", CopilotPopupLazy.tsx), the one its chat runs under, under both the namespaced and
 * the bare name - the same prefix uncertainty the proposal renderers handle.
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

/** The reopen postmortem tool (server/mcp/appTools.ts), namespaced and bare, for the popup agent. */
export const COPILOT_POSTMORTEM_RENDERERS: ReadonlyArray<{ agentId: string; name: string }> = [
  "ticketflow_reopen_postmortem",
  "reopen_postmortem",
].map((name) => ({ agentId: "default", name }));
