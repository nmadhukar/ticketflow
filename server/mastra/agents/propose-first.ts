/**
 * When the customer's copilot must propose a ticket FIRST.
 *
 * The observed failure: the customer typed "please raise a ticket", the model called get_ticket(1),
 * get_ticket(2), ... search_knowledge, burned every step, and the turn ended with no reply and no
 * proposal card. Prompt rules did not stop it, so the agent is given nothing to explore with on that
 * turn: `toolsForTicketRequest` returns only propose_ticket (plus get_ticket, for a follow-up on a
 * ticket the customer named).
 *
 * Kept here, free of any Mastra import, so the rule is unit-tested directly: ticket-agent.ts cannot
 * be imported by Jest (it pulls in an ESM-only provider package).
 */

/**
 * A message that asks for a ticket, in the words a customer actually uses.
 *
 * Deliberately broad: a false positive costs nothing (the model is offered the proposal and can still
 * answer from it), while a false negative is exactly the failure above.
 */
const TICKET_REQUEST =
  /\b(raise|create|open|file|submit|log|register|escalate|forward|report)\b[^.?!]{0,40}\b(ticket|request|issue|case|problem)\b|\b(ticket|request)\b[^.?!]{0,25}\b(please|pls|for me)\b|\bnew ticket\b|\bticket\s+(kavali|kavale|kavalsi|cheyandi|chesi)\b/i;

/** True when the message asks for a ticket to be raised. */
export function asksForTicket(message: string): boolean {
  return TICKET_REQUEST.test(message);
}

/** The tools a ticket request may use; everything else is withheld for that turn. */
export const TICKET_REQUEST_TOOLS = ["ticketflow_propose_ticket", "ticketflow_get_ticket"] as const;

/**
 * The narrowed tool set, or the full one when nothing to narrow is present (a changed namespace
 * must not silently disable the assistant).
 */
export function toolsForTicketRequest(tools: Record<string, unknown>): Record<string, unknown> {
  const selected = Object.fromEntries(
    Object.entries(tools).filter(([name]) => (TICKET_REQUEST_TOOLS as readonly string[]).includes(name)),
  );
  return Object.keys(selected).length > 0 ? selected : tools;
}

/** The newest USER message, in whatever shape the step's options carry (string or content parts). */
export function newestUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: unknown; content?: unknown } | undefined;
    if (!message || typeof message !== "object" || message.role !== "user") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) continue;
    return content
      .map((part) => (part && typeof part === "object" ? (part as { text?: unknown }).text : undefined))
      .filter((text): text is string => typeof text === "string")
      .join("\n");
  }
  return "";
}
