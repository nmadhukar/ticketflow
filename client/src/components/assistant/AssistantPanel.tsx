import { CopilotChat, CopilotKitProvider, ToolCallStatus } from "@copilotkit/react-core/v2";
import type { AssistantAgentId } from "./AssistantShell";
import { parseProposal, ProposalCard } from "./ProposalCard";
import { parsePostmortem, PostmortemCard } from "./PostmortemCard";

/**
 * The chat itself, loaded on demand by AssistantShell. The browser talks only to this app's
 * /api/copilotkit with its session cookie; the server picks the agent from the user's role and
 * refuses any other, so `agentId` here only has to match it. CopilotKit's stylesheet arrives with
 * this chunk (see copilotKitStyles in vite.config.ts).
 *
 * A proposed ticket or comment is shown as a card the user confirms (ProposalCard); nothing is
 * written until they do. A reopen postmortem is shown as its own read-only card (PostmortemCard):
 * it has nothing to confirm, and it must show whether it rests on judged evidence or on rules alone.
 *
 * A renderer is matched by the exact tool name, so every name the MCP client may present is listed:
 * the namespaced one the copilot uses, and the bare one for whichever layer strips the prefix.
 */
const INTRO: Record<AssistantAgentId, string> = {
  "support-assistant": "Ask about your tickets, or describe a problem and I'll look for an answer or prepare a ticket for you.",
  "ticket-assistant": "Ask about a ticket, the queue, or a fix. I can draft comments for you to confirm; I never post on my own.",
};

type ToolRender = { status: ToolCallStatus; result?: string };

function ProposalRender({ status, result }: ToolRender) {
  if (status !== ToolCallStatus.Complete) return <p className="my-2 text-sm text-muted-foreground">Preparing a draft…</p>;
  const proposal = parseProposal(result);
  // A refused proposal (no access, invalid input) has no card; the assistant explains it.
  if (proposal) return <ProposalCard proposal={proposal} />;
  // A card was promised in the answer but the result could not be read (or the tool was refused):
  // say so instead of rendering nothing, which is exactly how "no Confirm button appeared" felt.
  return (
    <p className="my-2 text-sm text-muted-foreground">
      Nothing was prepared (the draft was refused or could not be read). Nothing was written.
    </p>
  );
}

/**
 * The reopen postmortem. Unlike a proposal it can legitimately produce no card: a refusal, or a
 * result we cannot read. Say nothing then - the assistant's own answer already explains it - rather
 * than render a card that looks like an analysis it does not have.
 */
function PostmortemRender({ status, result }: ToolRender) {
  if (status !== ToolCallStatus.Complete) return <p className="my-2 text-sm text-muted-foreground">Analysing the reopened ticket…</p>;
  const postmortem = parsePostmortem(result);
  return postmortem ? <PostmortemCard postmortem={postmortem} /> : null;
}

const renderToolCalls = [
  ...["ticketflow_propose_ticket", "ticketflow_propose_comment"].map((name) => ({
    name,
    render: ProposalRender as never,
  })),
  // The staff agent's read-only reopen analysis (server/mcp/appTools.ts reopen_postmortem).
  ...["ticketflow_reopen_postmortem", "reopen_postmortem"].map((name) => ({
    name,
    render: PostmortemRender as never,
  })),
];

export default function AssistantPanel({ agentId }: { agentId: AssistantAgentId }) {
  return (
    <CopilotKitProvider
      runtimeUrl="/api/copilotkit"
      useSingleEndpoint={false}
      credentials="include"
      showDevConsole={false}
      renderToolCalls={renderToolCalls}
    >
      <CopilotChat agentId={agentId} labels={{ chatInputPlaceholder: "Ask the assistant…", welcomeMessageText: INTRO[agentId] }} />
    </CopilotKitProvider>
  );
}
