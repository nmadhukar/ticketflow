/**
 * A live demo of structured triage: one ticket in, one JSON object out.
 *
 *   npm run triage:demo                  (from agents/, needs MASTRA_TRIAGE_MODEL + a key)
 *   npm run triage:demo -- "Invoice" "I was charged twice"
 *
 * What it proves that a prompt-and-parse cannot: there is no "clean the answer" step. The agent is
 * given a Zod schema and returns an object, or it throws. The three checks after the call are the
 * things a reviewer actually cares about:
 *
 *   1. every field is present and of the right type (the schema ran, not a regex);
 *   2. urgencyLevel and priority agree (a schema cannot enforce meaning, so the demo says it);
 *   3. the team the model named is one of the teams it was given (or null).
 *
 * No database, no MCP run, no ticket is created. Only the one model call.
 */
import { triageAgents, triageModelId, triageSchema, type TriageResult } from '../src/mastra/triage/schema.ts';
import { settledTriage } from '../src/mastra/triage/route.ts';
import { isModelKeyConfigured } from '../src/mastra/config.ts';

const model = triageModelId();
const checkOnly = process.argv.includes('--check');

/** The answer used by the offline check; every case changes exactly one field of it. */
const validAnswer = {
  category: 'billing' as const,
  priority: 'high' as const,
  sentiment: 'frustrated' as const,
  urgencyLevel: 4,
  suggestedTags: ['invoice', 'duplicate charge'],
  confidence: 0.86,
  reason: 'The customer was charged twice for the same invoice.',
  needsHumanTriage: false,
  teamId: 1,
};

/**
 * Offline mode: prove the contract without a model.
 *
 *   npm run triage:demo -- --check
 *
 * It shows the JSON schema the model is given, refuses the three shapes a prompt-and-parse path
 * lets through (an invented category, a quoted confidence, an extra field), and shows what the
 * caller does with a team id it never offered. No key, no network, no cost.
 */
if (checkOnly) {
  console.log('structured triage: offline contract check (no model call)\n');
  const shape = triageSchema.toJSONSchema?.() ?? null;
  if (shape) {
    const properties = Object.keys((shape as { properties?: Record<string, unknown> }).properties ?? {});
    console.log(`fields the model must return: ${properties.join(', ')}`);
  }
  const cases = [
    { label: 'a valid answer', value: { ...validAnswer }, shouldPass: true },
    { label: 'an invented category ("payment")', value: { ...validAnswer, category: 'payment' }, shouldPass: false },
    { label: 'a quoted confidence ("0.86")', value: { ...validAnswer, confidence: '0.86' }, shouldPass: false },
    { label: 'an extra field the UI does not know', value: { ...validAnswer, assigneeEmail: 'a@b.c' }, shouldPass: false },
    { label: 'a missing reason', value: { ...validAnswer, reason: undefined }, shouldPass: false },
  ];
  let wrong = 0;
  for (const c of cases) {
    const ok = triageSchema.safeParse(c.value).success === c.shouldPass;
    if (!ok) wrong += 1;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${c.label} -> ${c.shouldPass ? 'accepted' : 'refused'}`);
  }
  const settled = settledTriage(validAnswer, [{ id: 9 }]);
  const teamOk = settled.teamId === null && settled.category === 'billing';
  if (!teamOk) wrong += 1;
  console.log(`  ${teamOk ? 'PASS' : 'FAIL'}  a team id the caller never offered is dropped, the rest survives`);
  console.log(`\n${wrong === 0 ? 'the contract holds' : `${wrong} check(s) failed`}`);
  if (wrong > 0) process.exitCode = 1;
  process.exit(0);
}

if (!model) {
  console.error('MASTRA_TRIAGE_MODEL is not set (or not a provider/model id), so triage is off.');
  console.error('Set it in agents/.env, e.g. MASTRA_TRIAGE_MODEL=openai/gpt-5-mini, then run again.');
  process.exit(2);
}
if (!isModelKeyConfigured(model)) {
  console.error(`MASTRA_TRIAGE_MODEL=${model} needs OPENAI_API_KEY or OPENROUTER_API_KEY.`);
  process.exit(2);
}

const args = process.argv.slice(2);
const subject = args[0]?.trim() || 'Charged twice for invoice INV-2026-0412';
const body =
  args[1]?.trim() ||
  'I was billed two times for the same invoice this month and I cannot log in to check it. ' +
  'This is blocking my month-end close. Please refund the duplicate charge.';

/** The teams a suggestion may name. The ids are the ones the model is allowed to return. */
const teams = [
  { id: 1, name: 'Finance Ops', departmentId: 1 },
  { id: 2, name: 'Core Platform', departmentId: 2 },
  { id: 3, name: 'IT Support', departmentId: 2 },
];

const prompt = [
  `Subject: ${subject}`,
  '',
  body,
  '',
  `Teams you may name (use the exact id, or null): ${teams.map((t) => `${t.id}=${t.name}`).join(', ')}`,
].join('\n');

const agent = triageAgents['triage-agent'];
console.log(`model: ${model}`);
console.log(`ticket: ${subject}`);
console.log('calling the agent with structuredOutput…\n');

const startedAt = Date.now();
const result = await agent.generate(prompt, {
  modelSettings: { temperature: 0 },
  structuredOutput: { schema: triageSchema },
});
const ms = Date.now() - startedAt;

const triage = settledTriage(result.object as TriageResult, teams);

// --- 1. the schema really ran ----------------------------------------------------------------
const revalidated = triageSchema.safeParse(triage);
console.log('--- the object, as returned ---');
console.log(JSON.stringify(triage, null, 2));
console.log(
  `\n1. schema: ${revalidated.success ? 'PASS' : 'FAIL'}  every field present, typed, and none extra` +
  (revalidated.success ? '' : ` (${revalidated.error.issues.map((i) => i.path.join('.')).join(', ')})`),
);

// --- 2. meaning the schema cannot enforce -----------------------------------------------------
const expectedUrgency: Record<string, number[]> = { low: [1], medium: [2, 3], high: [4], urgent: [5] };
const agrees = expectedUrgency[triage.priority]?.includes(triage.urgencyLevel) ?? false;
console.log(`2. meaning: ${agrees ? 'PASS' : 'CHECK'}  priority=${triage.priority}, urgencyLevel=${triage.urgencyLevel}` +
  (agrees ? '' : '  (schema cannot enforce this; the instructions ask the model to keep them in step)'));

// --- 3. the team is one the caller offered ----------------------------------------------------
const named = teams.find((t) => t.id === triage.teamId);
const invented = triage.teamId === null && (result.object as TriageResult).teamId !== null;
console.log(
  `3. team: ${triage.teamId === null || named ? 'PASS' : 'FAIL'}  ` +
  (named ? `${named.id}=${named.name}` : 'null (no team clearly owns it)' + (invented ? '; an invented id was dropped' : '')),
);

// --- what the UI can do with the same call ----------------------------------------------------
const decision = triage.confidence >= 0.5 && !triage.needsHumanTriage && triage.teamId !== null;
console.log(`\nthe app would route this ticket: ${decision ? `yes → team ${triage.teamId}` : 'no → triage queue'}` +
  `  (confidence ${triage.confidence}, needsHumanTriage ${triage.needsHumanTriage})`);
console.log(`model call: ${ms} ms`);

const failed = !revalidated.success || (named === undefined && triage.teamId !== null);
if (failed) process.exitCode = 1;
