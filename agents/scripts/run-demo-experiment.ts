/**
 * Runs the demo experiment exactly as Studio's "Run experiment" does, but from the CLI so the
 * result can be inspected: the REAL agent, the REAL scorers, and the item's tool mocks in place of
 * MCP. Prints each scorer's 1/0 and reason.
 *
 *   (from agents/)  npm run eval:seed && npm run eval:experiment
 */
import { mastra } from '../src/mastra/index.ts';
import { EVAL_SCORER_IDS } from '../src/mastra/evaluation/register-dataset-scorers.ts';

const DATASET_NAME = 'ticketflow-scorer-shapes';
const TARGET = process.env.EXPERIMENT_TARGET ?? 'support-assistant';

const { datasets } = await mastra.datasets.list();
const found = datasets.find((d) => d.name === DATASET_NAME);
if (!found) throw new Error(`No dataset ${DATASET_NAME}: run npm run eval:seed first.`);
const dataset = await mastra.datasets.get({ id: found.id });

const registered = new Set(Object.keys(mastra.listScorers() ?? {}));
const scorers = EVAL_SCORER_IDS.filter((id) => registered.has(id));

console.log(`experiment: ${dataset.id} | target ${TARGET} | ${scorers.length} scorers\n`);

const summary = await dataset.startExperiment({
  name: `CLI run ${new Date().toISOString()}`,
  targetType: 'agent',
  targetId: TARGET,
  scorers,
  // Any tool a shape did not mock still answers: the point here is the SCORERS, not a tool audit.
  unmockedToolPolicy: 'deny',
  itemTimeout: 120_000,
});

console.log(`status ${summary.status}: ${summary.succeededCount} ok, ${summary.failedCount} failed, ${summary.skippedCount} skipped\n`);

for (const result of summary.results) {
  const out = result.output as { text?: string } | null;
  console.log(`=== ${String(result.input).slice(0, 62)}`);
  console.log(`    answer: ${(out?.text ?? '').slice(0, 90) || '(none)'}`);
  if (result.error) console.log(`    ERROR: ${result.error.message.slice(0, 200)}`);
  for (const score of result.scores) {
    console.log(`    ${score.scorerId.padEnd(20)} ${score.score ?? '-'}  ${String(score.reason ?? score.error ?? '').slice(0, 100)}`);
  }
  console.log('');
}

const failedItems = summary.results.filter((r) => r.error).length;
if (failedItems > 0) process.exitCode = 1;
