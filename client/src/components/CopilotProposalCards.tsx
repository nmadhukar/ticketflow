/**
 * One-click cards inside the Ask AI (CopilotKit) copilot chat.
 *
 * The copilot's tools are the read-only customer set plus the proposal tools (propose_ticket,
 * propose_comment, propose_close_ticket). A proposal writes nothing by itself: it returns a pending
 * proposal, and this card is the user's decision on it - Confirm (create / post / close) or Discard.
 * The Confirm request goes to the same server route the older assistant panel used, which re-checks
 * access and runs the write as the signed-in user through the normal ticket service.
 *
 * Rendering here, in the copilot's own chat, is what makes the proposals usable: without a card the
 * customer saw "shall I raise a ticket?" with nothing to click.
 */
import { useEffect, useRef, useState } from "react";
import { ToolCallStatus } from "@copilotkit/react-core/v2";
import { COPILOT_POSTMORTEM_RENDERERS, COPILOT_PROPOSAL_RENDERERS } from "./copilotProposalToolNames";
import { ProposalCard, parseProposal, type ProposalView } from "./assistant/ProposalCard";
import { parsePostmortem, PostmortemCard } from "./assistant/PostmortemCard";

/**
 * The app's own card: a proposal the SERVER prepared, not the model.
 *
 * A customer asking for a ticket gets one even when the model does not propose (proposalCard.ts).
 * There is no tool call to render then, so the popup reads this user's pending proposals and draws
 * them above the composer. Copied from source: the id must be a real proposal id, and the card's
 * Confirm is the same request a tool-made card uses.
 */
export function PendingProposalCards() {
  const [proposals, setProposals] = useState<ProposalView[]>([]);
  const last = useRef<string>("");

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch("/api/assistant/proposals/pending", { credentials: "include" });
        if (!res.ok) return;
        const body = (await res.json()) as { proposals?: ProposalView[] };
        if (!alive) return;
        const list = body.proposals ?? [];
        // Unchanged between polls: leave the component alone so a half-typed edit is never lost.
        const key = list.map((p) => p.proposalId).join(",");
        if (key === last.current) return;
        last.current = key;
        setProposals(list);
      } catch {
        // Offline or not signed in: nothing to show, and the next poll tries again.
      }
    };
    void load();
    const timer = window.setInterval(load, 4000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  if (proposals.length === 0) return null;
  return (
    <div className="border-t px-3 py-2" data-testid="assistant-pending-proposals">
      {proposals.map((proposal) => (
        <ProposalCard key={proposal.proposalId} proposal={proposal} />
      ))}
    </div>
  );
}

/** A tool call whose status the copilot reports for it. */
interface ToolRender {
  status: ToolCallStatus;
  result?: string;
}

export function ProposalRender({ status, result }: ToolRender) {
  if (status !== ToolCallStatus.Complete) return <p className="my-2 text-sm text-muted-foreground">Preparing a draft…</p>;
  const proposal = parseProposal(result);
  // A refused proposal (no access, invalid input, already closed) has no card; the assistant explains it.
  if (proposal) return <ProposalCard proposal={proposal} />;
  return (
    <p className="my-2 text-sm text-muted-foreground">Nothing was prepared (the draft was refused or could not be read). Nothing was written.</p>
  );
}

/**
 * The reopen postmortem: a read-only card, not a decision. The popup's agent id is "default"
 * (CopilotPopupLazy.tsx), so the renderer is registered for that agent under both the namespaced
 * and the bare tool name - the same prefix-stripping uncertainty the proposal renderers handle.
 * Without it the tool result was only plain text and no card appeared.
 */
function PostmortemRender({ status, result }: ToolRender) {
  if (status !== ToolCallStatus.Complete) return <p className="my-2 text-sm text-muted-foreground">Analysing the reopened ticket…</p>;
  const postmortem = parsePostmortem(result);
  if (postmortem) return <PostmortemCard postmortem={postmortem} />;
  return (
    <p className="my-2 text-sm text-muted-foreground">
      No postmortem analysis was available for this ticket. Nothing was changed.
    </p>
  );
}

/**
 * The tool names the copilot's MCP client namespaces; all three render the same decision card.
 *
 * ONE renderer per call, not one per agent: CopilotKit matches a renderer by (agentId, name) and
 * only its built-in card ignores the agent. Without an entry for this agent the proposal call fell
 * through to the default "tool ran" line, so the customer saw "shall I raise a ticket?" with no
 * card - the exact thing this file exists to prevent.
 */
export const copilotToolRenderers = [
  ...COPILOT_PROPOSAL_RENDERERS.map(({ agentId, name }) => ({
    // The MCP client's namespaced name, and the bare one, for whichever layer strips the prefix.
    agentId,
    name,
    render: ProposalRender as never,
  })),
  ...COPILOT_POSTMORTEM_RENDERERS.map(({ agentId, name }) => ({
    agentId,
    name,
    render: PostmortemRender as never,
  })),
];
