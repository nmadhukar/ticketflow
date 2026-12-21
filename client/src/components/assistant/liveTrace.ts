/**
 * The live "Thinking" pane's pure half: what each assistant tool call the agent makes is shown as.
 *
 * A tool name looks like `ticketflow_get_ticket` (MCP namespace) or `get_ticket` (bare, whichever
 * layer strips the prefix). The store removes the namespace and reads the remaining parts, so the
 * same rules cover both, plus `read_ticket` / `get_ticket_by_id` / `lookup_knowledge` style names.
 * Nothing here is a model call: labels come from a fixed table, and an unknown tool falls back to
 * its own name tidied up, so a new MCP tool still appears in the pane.
 */
export interface TraceLabels {
  /** The line while the call is in flight: "Reading the ticket…". */
  running: string;
  /** The line once its result is back: "Read the ticket". */
  done: string;
}

const LABELS: Array<{ match: RegExp; running: string; done: string }> = [
  // check_duplicate before the generic ticket rule: "duplicate" is the point of the call.
  { match: /duplicate/i, running: "Checking for duplicates…", done: "Checked for duplicates" },
  { match: /next.?best.?action/i, running: "Finding the best next action…", done: "Found the best next action" },
  { match: /propose/i, running: "Preparing a draft card…", done: "Prepared a draft card" },
  { match: /postmortem/i, running: "Analysing the reopen…", done: "Analysed the reopen" },
  { match: /proven/i, running: "Searching proven solutions…", done: "Searched proven solutions" },
  { match: /knowledge/i, running: "Searching the knowledge base…", done: "Searched the knowledge base" },
  { match: /document/i, running: "Looking through the documents…", done: "Looked through the documents" },
  { match: /citation/i, running: "Checking the citation…", done: "Checked the citation" },
  { match: /history/i, running: "Reading the ticket history…", done: "Read the ticket history" },
  { match: /comment/i, running: "Reading the comments…", done: "Read the comments" },
  { match: /report|statistic|stat\b/i, running: "Reading the numbers…", done: "Read the numbers" },
  { match: /activit|notif/i, running: "Checking recent activity…", done: "Checked recent activity" },
  { match: /team|department|routing|member|user/i, running: "Checking who owns this…", done: "Checked the team" },
  { match: /ticket/i, running: "Reading the ticket…", done: "Read the ticket" },
];

/** Turns a tool name into readable words when no rule matches: "get_ticket" → "Get ticket". */
function humanize(name: string): string {
  const words = name
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!words) return name;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The tool name the model called, without the MCP namespace (`ticketflow_`). */
export function baseToolName(name: string): string {
  return name.replace(/^ticketflow_/i, "").trim();
}

/** The label for one tool call, in its running or done state. NEVER throws on an unknown name. */
export function labelForTool(name: string, done: boolean): string {
  const base = baseToolName(name);
  const rule = LABELS.find((r) => r.match.test(base));
  if (rule) return done ? rule.done : rule.running;
  const readable = humanize(base);
  return done ? `${readable} — done` : `Running ${base || "a tool"}…`;
}

/** The short summary line: "3 steps · duration: 1.4s" (or "1 step · under a second"). */
export function traceSummary(count: number, ms: number): string {
  const steps = `${count} ${count === 1 ? "step" : "steps"}`;
  if (ms < 1000) return `${steps} · under a second`;
  const seconds = (ms / 1000).toFixed(1);
  return `${steps} · duration: ${seconds}s`;
}
