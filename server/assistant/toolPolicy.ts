import type { AssistantAgentId } from "@shared/assistant";

/**
 * The MCP tools each assistant may call, by the names the public MCP server registers them under
 * (server/mcp/*). Read tools only for now: writes come later through a proposal and an explicit
 * confirmation in the UI, never as a direct tool call.
 *
 * Listing a tool here grants nothing by itself. Every tool runs as the signed-in user and applies
 * the same service rules as REST (ticketAccess, workspaceReads, document visibility), so a manager
 * or admin sees what their own role sees and a customer only their own tickets.
 *
 * Never listed: update_ticket, close_ticket, reopen_ticket, delete_ticket, create_ticket,
 * add_comment, mark_notifications_read and every document/policy/guideline/knowledge write.
 */
const SHARED_READS = [
  "whoami",
  "list_tickets",
  "get_ticket",
  "get_ticket_history",
  "search_knowledge",
  "get_knowledge_article",
  "search_proven_solutions",
  "search_documents",
  "get_document",
  "check_citation",
  "list_routing_options",
] as const;

/**
 * Tools that PROPOSE a write (proposals.ts): they record a draft the user confirms on a card, and
 * write nothing to tickets. Customers may propose a ticket or a comment; staff a comment only.
 * Switched off as a whole with ASSISTANT_WRITES_ENABLED=false.
 */
export const ASSISTANT_PROPOSAL_TOOLS: Record<AssistantAgentId, readonly string[]> = {
  // The customer confirms their own ticket is sorted, then closes it from the card.
  "support-assistant": ["propose_ticket", "propose_comment", "propose_close_ticket"],
  "ticket-assistant": ["propose_comment"],
};

/** Values that switch writes off. Any spelling of "off" an operator might reach for counts. */
const OFF_VALUES = new Set(["false", "0", "off", "no", "disabled"]);

/** On unless switched off: an emergency stop must not depend on the exact word typed. */
export function assistantWritesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !OFF_VALUES.has(env.ASSISTANT_WRITES_ENABLED?.trim().toLowerCase() ?? "");
}

export const ASSISTANT_READ_TOOLS: Record<AssistantAgentId, readonly string[]> = {
  // 11 read tools + 3 proposals = 14 (reopen_postmortem is staff-only: a customer has no saved run).
  "support-assistant": SHARED_READS,
  // 19 read tools + 1 proposal (propose_comment) = 20, the count Mastra Studio shows per agent.
  // 21 reads since get_ticket_sla and get_sla_summary joined the staff set.
  "ticket-assistant": [
    ...SHARED_READS,
    "list_guideline_categories",
    "list_teams",
    "get_team",
    "list_departments",
    "list_users",
    "get_stats",
    "list_activity",
    "list_notifications",
    "next_best_action",
    // Reopen postmortem: why the ticket came back, graded from the SAVED run (assistant/postmortem.ts).
    // Staff only on purpose - it reads a staff conversation, and a customer has no saved run.
    "reopen_postmortem",
    // SLA reads: one ticket's SLA state, and the staff SLA summary (breached / at risk lists).
    "get_ticket_sla",
    "get_sla_summary",
    // Continuity Ledger (Idea 6): the staff-internal case file of one ticket. Staff only.
    "get_ticket_ledger",
  ],
};

/**
 * Coverage rule (tests/unit/assistant/toolPolicy): every ticket tool the MCP server registers is
 * either granted to an assistant or recorded here with the reason it is not. This is what keeps the
 * Studio count honest - a new tool cannot silently go missing from both agents.
 */
export const UNGRANTED_TICKET_TOOLS: Record<string, string> = {
  // Granted to the staff assistant only (next_best_action): the customer's assistant has no queue
  // to triage, so it is not a customer tool; it is not a ticket tool either, so it is not listed
  // here (that map is for the ticket tool family).
  create_ticket: "staff assistant proposes a comment; tickets are created by the customer assistant",
  add_comment: "writes on confirm, via propose_comment",
  update_ticket: "staff write, not exposed to a chat",
  close_ticket: "staff write, not exposed to a chat (the customer offers propose_close_ticket)",
  reopen_ticket: "staff write, not exposed to a chat",
  delete_ticket: "destructive",
  mark_notifications_read: "inbox action, not a chat tool",
};
