/**
 * Tries a few ticket wordings and prints the sentiment the agent actually returns, so a demo can
 * quote one that really works instead of one that is hoped to work.
 *
 *   (from agents/) node --experimental-strip-types --no-warnings --env-file=.env scripts/tone-examples.ts
 */
import { getTriageAgent, triageSchema, type TriageResult } from '../src/mastra/triage/schema.ts';
import { settledTriage } from '../src/mastra/triage/route.ts';

const TEAMS = [
  { id: 1, name: 'Platform', departmentId: 1 },
  { id: 2, name: 'Billing', departmentId: 2 },
  { id: 3, name: 'Access', departmentId: 1 },
];

const SAMPLES: Array<{ label: string; subject: string; body: string }> = [
  {
    label: 'refund delay (frustrated)',
    subject: 'Still no refund after 3 weeks',
    body: 'I have asked three times and nobody replies. I am extremely frustrated with how long this is taking. Please sort it out.',
  },
  {
    label: 'SSO blocked (frustrated/angry)',
    subject: 'SSO login fails for the whole team since morning',
    body: 'Nobody on our team can log in since 9am. We are completely blocked and the client is waiting. This is unacceptable.',
  },
  {
    label: 'wrong charge (angry)',
    subject: 'Charged twice this month',
    body: 'I was billed twice for the same invoice and I am furious. Fix this immediately or I am escalating it.',
  },
  {
    label: 'polite question (calm)',
    subject: 'How do I change my notification settings?',
    body: 'Hello, could you let me know where I can turn off email notifications? No rush, thanks.',
  },
];

const agent = getTriageAgent({ MASTRA_TRIAGE_MODEL: process.env.MASTRA_TRIAGE_MODEL ?? 'openai/gpt-4o-mini' });
if (!agent) throw new Error('set MASTRA_TRIAGE_MODEL');

for (const sample of SAMPLES) {
  const prompt = [
    `Subject: ${sample.subject}`,
    '',
    sample.body,
    '',
    `Teams you may name (use the exact id, or null): ${TEAMS.map((t) => `${t.id}=${t.name}`).join(', ')}`,
  ].join('\n');

  const result = await agent.generate(prompt, {
    modelSettings: { temperature: 0 },
    structuredOutput: { schema: triageSchema },
  });
  const triage = settledTriage(result.object as TriageResult, TEAMS);
  console.log(`\n### ${sample.label}`);
  console.log(`  sentiment=${triage.sentiment} | priority=${triage.priority} | urgency=${triage.urgencyLevel} | category=${triage.category}`);
  console.log(`  teamId=${triage.teamId} | confidence=${triage.confidence} | tags=${triage.suggestedTags?.join(',')}`);
}
