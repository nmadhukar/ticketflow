import type { User } from "@shared/schema";
import type { AssistantAgentId } from "@shared/assistant";
import { randomUUID } from "node:crypto";

/**
 * Guarantees the card when a customer asks for a ticket.
 *
 * Measured on the running copilot: the customer typed "please raise a ticket", the model called
 * list_routing_options / get_ticket / search_knowledge 12-14 times instead of proposing, the turn hit
 * its step cap and the customer saw no reply and no card. Prompt rules, a narrowed tool set and
 * Mastra's per-step `prepareStep` hook were all tried and none held on the AG-UI path.
 *
 * So the app no longer asks the model to do it. When the turn's message asked for a ticket, this
 * calls the SAME proposal code the tool calls (proposals.ts `proposeTicket`): identical validation,
 * content guard, audit trail, dedupe and 15-minute expiry, and the identical card the customer
 * confirms. Nothing is created here; Confirm still does that.
 *
 * A proposal the model DID make always wins: `proposeTicket` dedupes an identical draft inside ten
 * minutes, so a second call for the same ticket is refused harmlessly and the first card stays.
 */
export async function ensureProposalCard(
  who: { user: Pick<User, "id" | "role"> & User; agentId: AssistantAgentId },
  body: unknown,
): Promise<void> {
  const { isAssistantEnabled } = await import("../assistant/config");
  if (!isAssistantEnabled()) return;
  // Only the customer's agent proposes tickets; the staff agent offers propose_comment only.
  if (who.agentId !== "support-assistant") return;

  const { asksForTicket, newestUserText } = await import("../mastra/agents/propose-first");
  const message = newestUserText((body as { messages?: unknown } | undefined)?.messages);
  if (!message || !asksForTicket(message)) return;

  const { composeTicketDraft } = await import("../assistant/proposalFallback");
  const { TICKET_CATEGORIES } = await import("@shared/constants");
  const proposals = await import("../assistant/proposals");

  try {
    const card = await proposals.proposeTicket(
      who.user,
      { runId: randomUUID(), agentId: who.agentId },
      composeTicketDraft(message, TICKET_CATEGORIES),
    );
    console.error(`[assistant] proposal card ready for ${who.user.id} (${card.proposalId})`);
  } catch (error) {
    // A refusal (content guard, validation, an identical draft already proposed) is a normal
    // outcome: the chat still shows the model's answer, and "New ticket" is always available.
    // Never fail the run over it.
    console.warn(
      `proposal card not prepared [${error instanceof Error ? `${error.name}: ${error.message}` : "error"}]`,
    );
  }
}
