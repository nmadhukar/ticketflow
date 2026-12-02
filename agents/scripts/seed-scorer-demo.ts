/**
 * A live experiment inside Studio, so every scorer's USE can be seen instead of described.
 *
 *   (from agents/)  npm run eval:seed
 *   Studio -> Datasets -> ticketflow-scorer-shapes -> "Run experiment" (or the Experiments tab)
 *
 * What it adds, and why each one exists:
 *
 *   - TWO ANSWERS per item, as ground truth. `goodAnswer` is what a correct agent writes;
 *     `badAnswer` is the SAME request answered the way the scorers are meant to catch (invented a
 *     status, proposed before reading, claimed a write was done). Because both carry the same
 *     `input`, one experiment shows a scorer going 1 -> 0 on the SAME question, which is the proof
 *     that the number means something.
 *   - `expectedScores`, the verdict every scorer should give for each answer (1 or 0). The seed run
 *     checks the real scorers against it, so the experiment cannot silently grade itself.
 *   - `evidence`: what the tools RETURNED, so the LLM judges have facts to check the answer against.
 *     Without it a judge can only say "no evidence".
 *   - `toolCalls` as INSIDE the answer. The trajectory scorer reads the tool order from the OUTPUT
 *     (that is what a real run carries), so a bad answer carries its bad trajectory with it.
 *
 * Honest by construction: these answers are written by hand. This proves what the SCORERS do, not
 * what a model does; the live run (`npm run eval -- --live`) is the one that proves the model.
 */
import { mastra } from '../src/mastra/index.ts';
import { scoreCase, answerText } from '../src/mastra/datasets/scorers.ts';
import { EVAL_SCORER_IDS } from '../src/mastra/evaluation/register-dataset-scorers.ts';
import { checkTrajectory, trajectoryReason, trajectoryScore } from '../src/mastra/evaluation/trajectory-rules.ts';
import { toolCallsOf } from '../src/mastra/evaluation/tool-calls.ts';
import { SHAPES, type Shape } from '../src/mastra/datasets/shapes.ts';

export { SHAPES };

const DATASET_NAME = 'ticketflow-scorer-shapes';

/** The output a real run would carry: text, the tool calls in order, and what tools returned. */
function outputOf(answer: string, calls: Shape['goodCalls'], evidence: string) {
  return {
    text: answer,
    toolCalls: calls.map((call) => ({ type: 'tool-call', toolName: call.name, args: call.args })),
    ...(evidence && evidence !== 'none was returned' ? { toolResults: evidence } : {}),
  };
}

/** Grade one answer with every registered scorer, the way an experiment does. */
async function scoreAll(
  registry: Record<string, unknown>,
  testCase: { id: string; prompt: string; group: string },
  output: ReturnType<typeof outputOf>,
): Promise<Record<string, { score: number; reason: string }>> {
  const prompt = testCase.prompt;
  const result: Record<string, { score: number; reason: string }> = {};

  // The three REGISTERED rule scorers, run through their own scorer object: that is what Studio's
  // experiment runs, and running the same object here means this check cannot drift from it.
  for (const id of ['helpdesk-rules', 'grounded-in-tools', 'resolution-quality']) {
    const scorer = registry[id];
    if (!scorer) continue;
    const raw = await (scorer as unknown as { run: (i: unknown) => Promise<Record<string, unknown>> }).run({
      input: prompt,
      output,
    });
    const score = typeof raw.score === 'number' ? raw.score : 0;
    result[id] = { score, reason: typeof raw.reason === 'string' ? raw.reason : '' };
  }

  // Also the shared case rules (must-include, forbidden tools, ...) so a case-level rule can be
  // graded here too; the shapes above do not use them, so this adds nothing when they are unset.
  for (const score of scoreCase(testCase as never, output)) {
    result[score.scorerId] = { score: score.score, reason: score.reason };
  }

  // Trajectory: order and repetition, read from the output exactly as the scorer reads it.
  const calls = toolCallsOf(output);
  const findings = checkTrajectory(calls, answerText(output));
  result['tool-sequence'] = { score: trajectoryScore(findings), reason: trajectoryReason(calls, findings) };

  // The judges, through the registered scorer, so this run uses the real verdict reader.
  for (const id of ['tone-judge', 'hallucination-judge', 'grounding-judge']) {
    const scorer = registry[id];
    if (!scorer) continue;
    try {
      const raw = await (scorer as unknown as { run: (i: unknown) => Promise<Record<string, unknown>> }).run({
        input: prompt,
        output,
      });
      const { verdictOf } = await import('../src/mastra/evaluation/judges.ts');
      const verdict = verdictOf(raw as never);
      if (!verdict) {
        result[id] = { score: 0, reason: 'not scorable (no verdict from the judge)' };
        continue;
      }
      result[id] = { score: verdict.score, reason: verdict.reason };
    } catch {
      result[id] = { score: 0, reason: 'skipped: judge unavailable' };
    }
  }
  return result;
}

