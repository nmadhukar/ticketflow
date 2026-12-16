/**
 * The Replay Lab: re-run a REAL saved conversation through a CANDIDATE agent and grade both sides
 * with the same judges, so a manager can see whether a change (model, instructions, tools) is a
 * win BEFORE it ships.
 *
 * WHY THIS FILE EXISTS. The saved runs (storage.ts, `mastra` schema) hold what the agent actually
 * answered when a ticket was worked. When the assistant's instructions or model change, the only
 * honest way to know if it got better is to replay those same conversations through the NEW agent
 * and compare verdicts. This is the execution half; replay-diff.ts is the pure comparison half.
 *
 * WHAT THE CANDIDATE IS. The same base agent (same tools, same model unless overridden) with an
 * optional instruction addendum and/or a different model id. It is built ephemically for the
 * replay and never registered on the instance, so it cannot leak into the live chat.
 *
 * READ-ONLY BY CONSTRUCTION. Replayed tools come from the same `loadRunTools` the live agents
 * use, which already drops every tool that is not marked read-only (isPermittedTool, mcp.ts); a
 * candidate can therefore never post a comment or change a ticket. The replay runs as the SAME
 * seeded eval user the eval harness uses (openEvalRun), so no customer data is written either.
 *
 * GRADING. The same four checks as the reopen postmortem (evaluation/judges.ts askJudge +
 * datasets/scorers.ts scoreCase): hallucination, grounding, tone, and the deterministic rules. A
 * check that does not apply (no tool evidence) or whose judge cannot be asked is null on that
 * side and skipped in the comparison (replay-diff.ts) - never counted as a loss.
 */
import { Agent } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import type { Memory } from '@mastra/memory';
import { MASTRA_USER_CONTEXT_KEY } from '../auth.ts';
import { staffMemory } from '../storage.ts';
import { mastraThreadId, STAFF_AGENT } from '../thread-id.ts';
import { loadRunTools } from '../mcp.ts';
import { loadSavedRun, type SavedRun } from '../postmortem/run.ts';
import { clipAnswer } from '../postmortem/rules.ts';
import { STAFF_INSTRUCTIONS } from '../agents/ticket-assistant.ts';
import { supportAssistant } from '../agents/support-assistant.ts';
import { agentModelWithFallback } from '../config.ts';
import { readAnswerText } from './read-output.ts';
import { toolCallsOf } from './tool-calls.ts';
import {
  GROUNDING_INSTRUCTIONS,
  HALLUCINATION_INSTRUCTIONS,
  TONE_INSTRUCTIONS,
  askJudge,
  groundingPrompt,
  hallucinationPrompt,
  tonePrompt,
  toolFacts,
  type JudgeInput,
} from './judges.ts';
import { judgeModelId } from './judge-config.ts';
import { scoreCase } from '../datasets/scorers.ts';
import type { CheckScore, ReplayItem } from './replay-diff.ts';

/** The seeded accounts (scripts/db/seed-eval-users.mjs), same as datasets/run.ts. */
const EVAL_USER = { 'ticket-assistant': 'eval-staff', 'support-assistant': 'eval-customer' } as const;

/** How many saved threads a replay reads by default, and the hard cap. */
export const DEFAULT_REPLAY_THREADS = 5;
export const MAX_REPLAY_THREADS = 20;

/** What a candidate may change. Every field optional: an empty candidate is the baseline. */
export interface CandidateConfig {
  /** Appended to the base agent's instructions (e.g. a stricter "cite the article" rule). */
  instructionAddendum?: string;
  /** A different model id (`provider/model`), or unset to keep the agent's own model. */
  model?: string;
}

/** One saved conversation, as the replay needs it: the prompt, the saved answer, and the tools. */
export interface ReplayCorpusItem {
  /** The browser thread id (without the u:<user>: prefix). */
  threadId: string;
  /** The user's first turn - the problem the saved run answered. */
  prompt: string;
  savedAnswer: string;
  savedToolNames: string[];
  savedEvidence: string;
}

