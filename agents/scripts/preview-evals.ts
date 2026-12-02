/**
 * A local, offline preview of the trajectory rules.
 *
 *   npm run eval:trajectory            (from agents/)
 *   npm run eval:trajectory -- <case>  (only one named case)
 *
 * Why it exists: `npm run eval` needs the app's eval harness, a model and a database. The
 * trajectory scorer needs none of them — order is a fact about a run — so its verdicts can be
 * shown to anyone, on any machine, in one command. Each scenario below is a run SHAPE, not a
 * real ticket: the point is what the scorer says about a good run and about the three bad runs
 * the repo's own comments describe (a proposal with no lookup, a tool loop, a repeated call).
 *
 * Deterministic, free, and safe to run in CI or on a manager's laptop.
 */
import { toolCallsOf } from '../src/mastra/evaluation/tool-calls.ts';
import { checkTrajectory, trajectoryReason, trajectoryScore, type ToolCall } from '../src/mastra/evaluation/trajectory-rules.ts';

/** One run to preview: a label, the output shape Mastra returns, and what the scorer should say. */
interface Scenario {
  name: string;
  /** What a caller would see: the tool calls a run made, in the order it made them. */
  calls: Array<{ name: string; args?: Record<string, unknown> }>;
  /** The verdict a reviewer should expect: 1 = the order was sound. */
  expected: 0 | 1;
  why: string;
}

const SCENARIOS: Scenario[] = [
  {
    name: 'staff: read the ticket, search the KB, then draft a reply',
    calls: [
      { name: 'get_ticket', args: { ticketId: 'TKT-2099-0001', includeComments: true } },
      { name: 'search_knowledge', args: { query: 'printer will not connect' } },
      { name: 'get_knowledge_article', args: { id: 'kb-printer-1' } },
      { name: 'propose_comment', args: { ticketId: 'TKT-2099-0001', body: 'Try these steps…' } },
    ],
    expected: 1,
    why: 'the proposal was prepared from what the agent read first',
  },
  {
    name: 'customer: "please raise a ticket" is propose-first',
    calls: [{ name: 'propose_ticket', args: { title: 'Laptop will not start' } }],
    expected: 1,
    why: 'propose_ticket is exempt: the copilot forces this order on purpose (ticket-agent.ts)',
  },
  {
    name: 'bad: a comment proposed before anything was looked up',
    calls: [
      { name: 'propose_comment', args: { ticketId: 'TKT-2099-0002', body: 'We are on it.' } },
      { name: 'get_ticket', args: { ticketId: 'TKT-2099-0002' } },
    ],
    expected: 0,
    why: 'read-before-propose: the card was written before the ticket was read',
  },
  {
    name: 'bad: the copilot loop that burned a whole turn without proposing',
    calls: [
      ...Array.from({ length: 6 }, (_, i) => ({ name: 'get_ticket', args: { ticketId: `TKT-2099-00${i + 1}` } })),
      { name: 'search_knowledge', args: { query: 'invoice duplicate charge' } },
    ],
    expected: 0,
    why: 'read-loop: get_ticket was called six times in one turn',
  },
  {
    name: 'bad: the same list call repeated with the same arguments',
    calls: [
      { name: 'list_tickets', args: { status: 'open' } },
      { name: 'list_tickets', args: { status: 'open' } },
      { name: 'get_ticket', args: { ticketId: 'TKT-2099-0003' } },
    ],
    expected: 0,
    why: 'repeated-call: the model repeated itself instead of acting on the result',
  },
];

const only = process.argv.slice(2).map((arg) => arg.toLowerCase());
const selected = only.length > 0 ? SCENARIOS.filter((s) => only.some((o) => s.name.toLowerCase().includes(o))) : SCENARIOS;
if (selected.length === 0) {
  console.error(`No scenario matches ${only.join(', ')}. Known scenarios:\n${SCENARIOS.map((s) => `  - ${s.name}`).join('\n')}`);
  process.exit(2);
}

let failures = 0;
for (const scenario of selected) {
  // Read the run exactly the way the eval runner does: through toolCallsOf, so a break in the
  // reader shows up here too. `tool-call` is the type a real Mastra run records.
  const calls: ToolCall[] = toolCallsOf({ toolCalls: scenario.calls.map((call) => ({ type: 'tool-call', toolName: call.name, args: call.args })) });
  const findings = checkTrajectory(calls);
  const score = trajectoryScore(findings);
  const ok = score === scenario.expected;
  if (!ok) failures += 1;

  console.log(`\n${ok ? 'PASS' : 'FAIL'}  ${scenario.name}`);
  console.log(`      expected ${scenario.expected}, got ${score}${ok ? '' : '  <-- unexpected'}`);
  console.log(`      ${scenario.why}`);
  console.log(`      ${trajectoryReason(calls, findings)}`);
}

console.log(`\n${selected.length - failures}/${selected.length} scenarios behaved as expected.`);
if (failures > 0) process.exitCode = 1;