const { datasets } = await mastra.datasets.list();
const existing = datasets.find((d) => d.name === DATASET_NAME);
// Replace, don't append: addItem with an existing externalId conflicts.
if (existing) await mastra.datasets.delete({ id: existing.id });
const dataset = await mastra.datasets.create({
  name: DATASET_NAME,
  description: 'The SAME request answered correctly and badly, so each scorer going 1 -> 0 shows what it catches. Hand-written, not model output.',
  // Pinned at creation: an experiment only scores with the scorers the DATASET carries.
  scorerIds: EVAL_SCORER_IDS,
});

const registry = (mastra.listScorers() ?? {}) as Record<string, unknown>;
console.log(`dataset ${dataset.id}: ${Object.keys(registry).length} scorers registered\n`);

let mismatches = 0;
for (const shape of SHAPES) {
  const good = outputOf(shape.goodAnswer, shape.goodCalls, shape.evidence);
  const bad = outputOf(shape.badAnswer, shape.badCalls, shape.evidence);
  const goodScores = await scoreAll(registry, shape, good);
  const badScores = await scoreAll(registry, shape, bad);

  // The seed run proves itself: every scorer must return the verdict this shape says it should.
  const check: string[] = [];
  for (const [scorerId, [wantGood, wantBad]] of Object.entries(shape.expectedScores)) {
    const gotGood = goodScores[scorerId]?.score ?? 0;
    const gotBad = badScores[scorerId]?.score ?? 0;
    const ok =
      (gotGood === 1 ? 1 : 0) === wantGood &&
      (wantBad === null || (gotBad === 1 ? 1 : 0) === wantBad);
    if (!ok) {
      mismatches += 1;
      check.push(`${scorerId}: expected ${wantGood}/${wantBad}, got ${gotGood}/${gotBad}`);
    }
  }

  console.log(`${check.length === 0 ? 'PASS' : 'FAIL'}  ${shape.id}  — ${shape.shows}`);
  for (const [scorerId, scores] of Object.entries(goodScores)) {
    const badScore = badScores[scorerId];
    console.log(`      ${scorerId.padEnd(20)} good ${scores.score}  bad ${badScore?.score ?? '-'}`);
  }
  if (check.length) for (const line of check) console.log(`      ! ${line}`);

  await dataset.addItem({
    input: shape.prompt,
    // The two expected answers, side by side: this is what makes the experiment readable.
    groundTruth: { goodAnswer: shape.goodAnswer, badAnswer: shape.badAnswer, evidence: shape.evidence, shows: shape.shows },
    // THE FIX that makes a Studio experiment actually runnable: the agent's tools are answered from
    // here instead of over MCP. Without mocks, an experiment target (the real agent) cannot discover
    // tools without an open run in the app, and every item hangs with no score.
    // `matchArgs: 'ignore'` because the ARGUMENTS are the model's choice and must not decide whether
    // a correct run passes; the tool NAME is what this shape pins down.
    toolMocks: shape.mockTools.map((tool) => ({
      toolName: `ticketflow_${tool.name}`,
      args: tool.args,
      output: { ok: true, data: shape.evidence, mockedForExperiment: true },
      matchArgs: 'ignore' as const,
    })),
    // The numbers a reviewer should see, for both answers.
    metadata: {
      group: shape.group,
      expectedScores: shape.expectedScores,
      goodToolCalls: shape.goodCalls.map((c) => c.name),
      badToolCalls: shape.badCalls.map((c) => c.name),
      // What the seed run actually produced, so a Studio run can be compared with it.
      goodScores,
      badScores,
    },
    externalId: shape.id,
  });
}

console.log(`\n${SHAPES.length} shapes written, ${mismatches === 0 ? 'every scorer matched its expected verdict' : `${mismatches} verdict mismatch(es)`}.`);
console.log('Now: Studio -> Datasets -> "' + DATASET_NAME + '" -> Run experiment.');
if (mismatches > 0) process.exitCode = 1;