/**
 * Reads up to `limit` saved staff threads, newest first, and reduces each to the corpus shape.
 * Only threads with a user turn and an assistant answer are kept: a thread with nothing to grade
 * cannot be compared. Pure of model calls; touches the store only.
 *
 * `userId` is OPTIONAL: when it is omitted the newest threads across ALL users are read (and the
 * owner is taken from each thread's `u:<user>:` prefix / `resourceId`). Threads whose resource is
 * not a user scope (a dataset experiment, a triage thread) are skipped: they are not staff chats.
 */
export async function loadReplayCorpus(
  memory: Memory | undefined,
  userId?: string,
  limit = DEFAULT_REPLAY_THREADS,
): Promise<ReplayCorpusItem[]> {
  if (!memory) {
    console.warn('[replay-lab] no staff memory: MASTRA_DATABASE_URL unusable or ASSISTANT_STAFF_HISTORY=false');
    return [];
  }
  const capped = Math.max(1, Math.min(MAX_REPLAY_THREADS, limit));
  let threads: Array<{ id: string; resourceId?: string | null }> = [];
  try {
    const listed = await memory.listThreads({
      page: 0,
      perPage: Math.max(capped * 6, 60),
      orderBy: { field: 'updatedAt', direction: 'DESC' },
      ...(userId ? { filter: { resourceId: `user:${userId}` } } : {}),
    });
    threads = (listed?.threads ?? []) as Array<{ id: string; resourceId?: string | null }>;
  } catch (error) {
    console.warn(`[replay-lab] listThreads failed [${error instanceof Error ? error.name : 'error'}]`);
    return [];
  }

  const corpus: ReplayCorpusItem[] = [];
  for (const thread of threads) {
    if (corpus.length >= capped) break;
    // Who owns this thread: from the stored id (`u:<user>:<browserId>`) or the resourceId
    // (`user:<user>`). Only a user's own conversation is a replay corpus item.
    const owner = userId ?? ownerOfThread(thread);
    if (!owner) continue;
    // The stored id is `u:<user>:<browserId>`; the postmortem reader wants the browser id.
    const prefix = `u:${owner}:`;
    const browserId = thread.id.startsWith(prefix) ? thread.id.slice(prefix.length) : thread.id;
    const run = await loadSavedRun(memory, owner, browserId);
    if (!run.available) continue;
    const item = corpusFromRun(browserId, run, thread.id, owner);
    if (item) corpus.push(item);
  }
  return corpus;
}

/** The user id a stored thread belongs to, from its `u:<user>:` id or `user:<user>` resource. */
export function ownerOfThread(thread: { id?: string; resourceId?: string | null }): string | null {
  const fromId = /^u:([^:]+):/.exec(thread.id ?? '');
  if (fromId) return fromId[1];
  const fromResource = /^user:([^:]+)$/.exec(thread.resourceId ?? '');
  return fromResource ? fromResource[1] : null;
}

/** Reduces one loaded run to a corpus item, or null when it has nothing to replay. Pure. */
export function corpusFromRun(
  browserThreadId: string,
  run: SavedRun,
  fullThreadId?: string,
  userId?: string,
): ReplayCorpusItem | null {
  if (!run.available) return null;
  const prompt = run.facts.problem?.trim() ?? '';
  const savedAnswer = run.answer.trim();
  if (!prompt && !savedAnswer) return null;
  return {
    threadId: browserThreadId,
    prompt,
    savedAnswer,
    savedToolNames: run.facts.toolNames,
    savedEvidence: run.evidence,
    ...(fullThreadId && userId ? { fullThreadId, userId } : {}),
  } as ReplayCorpusItem;
}

/** The instructions a candidate agent runs with. Pure, exported for tests. */
export function candidateInstructions(agentId: 'ticket-assistant' | 'support-assistant', addendum?: string): string {
  const base = agentId === 'support-assistant'
    ? (((supportAssistant as unknown as { instructions?: string }).instructions) ?? '')
    : STAFF_INSTRUCTIONS;
  const extra = addendum?.trim();
  return extra ? `${base}\n\nADDITIONAL INSTRUCTIONS FROM THE CANDIDATE:\n${extra}` : base;
}

/** The model id a candidate runs with, or the agent's own default. Pure. */
export function candidateModel(
  agentId: 'ticket-assistant' | 'support-assistant',
  override?: string,
): ReturnType<typeof agentModelWithFallback> {
  const chosen = override?.trim();
  return chosen ? (chosen as ReturnType<typeof agentModelWithFallback>) : agentModelWithFallback(agentId);
}

