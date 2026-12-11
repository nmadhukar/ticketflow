/**
 * The guardrail on EVERY TicketFlow run: a turn that burned its tool-call budget on loops is marked
 * failed in Studio's Traces, instead of showing as a green "OK".
 *
 * WHY. The copilot's real failure (server/mastra/agents/ticket-agent.ts) was a turn that called
 * get_ticket fourteen times, search_knowledge, and never proposed: it spent its step budget, ended
 * with no card and no answer, and Studio listed it as OK. The eval-time scorers (trajectory-rules.ts,
 * `tool-sequence`) catch it only when the case is replayed; this processor catches it on the LIVE
 * run, so the next occurrence is visible the moment it happens.
 *
 * WHERE IT ACTS. `processOutputResult` runs once, at the end of the turn, with the whole message
 * list - the only point that can see the complete sequence of tool calls AND the final answer.
 * It never changes a message, never aborts a run: a run that already happened cannot be improved by
 * refusing it, so the cost is exactly one span error (the same call the content guard makes:
 * refused-run-marker.ts).
 *
 * WHAT COUNTS AS A LOOP. The same rules the eval grader uses, in the same order: a read tool called
 * past MAX_READ_REPEATS, or an identical call twice in a row with the same arguments. A turn that
 * ends without ANY words is the other half of the observed failure and is marked too. The rules
 * themselves live in trajectory-rules.ts (pure), so the live alarm and the scores can never disagree.
 */
import { toolCallsOf } from '../evaluation/tool-calls.ts';
import { readAnswerText } from '../evaluation/read-output.ts';
import { checkTrajectory, type TrajectoryFinding } from '../evaluation/trajectory-rules.ts';

export const TOOL_BUDGET_PROCESSOR_ID = 'ticketflow-tool-budget';

/** The error name a loop-broken run is stored with, so Studio's Traces can filter on it. */
export const TOOL_BUDGET_ERROR_NAME = 'ToolCallBudgetExceeded';

/** A run needs at least this many tool calls before the loop rules are worth checking. */
export const MIN_CALLS_TO_CHECK = 2;

/** The findings that make a turn a FAILURE: a loop, or a turn that said nothing at all. */
const ALARM_RULES = new Set<TrajectoryFinding['rule']>(['read-loop', 'repeated-call', 'empty-answer']);

/**
 * The alarm's message: category and counts only. Never a ticket id, an argument or an answer - the
 * message may be stored in a shared Studio trace.
 */
export function budgetMessage(findings: TrajectoryFinding[], callCount: number): string {
  const rules = [...new Set(findings.map((finding) => finding.rule))];
  return `Tool-call budget exceeded (${callCount} calls): ${rules.join(', ')}.`;
}

/**
 * The findings that break this turn, from the message list. Empty means the turn was sound (or had
 * too few calls to be a loop). Never throws: reading a malformed list is not worth failing a run.
 */
export function budgetFindings(messages: unknown[], answer?: string): TrajectoryFinding[] {
  try {
    const calls = toolCallsOf(messages);
    if (calls.length < MIN_CALLS_TO_CHECK) return [];
    return checkTrajectory(calls, answer).filter((finding) => ALARM_RULES.has(finding.rule));
  } catch {
    return [];
  }
}

/**
 * Marks the turn's run as failed when it was a loop. Returns the findings that fired, so a test can
 * assert the rule without a model.
 */
export function markBudgetExceeded(messages: unknown[], answer: string | undefined, tracingContext: unknown): TrajectoryFinding[] {
  const findings = budgetFindings(messages, answer);
  if (findings.length === 0) return findings;
  const callCount = toolCallsOf(messages).length;
  const runSpan = runSpanOf(tracingContext);
  const errorFn = (runSpan as { error?: unknown } | undefined)?.error;
  if (typeof errorFn === 'function') {
    const error = new Error(budgetMessage(findings, callCount));
    error.name = TOOL_BUDGET_ERROR_NAME;
    // endTree: false - the turn is over; only the row is marked failed.
    (errorFn as (args: { error: Error; endTree: boolean }) => unknown).call(runSpan, { error, endTree: false });
  }
  return findings;
}

/** The run span this processor is running inside, if the tracing context offers one. */
function runSpanOf(tracingContext: unknown): { type?: string } | undefined {
  const span = (tracingContext as { currentSpan?: { type?: string; findParent?: (type: string) => unknown } } | undefined)
    ?.currentSpan;
  if (!span) return undefined;
  const runSpan = span.type === 'agent_run' ? span : span.findParent?.('agent_run');
  return runSpan && typeof runSpan === 'object' ? (runSpan as { type?: string }) : undefined;
}

interface ResultArgs {
  messages: unknown[];
  result?: { text?: unknown };
  tracingContext?: unknown;
}

/**
 * The processor object (an object, not a subclass: Mastra only reads processOutputResult, and this
 * package needs no extra type for it - the same reasoning as content-guard.ts). It filters itself
 * out whenever `enabled` is false, which is the off switch a Studio Playground can set.
 */
export function toolBudgetAlarm({ enabled = true }: { enabled?: boolean } = {}) {
  return {
    id: TOOL_BUDGET_PROCESSOR_ID,
    // Shown in Studio's Processors page: what this alarm does, in one line.
    description:
      'Output guard: marks a turn FAILED in Studio Traces when it looped (repeated reads, the same call twice) or ended with no answer. Changes no message.',
    async processOutputResult({ messages, result, tracingContext }: ResultArgs) {
      if (!enabled) return messages as never;
      // The answer is read the way the eval runner reads it, so "no words" means the same thing in
      // both places; result.text is the preferred source when Mastra provides it.
      const text = typeof result?.text === 'string' && result.text.trim() ? result.text : readAnswerText(messages);
      const findings = markBudgetExceeded(messages, text, tracingContext);
      if (findings.length > 0) {
        // One line in the service log: an operator tracing a "why did that turn fail" starts here.
        console.warn(`[ticketflow-agents] ${budgetMessage(findings, toolCallsOf(messages).length)}`);
      }
      // Messages are untouched: the alarm is a record, not a rewrite (unlike the secret shield).
      return messages as never;
    },
  };
}

/**
 * The refusal marker's name, re-exported so a caller importing this module can tell the two error
 * kinds apart in a trace without importing refused-run-marker.ts as well.
 */
export { REFUSAL_ERROR_NAME } from '../refused-run-marker.ts';
