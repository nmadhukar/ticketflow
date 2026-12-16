/**
 * The Replay Lab workflow: replay REAL saved conversations through a CANDIDATE agent and show a
 * manager the before/after verdict in Studio's Workflows page.
 *
 * WHY A WORKFLOW. A workflow shows every step's output in Studio, so a manager opening
 * Workflows -> `replay-lab` sees: which conversations were chosen (load-corpus), what the
 * candidate answered (replay), how both sides were graded (grade), the comparison (diff) and the
 * summary (report). It is a scientific experiment made visible, not a chat.
 *
 * WHAT IT CHANGES: NOTHING. The candidate is built ephemerally (replay-lab.ts buildCandidateAgent)
 * with the read-only tools loadRunTools already filters (isPermittedTool), runs as the seeded eval
 * account, and never touches a ticket. The workflow itself writes no ticket and no memory.
 *
 * THE CANDIDATE: optional `instructionAddendum` (appended to the agent's instructions) and/or
 * `model` override. Both unset = the baseline: the agent as it is today. A manager can replay the
 * baseline once, then a candidate, and compare in Studio's Traces/Experiments.
 */
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { staffMemory } from '../storage.ts';
import { PostgresStore } from '@mastra/pg';
import { Memory } from '@mastra/memory';
import { readStorageUrl, STORAGE_SCHEMA } from '../config.ts';
import { loadReplayCorpus, runReplayLab } from '../evaluation/replay-lab.ts';
import { decisionOf, diffReplays, type ReplayDiff } from '../evaluation/replay-diff.ts';
import type { ReplayItem } from '../evaluation/replay-diff.ts';

/** What a caller may ask for. Every field optional, so a bare Run works. */
export const replayInput = z.object({
  /** Which user's saved conversations to replay. Omit to replay the newest threads across ALL users. */
  userId: z.string().trim().min(1).max(120).optional().describe('Whose saved conversations to replay (default: newest across all users)'),
  /** How many saved threads to replay (1-20). */
  limit: z.number().int().min(1).max(20).optional().describe('How many saved threads to replay (default 5)'),
  /** Appended to the agent's instructions, e.g. a stricter citation rule. */
  instructionAddendum: z.string().max(4000).optional().describe('Extra instructions for the candidate agent'),
  /** A different model id (`provider/model`) for the candidate; unset keeps the agent model. */
  model: z.string().trim().min(1).max(120).optional().describe('Candidate model id, e.g. openai/gpt-4o-mini'),
  /** Which agent to replay. Defaults to the staff assistant. */
  agentId: z.enum(['ticket-assistant', 'support-assistant']).optional(),
});

/** The seeded staff eval account (scripts/db/seed-eval-users.mjs). Only used when a caller names none. */
export const DEFAULT_REPLAY_USER = 'eval-staff';

const corpusSchema = z.object({
  userId: z.string(),
  agentId: z.enum(['ticket-assistant', 'support-assistant']),
  candidate: z.object({
    instructionAddendum: z.string().optional(),
    model: z.string().optional(),
  }),
  items: z.array(
    z.object({
      threadId: z.string(),
      prompt: z.string(),
      savedAnswer: z.string(),
      savedToolNames: z.array(z.string()),
      savedEvidence: z.string(),
    }),
  ),
});

const gradedSchema = z.object({
  userId: z.string(),
  agentId: z.enum(['ticket-assistant', 'support-assistant']),
  items: z.array(
    z.object({
      threadId: z.string(),
      prompt: z.string(),
      saved: z.object({ answer: z.string(), toolNames: z.array(z.string()), checks: z.record(z.string(), z.union([z.literal(0), z.literal(1), z.null()])) }),
      candidate: z.object({ answer: z.string(), toolNames: z.array(z.string()), checks: z.record(z.string(), z.union([z.literal(0), z.literal(1), z.null()])) }),
    }),
  ),
});

const diffSchema = z.object({
  summary: z.string(),
  decision: z.enum(['GO', 'NO-GO', 'MIXED', 'NO-SIGNAL']),
  total: z.number().int(),
  improved: z.number().int(),
  regressed: z.number().int(),
  unchanged: z.number().int(),
  savedAvg: z.number(),
  candidateAvg: z.number(),
  netChange: z.number(),
  topRegressions: z.array(
    z.object({ threadId: z.string(), outcome: z.string(), broke: z.array(z.string()), fixed: z.array(z.string()), savedPassed: z.number().int(), candidatePassed: z.number().int() }),
  ),
  topImprovements: z.array(
    z.object({ threadId: z.string(), outcome: z.string(), broke: z.array(z.string()), fixed: z.array(z.string()), savedPassed: z.number().int(), candidatePassed: z.number().int() }),
  ),
});

/**
 * The memory a replay reads from. `staffMemory` is gated on ASSISTANT_STAFF_HISTORY (off in local
 * Studio), but the replay only READS saved conversations and the store is shared whenever
 * MASTRA_DATABASE_URL is usable (storage.ts gives Mastra that schema anyway). So the workflow uses
 * staffMemory when present, and otherwise reads the same `mastra` schema with its own small store.
 */
function replayMemory() {
  if (staffMemory) return staffMemory;
  const url = readStorageUrl();
  if (!url) return undefined;
  return new Memory({
    storage: new PostgresStore({ id: 'ticketflow-replay-lab', connectionString: url, schemaName: STORAGE_SCHEMA, max: 2 }),
    options: { lastMessages: 20, generateTitle: false },
  });
}