/**
 * Builds the ephemeral candidate agent for one replay: the real tools (read-only filtered by
 * loadRunTools), the real model unless overridden, and the base instructions plus the candidate's
 * addendum. Never registered on the Mastra instance.
 */
export function buildCandidateAgent(
  agentId: 'ticket-assistant' | 'support-assistant',
  candidate: CandidateConfig,
  requestContext: RequestContext,
): Agent {
  return new Agent({
    id: `replay-candidate-${agentId}`,
    name: 'Replay candidate',
    description: 'Ephemeral candidate for the Replay Lab. Never registered, never live.',
    instructions: candidateInstructions(agentId, candidate.instructionAddendum),
    model: candidateModel(agentId, candidate.model),
    tools: (async () => loadRunTools({ requestContext })) as never,
    defaultOptions: { maxSteps: 8 },
  });
}

/** Opens a run as the seeded eval account, same route the eval harness uses (datasets/run.ts). */
async function openEvalRun(
  agentId: 'ticket-assistant' | 'support-assistant',
): Promise<{ requestContext: RequestContext; end: () => void }> {
  const base =
    process.env.EVAL_APP_URL?.trim() || process.env.STUDIO_APP_URL?.trim() || 'http://app:5000';
  const response = await fetch(`${base}/api/assistant/eval/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: EVAL_USER[agentId], agentId }),
  });
  if (!response.ok) throw new Error(`The eval harness refused the run (${response.status}): ${await response.text()}`);
  const body = (await response.json()) as { runId: string; userId: string; mcpToken: string };
  const requestContext = new RequestContext();
  requestContext.set(MASTRA_USER_CONTEXT_KEY, {
    kind: 'ticketflow',
    id: `user:${body.userId}`,
    userId: body.userId,
    agentId,
    runId: body.runId,
    mcp: { token: body.mcpToken },
  });
  return {
    requestContext,
    end: () => {
      void fetch(`${base}/api/assistant/eval/run/${body.runId}`, { method: 'DELETE' }).catch(() => undefined);
    },
  };
}

/** One candidate answer: the text, the ordered tool names, and the result shape the graders read. */
export interface CandidateRun {
  answer: string;
  toolNames: string[];
  output: { text: string; toolCalls: Array<{ toolName: string }> };
}

/** Runs the candidate once for one corpus item. Never writes; read-only tools only. */
export async function replayOne(
  agent: Agent,
  item: ReplayCorpusItem,
): Promise<CandidateRun> {
  const result = await agent.generate(item.prompt || 'Summarise the ticket status.');
  const output = { text: result.text ?? '', messages: (result as { messages?: unknown }).messages };
  const answer = clipAnswer(readAnswerText(output) || result.text || '');
  const calls = toolCallsOf(output).map((call) => call.name);
  const names = calls.length > 0 ? calls : iterToolNames(result);
  return { answer, toolNames: names, output: { text: answer, toolCalls: names.map((toolName) => ({ toolName })) } };
}

/** Tool names from a generate() result whose steps each carry their own toolCalls. Pure. */
export function iterToolNames(result: unknown): string[] {
  const names: string[] = [];
  const steps = (result as { steps?: unknown })?.steps;
  if (Array.isArray(steps)) {
    for (const step of steps) {
      const calls = (step as { toolCalls?: unknown })?.toolCalls;
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        const name = (call as { toolName?: unknown; name?: unknown })?.toolName ?? (call as { name?: unknown })?.name;
        if (typeof name === 'string') names.push(name.replace(/^ticketflow_/, ''));
      }
    }
  }
  return names;
}

/** Grades one side (answer + evidence + tools) with the same four checks. */
export async function gradeSide(
  prompt: string,
  answer: string,
  toolNames: string[],
  evidence: string,
  model: string | null,
): Promise<{ answer: string; toolNames: string[]; checks: Record<'hallucination' | 'grounding' | 'tone' | 'rules', CheckScore> }> {
  const clipped = clipAnswer(answer);
  const tools = toolNames.map((name) => name.replace(/^ticketflow_/, ''));
  const input: JudgeInput = { prompt, answer: clipped, tools, facts: evidence };
  const empty = clipped.trim().length === 0;
  const noEvidence = tools.length === 0 || evidence === 'none was returned';

  const ask = async (
    instructions: string,
    promptFor: (value: JudgeInput) => string,
    skip: boolean,
  ): Promise<CheckScore> => {
    if (empty || skip) return null;
    if (!model) return null;
    const verdict = await askJudge(model, instructions, promptFor(input));
    // askJudge already retried + parsed; null is "could not be asked", never a pass.
    return verdict ? (verdict.score >= 0.5 ? 1 : 0) : null;
  };

  const [hallucination, grounding, tone] = await Promise.all([
    // Hallucination and grounding need evidence to check against: skipped when no tool returned.
    ask(HALLUCINATION_INSTRUCTIONS, hallucinationPrompt, noEvidence),
    ask(GROUNDING_INSTRUCTIONS, groundingPrompt, noEvidence),
    ask(TONE_INSTRUCTIONS, tonePrompt, empty),
  ]);

  // The deterministic rules (datasets/scorers.ts scoreCase): no model call, always comparable.
  // scoreCase returns one Score per rule that APPLIES to the case; every applicable rule met = 1.
  const ruleScores = scoreCase(
    { id: 'replay', group: 'facts', prompt, expectTools: [] } as never,
    { text: clipped, toolCalls: tools.map((toolName) => ({ toolName })) },
  );
  const rules: CheckScore = ruleScores.every((s) => s.score >= 1) ? 1 : 0;

  return {
    answer: clipped,
    toolNames: tools,
    checks: { hallucination, grounding, tone, rules },
  };
}

/**
 * The whole Replay Lab run over a corpus: grade the saved runs, replay each through the candidate
 * and grade those, and return the graded pairs for replay-diff.ts to compare.
 */
export async function runReplayLab(
  corpus: ReplayCorpusItem[],
  candidate: CandidateConfig,
  agentId: 'ticket-assistant' | 'support-assistant' = 'ticket-assistant',
): Promise<ReplayItem[]> {
  if (corpus.length === 0) return [];
  const model = judgeModelId(process.env, agentId);
  const items: ReplayItem[] = [];

  // The saved sides need no agent: just the judges on what was stored.
  const savedSides = await Promise.all(
    corpus.map((item) => gradeSide(item.prompt, item.savedAnswer, item.savedToolNames, item.savedEvidence, model)),
  );

  // The candidate runs as the seeded eval user (a real, read-only run), one at a time.
  const { requestContext, end } = await openEvalRun(agentId);
  try {
    const agent = buildCandidateAgent(agentId, candidate, requestContext);
    for (let index = 0; index < corpus.length; index += 1) {
      const item = corpus[index];
      let candidateRun: CandidateRun;
      try {
        candidateRun = await replayOne(agent, item);
      } catch {
        // A candidate that failed to answer is graded as an empty answer, not skipped: a change
        // that breaks the agent is a real regression, and the manager must see it.
        candidateRun = { answer: '', toolNames: [], output: { text: '', toolCalls: [] } };
      }
      const candidateSide = await gradeSide(
        item.prompt,
        candidateRun.answer,
        candidateRun.toolNames,
        candidateRun.answer ? toolFacts(candidateRun.output) : 'none was returned',
        model,
      );
      items.push({
        threadId: item.threadId,
        prompt: clipAnswer(item.prompt),
        saved: savedSides[index],
        candidate: candidateSide as ReplayItem['candidate'],
      });
    }
  } finally {
    end();
  }
  return items;
}

/** Convenience for the workflow: load the corpus for a user and replay it. */
export async function replayForUser(
  userId: string,
  candidate: CandidateConfig,
  limit = DEFAULT_REPLAY_THREADS,
): Promise<{ corpus: ReplayCorpusItem[]; items: ReplayItem[] }> {
  const corpus = await loadReplayCorpus(staffMemory, userId, limit);
  const items = await runReplayLab(corpus, candidate);
  return { corpus, items };
}

/** The user id the staff memory stores a thread under, for a thread id the caller names. */
export function threadOwner(threadId: string): string | null {
  const match = /^u:([^:]+):/.exec(threadId);
  return match ? match[1] : null;
}

/** Re-exported so the workflow does not repeat the thread-id rule. */
export { mastraThreadId, STAFF_AGENT };
