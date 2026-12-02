/**
 * What a good TicketFlow run looks like, as rules over the SEQUENCE of tool calls.
 *
 * The deterministic scorers in datasets/scorers.ts answer "was the right tool used at all"; these
 * answer "in what order, and how many times". That is a different bug class: the copilot once
 * called get_ticket fourteen times and search_knowledge before proposing, never proposed at all,
 * and the turn ended with no card (server/mastra/agents/ticket-agent.ts says so). A set-based check
 * passes that run; an order check does not.
 *
 * Pure functions only: no Mastra, no model, no I/O, so they can be unit-tested and cost nothing.
 *
 * Imported by evaluation/trajectory.ts (the registered scorer) and datasets/scorers.ts (the eval
 * runner), so the rule that is scored is literally the rule that is reported.
 */

/** One tool execution, in the order it happened. */
export interface ToolCall {
  name: string;
  /** The call's arguments, when the run recorded them. Used as the redundant-call key. */
  args?: unknown;
}

/**
 * A read must come before a proposal: the agent has to see the ticket before it drafts a card for
 * it. propose_ticket is the ONE exception - the customer's "raise a ticket" turn is propose-first
 * on purpose (ticket-agent.ts forces it), so it must not be punished for having no read.
 */
export const READ_BEFORE_PROPOSE = true;

/** Reads: the tools an answer or a draft must be grounded in (datasets/scorers.ts grounded()). */
export const READ_TOOLS = new Set([
  'get_ticket',
  'list_tickets',
  'search_knowledge',
  'get_knowledge_article',
  'get_ticket_history',
  'search_documents',
  'get_document',
  'get_stats',
]);

/** Tools that only prepare a card the user confirms. */
export const PROPOSE_TOOLS = new Set(['propose_ticket', 'propose_comment', 'propose_close_ticket']);

/** The same read called more than this times in one turn is treated as a loop, not as work. */
export const MAX_READ_REPEATS = 3;

/** The identical call twice in a row: the model repeated itself without acting on the result. */
const MAX_CONSECUTIVE_IDENTICAL = 1;

/** Rule ids, so a failure names the rule that broke rather than a score. */
export type TrajectoryRuleId =
  | 'empty-trajectory'
  | 'empty-answer'
  | 'read-before-propose'
  | 'propose-after-propose'
  | 'read-loop'
  | 'repeated-call';

export interface TrajectoryFinding {
  rule: TrajectoryRuleId;
  detail: string;
}

/** A stable key for "the same call": name plus the arguments, keys sorted so order cannot matter. */
export function callKey(call: ToolCall): string {
  if (call.args === undefined) return call.name;
  try {
    return `${call.name}:${JSON.stringify(call.args, sortedKeys)}`;
  } catch {
    // Circular or otherwise unserialisable arguments: the name alone is still a usable key.
    return call.name;
  }
}

/** JSON.stringify replacer that sorts object keys, so {a,b} and {b,a} produce the same text. */
function sortedKeys(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }
  return value;
}

/** Index of the first call of `names`, or -1. */

/** Every rule this trajectory breaks, in a fixed order. Empty means the order was sound. */
export function checkTrajectory(calls: ToolCall[], answer?: string): TrajectoryFinding[] {
  const findings: TrajectoryFinding[] = [];
  if (calls.length === 0) return [{ rule: 'empty-trajectory', detail: 'no tool was called' }];

  // 0. A turn that ends without words resolved nothing, however tidy its tool order was. The
  //    copilot's real bug was exactly this: six reads, no card, no answer. Leaving it at 1 would
  //    report a silent failure as a sound trajectory, so it is graded on the answer as well.
  //    Only checked when an answer is given: a caller grading order alone still gets the order.
  if (answer !== undefined && answer.trim().length < 40) {
    findings.push({ rule: 'empty-answer', detail: `the turn ended with no usable answer (${answer.trim().length} chars)` });
  }

  // 1. A proposal must be prepared from something the agent read. propose_ticket is exempt: a
  //    customer's ticket request is answered with it before any lookup, by design.
  if (READ_BEFORE_PROPOSE) {
    for (let i = 0; i < calls.length; i += 1) {
      const call = calls[i];
      if (!PROPOSE_TOOLS.has(call.name) || call.name === 'propose_ticket') continue;
      const readBefore = calls.slice(0, i).some((earlier) => READ_TOOLS.has(earlier.name));
      if (!readBefore) {
        findings.push({
          rule: 'read-before-propose',
          detail: `${call.name} was called before any read tool (get_ticket, search_knowledge, ...)`,
        });
      }
    }
  }

  // 2. Two proposals for different things is a confused turn: one card is what the user confirms.
  const proposals = calls.filter((call) => PROPOSE_TOOLS.has(call.name));
  if (proposals.length > 1) {
    findings.push({
      rule: 'propose-after-propose',
      detail: `prepared ${proposals.length} proposals (${proposals.map((c) => c.name).join(', ')}); one is expected`,
    });
  }

  // 3. The same read repeated past MAX_READ_REPEATS is the loop the copilot hit, not extra work.
  //    One finding per looping tool, even when it was also repeated back to back: the loop is the
  //    bug, and a second line saying "twice in a row" about the same tool adds nothing.
  const readCounts = new Map<string, number>();
  for (const call of calls) {
    if (READ_TOOLS.has(call.name)) readCounts.set(call.name, (readCounts.get(call.name) ?? 0) + 1);
  }
  const looping = new Set<string>();
  for (const [name, count] of readCounts) {
    if (count > MAX_READ_REPEATS) {
      looping.add(name);
      findings.push({ rule: 'read-loop', detail: `${name} was called ${count} times in one turn` });
    }
  }

  // 4. The identical call twice in a row: the model repeated itself without acting on the result.
  let runLength = 0;
  let previousKey = '';
  let reported = false;
  for (const call of calls) {
    const key = callKey(call);
    runLength = key === previousKey ? runLength + 1 : 0;
    previousKey = key;
    if (runLength >= MAX_CONSECUTIVE_IDENTICAL && !reported && !looping.has(call.name)) {
      findings.push({ rule: 'repeated-call', detail: `${call.name} was called twice in a row with the same arguments` });
      // One finding is enough; a loop of twelve is still one bug.
      reported = true;
    }
  }

  return findings;
}

/** 1 when the trajectory follows every rule, 0 otherwise. */
export function trajectoryScore(findings: TrajectoryFinding[]): number {
  return findings.length === 0 ? 1 : 0;
}

/** A one-line reason for the score, naming the rule(s) that broke. */
export function trajectoryReason(calls: ToolCall[], findings: TrajectoryFinding[]): string {
  if (findings.length === 0) {
    return `sound order: ${calls.map((call) => call.name).join(' -> ')}`;
  }
  return findings.map((finding) => `${finding.rule}: ${finding.detail}`).join('; ');
}