/** Step 1: read the saved conversations (no model, no writes). */
export const loadCorpus = createStep({
  id: 'load-corpus',
  description: 'Reads the newest saved staff conversations and keeps the ones with something to grade.',
  inputSchema: replayInput,
  outputSchema: corpusSchema,
  execute: async ({ inputData }) => {
    const userId = inputData.userId ?? undefined;
    const agentId = inputData.agentId ?? 'ticket-assistant';
    const items = await loadReplayCorpus(replayMemory(), userId, inputData.limit ?? 5);
    return {
      // The scope the corpus actually used: the named user, or 'all' when the newest across users
      // were read. Reported in the step output so a manager sees which scope a run covered.
      userId: userId ?? 'all',
      agentId,
      candidate: {
        ...(inputData.instructionAddendum ? { instructionAddendum: inputData.instructionAddendum } : {}),
        ...(inputData.model ? { model: inputData.model } : {}),
      },
      items: items.map((item) => ({
        threadId: item.threadId,
        prompt: item.prompt,
        savedAnswer: item.savedAnswer,
        savedToolNames: item.savedToolNames,
        savedEvidence: item.savedEvidence,
      })),
    };
  },
});

/** Step 2: replay each through the candidate and grade both sides with the same judges. */
export const replayAndGrade = createStep({
  id: 'replay-and-grade',
  description: 'Replays each saved conversation through the candidate agent (read-only tools) and grades saved vs candidate with the same judges.',
  inputSchema: corpusSchema,
  outputSchema: gradedSchema,
  execute: async ({ inputData }) => {
    const items = await runReplayLab(
      inputData.items as never,
      {
        ...(inputData.candidate.instructionAddendum ? { instructionAddendum: inputData.candidate.instructionAddendum } : {}),
        ...(inputData.candidate.model ? { model: inputData.candidate.model } : {}),
      },
      inputData.agentId,
    );
    return {
      userId: inputData.userId,
      agentId: inputData.agentId,
      items: items.map((item) => ({
        threadId: item.threadId,
        prompt: item.prompt,
        saved: { answer: item.saved.answer, toolNames: item.saved.toolNames, checks: item.saved.checks as never },
        candidate: { answer: item.candidate.answer, toolNames: item.candidate.toolNames, checks: item.candidate.checks as never },
      })),
    };
  },
});

/** Step 3: reduce the graded pairs to a manager-readable comparison. Pure. */
export const diffResults = createStep({
  id: 'diff-results',
  description: 'Compares saved vs candidate per thread (pure, no model) and decides GO / NO-GO / MIXED.',
  inputSchema: gradedSchema,
  outputSchema: diffSchema,
  execute: async ({ inputData }) => {
    const diff: ReplayDiff = diffReplays(inputData.items as unknown as ReplayItem[]);
    const slim = (v: ReplayDiff['verdicts'][number]) => ({
      threadId: v.threadId,
      outcome: v.outcome,
      broke: v.broke.map(String),
      fixed: v.fixed.map(String),
      savedPassed: v.savedPassed,
      candidatePassed: v.candidatePassed,
    });
    return {
      summary: diff.summary,
      decision: decisionOf(diff),
      total: diff.total,
      improved: diff.improved,
      regressed: diff.regressed,
      unchanged: diff.unchanged,
      savedAvg: diff.savedAvg,
      candidateAvg: diff.candidateAvg,
      netChange: diff.netChange,
      topRegressions: diff.topRegressions.map(slim),
      topImprovements: diff.topImprovements.map(slim),
    };
  },
});

/**
 * Step 4: the report. A manager can read this one line without opening a table; there is no model
 * call and no write here, so the same diff always words the same verdict.
 */
export const writeReport = createStep({
  id: 'write-report',
  description: 'Writes the one-paragraph verdict a manager reads: GO / NO-GO / MIXED, the numbers, and the worst regression.',
  inputSchema: diffSchema,
  outputSchema: diffSchema.extend({ verdict: z.string() }),
  execute: async ({ inputData }) => {
    const worst = inputData.topRegressions[0];
    const best = inputData.topImprovements[0];
    const verdict =
      inputData.total === 0
        ? 'No saved conversations were replayed, so this run says nothing about the candidate.'
        : `${inputData.decision}: ${inputData.summary}` +
        (worst ? ` Worst regression: thread ${worst.threadId} lost ${worst.broke.join(', ') || 'checks'}.` : '') +
        (best ? ` Best improvement: thread ${best.threadId} fixed ${best.fixed.join(', ') || 'checks'}.` : '') +
        (inputData.decision === 'GO' ? ' Safe to ship.' : inputData.decision === 'MIXED' ? ' Ship only with a human review.' : inputData.decision === 'NO-GO' ? ' Do not ship.' : '');
    return { ...inputData, verdict };
  },
});

export const replayLabWorkflow = createWorkflow({
  id: 'replay-lab',
  description:
    'Replay REAL saved conversations through a candidate agent (read-only) and compare how the judges grade the saved run vs the candidate: a before/after verdict for a manager.',
  inputSchema: replayInput,
  outputSchema: diffSchema.extend({ verdict: z.string() }),
})
  .then(loadCorpus)
  .then(replayAndGrade)
  .then(diffResults)
  .then(writeReport)
  .commit();
