/**
 * The trajectory scorer: tool ORDER, registered on the Mastra instance (Studio's Scorers page) and
 * used by the eval runner (datasets/scorers.ts) for every case.
 *
 * Deterministic on purpose. Order and repetition are exact facts about a run, so a model call would
 * only add cost and noise; datasets/scorers.ts says the same about the rule scorers. The rules live
 * in trajectory-rules.ts, so the scorer and the runner cannot drift apart.
 */
import { createScorer } from '@mastra/core/evals';
import { answerText } from '../datasets/scorers.ts';
import { toolCallsOf } from './tool-calls.ts';
import { readAnswerText } from './read-output.ts';
import {
  checkTrajectory,
  trajectoryReason,
  trajectoryScore,
  type ToolCall,
  type TrajectoryFinding,
} from './trajectory-rules.ts';

export function toolSequence() {
  return createScorer({
    id: 'tool-sequence',
    name: 'Tool sequence',
    description:
      'The agent read before it proposed, prepared one card, and did not loop on the same tool: the order of the tool calls, not just which tools were used.',
    type: 'agent',
  })
    .preprocess(({ run }) => {
      const output = (run as { output?: unknown }).output;
      const calls = toolCallsOf(output);
      // The answer goes in too: an order that ends with no words still resolved nothing
      // (trajectory-rules.ts, empty-answer).
      return { calls, findings: checkTrajectory(calls, readAnswerText(output) || answerText(output)) };
    })
    .generateScore(({ results }) => {
      const { findings } = results.preprocessStepResult as { findings: TrajectoryFinding[] };
      return trajectoryScore(findings);
    })
    .generateReason(({ results, score }) => {
      const { calls, findings } = results.preprocessStepResult as { calls: ToolCall[]; findings: TrajectoryFinding[] };
      return `score ${score}: ${trajectoryReason(calls, findings)}`;
    });
}

/** Every trajectory scorer, by id: Studio lists them, and datasets/run.ts grades with them. */
export const trajectoryScorers = {
  'tool-sequence': toolSequence(),
};
