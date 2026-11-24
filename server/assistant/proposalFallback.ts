/**
 * The card a customer gets when they ask for a ticket - guaranteed by code, not by the model.
 *
 * What went wrong, measured on the running copilot: the customer typed "please raise a ticket" and
 * the model called list_routing_options / get_ticket / search_knowledge 12-14 times instead of
 * proposing. The turn hit its step cap and ended with no reply and no card. Every prompt rule, the
 * narrowed tool set and Mastra's per-step `prepareStep` hook were tried; none of them held on the
 * AG-UI path, and a support chat that shows the customer nothing when they ask for a ticket is the
 * worst failure this feature can have.
 *
 * So the app no longer asks. When the model finishes a turn that asked for a ticket and has not
 * proposed one, the app calls the SAME proposal code the tool calls (proposals.ts `proposeTicket`):
 * identical validation, content guard, audit trail, dedupe and 15-minute expiry, and the identical
 * card the customer confirms. Nothing is created here - Confirm still does that.
 *
 * The model's own proposal always wins: if it did propose, this does nothing.
 */

/** The fields a proposal needs, composed from the customer's own words. */
export interface ProposedTicketDraft {
  title: string;
  description: string;
  category: string;
  priority: "urgent" | "high" | "medium";
}

const CATEGORY_HINTS: Array<[RegExp, string]> = [
  [/\b(wifi|wi-fi|network|vpn|internet|connect\w*|laptop|computer|printer|monitor|login|password|account)\b/i, "project"],
  [/\b(invoice|billing|charge|refund|payment|receipt|subscription)\b/i, "support"],
  [/\b(access|permission|role|seat|licence|license|onboard\w*)\b/i, "request"],
];

/**
 * Best-effort category from the customer's words, out of the real TICKET_CATEGORIES
 * (bug / feature / support / enhancement / incident / request).
 *
 * The proposal is reviewed (and editable) on the card before anything is created, so a sensible
 * default is enough; an unknown category is left out rather than guessed, and the reviewer's edit
 * fixes the rest.
 */
export function guessCategory(text: string, allowed: readonly string[]): string | undefined {
  const has = (wanted: string) => allowed.find((category) => category.toLowerCase() === wanted);
  if (/\b(down|outage|broken|not working|cannot|can't|unable)\b/i.test(text)) {
    const incident = has("incident");
    if (incident) return incident;
  }
  // A failing device or connection is a defect report, not a question for support.
  if (/\b(wifi|wi-fi|network|vpn|internet|connect\w*|laptop|computer|printer|monitor)\b/i.test(text) && /\b(not|won't|will not|cannot|can't|unable|error|fails?)\b/i.test(text)) {
    const bug = has("bug");
    if (bug) return bug;
  }
  for (const [pattern, wanted] of CATEGORY_HINTS) {
    if (!pattern.test(text)) continue;
    const match = has(wanted);
    if (match) return match;
  }
  return has("support");
}

/** A short, specific title from the customer's own words; never "Issue" or "Help". */
export function draftTitle(text: string): string {
  const sentence = text
    .replace(/^\s*(please\s+|can you\s+|could you\s+|i want to\s+|kindly\s+)?(raise|create|open|file|submit|log|register)\s+(a\s+|an\s+|new\s+)?(ticket|request)\s*(for\s+me)?\s*[:,.-]?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const source = sentence || "";
  const first = source.split(/(?<=[.!?])\s/)[0].replace(/[.!?]+$/, "").trim();
  const words = first.split(" ").filter(Boolean).slice(0, 12).join(" ");
  const title = words.length > 0 ? words : "Support request";
  return title.charAt(0).toUpperCase() + title.slice(1);
}

/** Urgent only when the customer says they cannot work at all. */
export function draftPriority(text: string): "urgent" | "high" | "medium" {
  if (/\b(cannot|can't|unable to)\s+(work|do anything|access anything|log ?in)\b|\bblocked entirely\b|\bentirely blocked\b|\bdown for everyone\b/i.test(text)) {
    return "urgent";
  }
  if (/\b(asap|urgent|immediately|deadline|client meeting|board)\b/i.test(text)) return "high";
  return "medium";
}

/** The draft to propose, from the customer's message. Their own words, never an invented detail. */
export function composeTicketDraft(message: string, allowedCategories: readonly string[]): ProposedTicketDraft {
  const text = message.trim();
  return {
    title: draftTitle(text),
    // The message IS the description: it records what the customer said, and the card is editable.
    description: text,
    category: guessCategory(text, allowedCategories) ?? "support",
    priority: draftPriority(text),
  };
}
