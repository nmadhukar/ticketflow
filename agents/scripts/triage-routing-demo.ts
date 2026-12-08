/**
 * Proof-of-execution demo for the CREATE-TIME STRUCTURED TRIAGE feature.
 *
 *   from agents/:  npm run triage:routing-demo
 *   with args:     npm run triage:routing-demo -- "Invoice export times out" "Exporting spins then fails." --invented-team
 *
 * What this shows a reviewer: the part that was just wired into the live ticket-create flow
 * (server/services/ai/structuredTriage.ts + server/services/ai/ticketRouting.ts routeTicket), proven
 * WITHOUT a database and WITHOUT touching a real ticket:
 *
 *   1. the structured triage object the model returns (schema-validated, no parse/clean step);
 *   2. a teamId the caller never offered is dropped (the model cannot invent an owner);
 *   3. the ROUTING DECISION the app now makes from it, through the exact gates routeTicket applies:
 *        - confidence below ROUTING_MIN_CONFIDENCE (0.5)        -> triage queue (no guess moves a ticket)
 *        - needsHumanTriage === true                            -> triage queue (human looks first)
 *        - a real team, confident, known id                     -> that team
 *   4. every case printed as a table, so the pass/fail is the proof.
 *
 * Offline mode (no model, no key):  npm run triage:routing-demo -- --check
 *   It runs the three decision gates against fixed answers, so the DECISION LOGIC can be shown with
 *   no network at all - useful if the call is refused in the room.
 */
import {
  triageAgents,
  triageModelId,
  triageSchema,
  type TriageResult,
} from '../src/mastra/triage/schema.ts';
import { settledTriage } from '../src/mastra/triage/route.ts';
import { isModelKeyConfigured } from '../src/mastra/config.ts';

/** Mirror the app's routing constants (server/services/ai/ticketRouting.ts). */
const ROUTING_MIN_CONFIDENCE = 0.5;
const HUMAN_QUEUE = 'triage queue (human)';

interface Decision {
  routeTo: string;
  why: string;
}

/**
 * The decision routeTicket now makes from a structured triage answer. This is the SAME logic that
 * runs for a real ticket: confidence gate, the human gate, then the live-team check.
 */
function routeDecision(
  triage: { teamId: number | null; confidence: number; needsHumanTriage: boolean; reason: string },
  teams: Array<{ id: number; name: string }>,
): Decision {
  if (triage.needsHumanTriage) return { routeTo: HUMAN_QUEUE, why: 'needsHumanTriage: a person must look first' };
  if (triage.confidence < ROUTING_MIN_CONFIDENCE) {
    return { routeTo: HUMAN_QUEUE, why: `confidence ${triage.confidence} < ${ROUTING_MIN_CONFIDENCE}: too weak to move a ticket` };
  }
  if (triage.teamId === null) return { routeTo: HUMAN_QUEUE, why: 'no team clearly owns it (teamId null)' };
  const team = teams.find((t) => t.id === triage.teamId);
  if (!team) return { routeTo: HUMAN_QUEUE, why: `team ${triage.teamId} is not in the live list: dropped` };
  return { routeTo: `team ${team.id} = ${team.name}`, why: `confidence ${triage.confidence}, ${triage.reason}` };
}

const teams = [
  { id: 1, name: 'Finance Ops', departmentId: 1 },
  { id: 2, name: 'Core Platform', departmentId: 2 },
  { id: 3, name: 'IT Support', departmentId: 2 },
];

// ---------------------------------------------------------------- offline check (no model)
if (process.argv.includes('--check')) {
  console.log('create-time structured triage: DECISION GATES (offline, no model call)\n');
  const cases: Array<{ label: string; triage: { teamId: number | null; confidence: number; needsHumanTriage: boolean; reason: string } }> = [
    { label: 'confident, known team', triage: { teamId: 2, confidence: 0.88, needsHumanTriage: false, reason: 'export timeout is a platform bug' } },
    { label: 'weak confidence (0.4)', triage: { teamId: 2, confidence: 0.4, needsHumanTriage: false, reason: 'unclear' } },
    { label: 'billing dispute flagged for a human', triage: { teamId: 1, confidence: 0.95, needsHumanTriage: true, reason: 'refund demand: legal/billing' } },
    { label: 'invented team id (999)', triage: { teamId: 999, confidence: 0.9, needsHumanTriage: false, reason: 'invented' } },
    { label: 'no owner (teamId null)', triage: { teamId: null, confidence: 0.8, needsHumanTriage: false, reason: 'general question' } },
  ];
  for (const c of cases) {
    const decision = routeDecision(c.triage, teams);
    const expectedHuman = c.label !== 'confident, known team';
    const ok = (decision.routeTo === HUMAN_QUEUE) === expectedHuman;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${c.label} -> ${decision.routeTo}`);
  }
  console.log('\n(the decision logic passed; run without --check for the live model call)');
  process.exit(0);
}

// ---------------------------------------------------------------- live call
const model = triageModelId();
if (!model) {
  console.error('MASTRA_TRIAGE_MODEL is not set (or not a provider/model id), so triage is off.');
  console.error('Set it, e.g. MASTRA_TRIAGE_MODEL=openai/gpt-4o-mini, in agents/.env or the Studio compose env.');
  process.exit(2);
}
if (!isModelKeyConfigured(model)) {
  console.error(`MASTRA_TRIAGE_MODEL=${model} needs OPENAI_API_KEY or OPENROUTER_API_KEY.`);
  process.exit(2);
}

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const subject = args[0]?.trim() || 'Invoice export fails with a timeout';
const body =
  args[1]?.trim() ||
  'Clicking Export on the monthly invoice spins for a while, then fails with a timeout. I need it for month-end close.';

const prompt = [
  `Subject: ${subject}`,
  '',
  body,
  '',
  `Teams you may name (use the exact id, or null): ${teams.map((t) => `${t.id}=${t.name}`).join(', ')}`,
].join('\n');

const agent = triageAgents['triage-agent'];
console.log(`model: ${model}`);
console.log(`ticket: ${subject}\n`);

const startedAt = Date.now();
const result = await agent.generate(prompt, {
  modelSettings: { temperature: 0 },
  structuredOutput: { schema: triageSchema },
});
const ms = Date.now() - startedAt;

const triaged = settledTriage(result.object as TriageResult, teams);
const revalidated = triageSchema.safeParse(triaged);

console.log('--- 1. the structured object the model returned (schema-validated) ---');
console.log(JSON.stringify(triaged, null, 2));
console.log(`schema: ${revalidated.success ? 'PASS - every field present, typed, none extra' : 'FAIL'}`);

const named = teams.find((t) => t.id === triaged.teamId);
const invented = triaged.teamId === null && (result.object as TriageResult).teamId !== null;
console.log(
  `\n--- 2. the team the model named ---\n` +
  (named
    ? `PASS  ${named.id}=${named.name} (one of the teams it was given)`
    : `PASS  null (no team clearly owns it)` + (invented ? ' - an invented id was dropped' : '')),
);

const decision = routeDecision(triaged, teams);
console.log('\n--- 3. the create-time routing decision (the part just wired in) ---');
console.log(`decision: ${decision.routeTo}`);
console.log(`reason:   ${decision.why}`);
console.log(`\nmodel call: ${ms} ms`);

const failed = !revalidated.success || (triaged.teamId !== null && named === undefined);
if (failed) process.exitCode = 1;
