/**
 * The Incident War Room: when the open queue shows one problem arriving as a cluster of urgent/high
 * tickets, three specialist agents (impact, root cause, comms) analyse it READ-ONLY, and the
 * workflow suspends for a human manager's approval before an incident brief is composed.
 *
 * WHY A WORKFLOW + NETWORK. A major incident is not one ticket: it is 5-20 tickets, a timeline, a
 * probable cause and customer comms. The duplicate-cluster-digest already groups the queue
 * deterministically (no model); this workflow takes ONE incident-sized cluster and runs a Mastra
 * agent network over it, then holds at a `suspend` step so a person approves or rejects the drafts
 * before anything is published. Nothing is posted to any ticket: the brief is staff-internal data.
 *
 * WHO IT SEES. The run the caller passes (a staff run opened by the app, or Studio's seeded eval
 * account), exactly like the other workflows. Every MCP call is authorised by the app as that user
 * (`server/permissions/ticketAccess.ts`), so the cluster is always one the caller could open.
 *
 * WHAT IT WRITES. Only its own Mastra memory thread `incident:<runId>` (staff-internal brief).
 * Ticket data is never written.
 */
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { Agent } from '@mastra/core/agent';
import { z } from 'zod';
import { modelRouterId } from '../config.ts';
import { readLedgerTool, callVisibleTool } from '../digest-tools.ts';
import { buildIncidentBrief, buildCommsDrafts, buildNetworkPrompt, clusterIsIncident, incidentCluster, networkSummary } from './rules.ts';
import type { IncidentSignal } from './rules.ts';
import {
  incidentBriefSchema,
  incidentInput,
  incidentNetworkSchema,
  incidentSuspendedSchema,
  incidentApprovalSchema,
  incidentWorkflowOutput,
} from './schema.ts';
import { ledgerMemory } from '../storage.ts';

/** The largest cluster the network will analyse: a page, not the whole workspace. */
export const MAX_INCIDENT_TICKETS = 12;

/** Strip the LLM's prose and keep only the JSON object between the first '{' and the last '}'. */
export function parseModelObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The three specialist agents. They are made on first use (the environment switch is read then,
 * like the ledger agent). They have NO tools: every fact was already pulled by the workflow steps
 * through the app's own MCP tools, so the model can only reorganise what the run's user was allowed
 * to read. The network still gives each role its own instructions and its own output.
 */
function rootCauseInstructions(): string {
  return [
    'You are the Root Cause Analyst in a support incident war room.',
    'You receive ONLY: the incident cluster (tracker + members), each ticket\'s history rows, and each ticket\'s ledger (if any).',
    'Do not invent tools, people, dates or causes. Every probableCause item and every tried step MUST carry a citation',
    '{"kind":"history"|"comment","id":<number>} present in the input. If nothing supports a cause, say so in one line.',
    'Return JSON only: {"summary":"one sentence","probableCauses":[{"text":"...","citation":{"kind":"history","id":1}}],',
    '"tried":[{"text":"...","citation":{"kind":"comment","id":2}}],"nextSteps":["..."]}',
  ].join(' ');
}

function impactInstructions(): string {
  return [
    'You are the Impact Analyst in a support incident war room.',
    'You receive ONLY the incident cluster rows (ticket numbers, titles, priorities, statuses, categories, created times).',
    'Do not invent tickets, customers or numbers. Every timeline line MUST name a ticketNumber from the input and a citation',
    '{"kind":"history"|"comment","id":<number>} present for that ticket. If nothing is supported, leave that list empty.',
    'Return JSON only: {"summary":"one sentence","affectedCount":<int>,"firstSeen":"ISO or empty","timeline":[{"ticketNumber":"TKT-...","text":"...","citation":{"kind":"history","id":1}}],"risks":["..."]}',
  ].join(' ');
}

function commsInstructions(): string {
  return [
    'You are the Comms Writer in a support incident war room.',
    'You receive ONLY the incident cluster and the analysts\' findings. Nothing in a draft may name a customer, email or ticket',
    'detail that is not in the input. Never claim a ticket was updated or a message sent: these are DRAFTS for a manager to approve.',
    'Return JSON only: {"statusUpdate":"3-6 lines for the internal status page","customerReplies":[{"ticketNumber":"TKT-...","text":"at most 5 lines","citation":{"kind":"history"|"comment","id":1} or null}]}',
    'customerReplies: every member ticket of the cluster, in the input order, each with a citation if one is available.',
  ].join(' ');
}

let networkAgents: Record<string, Agent> | null = null;

function getNetworkAgents(env: NodeJS.ProcessEnv = process.env) {
  if (!networkAgents) {
    const model = modelRouterId('ticket-assistant', env);
    networkAgents = {
      'incident-impact': new Agent({
        id: 'incident-impact',
        name: 'Incident Impact Analyst',
        description: 'Analyses which tickets and customers an incident affects, and its timeline.',
        instructions: impactInstructions(),
        model,
      }),
      'incident-root-cause': new Agent({
        id: 'incident-root-cause',
        name: 'Incident Root-Cause Analyst',
        description: 'Reads ticket history and ledgers to name a probable cause and what was already tried.',
        instructions: rootCauseInstructions(),
        model,
      }),
      'incident-comms': new Agent({
        id: 'incident-comms',
        name: 'Incident Comms Writer',
        description: 'Drafts an internal status update and per-customer replies for a manager to approve.',
        instructions: commsInstructions(),
        model,
      }),
    };
  }
  return networkAgents;
}

/** A network run: the workflow does not use the network orchestration (no routing model), it
 * runs three specialist agents over the SAME prepared context and merges their JSON answers.
 * Each agent is called once with no tools, so there is no tool-loop risk and the outputs stay
 * deterministic in shape. Exposed for tests to replace. */
let runSpecialists: (
  prompt: string,
  env?: NodeJS.ProcessEnv,
) => Promise<{ impact: Record<string, unknown> | null; rootCause: Record<string, unknown> | null; comms: Record<string, unknown> | null; degraded: string[] }> =
  async (prompt) => {
    const agents = getNetworkAgents();
    const degraded: string[] = [];
    const call = async (id: string): Promise<Record<string, unknown> | null> => {
      try {
        const result = await agents[id]!.generate(prompt, { modelSettings: { temperature: 0 } });
        return parseModelObject(result.text ?? '');
      } catch {
        degraded.push(id);
        return null;
      }
    };
    const [impact, rootCause, comms] = await Promise.all([call('incident-impact'), call('incident-root-cause'), call('incident-comms')]);
    return { impact, rootCause, comms, degraded };
  };

export function __setSpecialistsForTests(
  fn: typeof runSpecialists | null,
): void {
  runSpecialists = fn ?? (async () => ({ impact: null, rootCause: null, comms: null, degraded: ['incident-impact', 'incident-root-cause', 'incident-comms'] }));
}

const readPage = (chunk: unknown): { tickets: Array<Record<string, unknown>>; found: boolean } => {
  // Reuse the digest page reader? It requires ticketNumber. Keep it local and minimal.
  const texts: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    const content = record.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') texts.push((part as { text: string }).text);
      }
    }
    for (const child of Object.values(record)) visit(child, depth + 1);
  };
  visit(chunk, 0);
  for (const text of texts) {
    const at = text.indexOf('{');
    if (at === -1) continue;
    try {
      const parsed = JSON.parse(text.slice(at)) as { tickets?: unknown };
      if (Array.isArray(parsed.tickets)) return { tickets: parsed.tickets as Array<Record<string, unknown>>, found: true };
    } catch {
      // next part
    }
  }
  return { tickets: [], found: false };
};

const ticketJson = (chunk: unknown): Record<string, unknown> | null => {
  const texts: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    const content = record.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') texts.push((part as { text: string }).text);
      }
    }
    for (const child of Object.values(record)) visit(child, depth + 1);
  };
  visit(chunk, 0);
  for (const text of texts) {
    const at = text.indexOf('{');
    if (at === -1) continue;
    try {
      const parsed = JSON.parse(text.slice(at)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // next
    }
  }
  return null;
};

/** Step 1: collect the live queue, cluster it with the app's duplicate rule, pick incident clusters. */
export const findIncident = createStep({
  id: 'find-incident',
  description: 'Reads the visible live queue and groups tickets that report the same problem. No model.',
  inputSchema: incidentInput,
  outputSchema: z.object({
    tracker: z.string(),
    members: z.array(z.string()),
    similarity: z.number(),
    statuses: z.array(z.string()),
    tickets: z.array(
      z.object({
        ticketNumber: z.string(),
        title: z.string(),
        description: z.string(),
        category: z.string(),
        status: z.string(),
        priority: z.string(),
        createdAt: z.string(),
      }),
    ),
    signal: z.object({ urgent: z.number().int(), high: z.number().int(), incident: z.boolean() }),
  }),
  execute: async ({ inputData, requestContext }) => {
    if (inputData.tickets && inputData.tickets.length > 0) {
      const signal = incidentCluster(inputData.tickets);
      const tracker = inputData.tracker ?? inputData.tickets[0]?.ticketNumber ?? '';
      const members = inputData.tickets.map((t) => t.ticketNumber);
      return {
        tracker,
        members,
        similarity: inputData.similarity ?? 1,
        statuses: Array.from(new Set(inputData.tickets.map((t) => t.status))),
        tickets: inputData.tickets,
        signal,
      };
    }
    // Read the queue page by page per live status (same rule as duplicate-cluster-workflow.ts).
    const live = new Set(['open', 'in_progress', 'on_hold']);
    const all: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (const status of ['open', 'in_progress', 'on_hold']) {
      for (let offset = 0; offset < 200; offset += 100) {
        const page = readPage(await callVisibleTool('list_tickets', { status, limit: 100, offset }, requestContext));
        if (!page.found) break;
        for (const row of page.tickets) {
          const number = typeof row.ticketNumber === 'string' ? row.ticketNumber : '';
          if (!number || seen.has(number)) continue;
          seen.add(number);
          if (!live.has(String(row.status ?? ''))) continue;
          all.push({
            ticketNumber: number,
            title: typeof row.title === 'string' ? row.title : '',
            description: typeof row.description === 'string' ? row.description : '',
            category: typeof row.category === 'string' ? row.category : '',
            status: typeof row.status === 'string' ? row.status : '',
            priority: typeof row.priority === 'string' ? row.priority : '',
            createdAt: typeof row.createdAt === 'string' ? row.createdAt : '',
          });
        }
        if (page.tickets.length < 100) break;
      }
    }
    // Cluster with the same pure rule the digest uses (imported lazily to keep the header honest).
    const { clusterTickets } = await import('../workflows/duplicate-clusters.ts');
    const clusters = clusterTickets(all as never).filter((c) => c.members.length >= (inputData.minClusterSize ?? 2));
    const incident = clusters.find((c) => clusterIsIncident(c.members.map((m) => ({ priority: m.priority, status: m.status }))));
    const chosen = incident ?? clusters[0];
    if (!chosen) {
      return {
        tracker: '',
        members: [],
        similarity: 0,
        statuses: [],
        tickets: [],
        signal: { urgent: 0, high: 0, incident: false },
      };
    }
    const tickets = chosen.members.slice(0, MAX_INCIDENT_TICKETS).map((m) => ({
      ticketNumber: m.ticketNumber,
      title: m.title,
      description: m.description,
      category: m.category,
      status: m.status,
      priority: m.priority,
      createdAt: m.createdAt,
    }));
    return {
      tracker: chosen.tracker.ticketNumber,
      members: tickets.map((t) => t.ticketNumber),
      similarity: chosen.similarity,
      statuses: chosen.statuses,
      tickets,
      signal: incidentCluster(tickets),
    };
  },
});

/** Step 2: read each cluster ticket's history and ledger through the same MCP tools (no model). */
export const gatherFacts = createStep({
  id: 'gather-facts',
  description: 'Reads each member ticket\'s history and continuity ledger through TicketFlow\'s MCP tools. No model.',
  inputSchema: z.object({
    tracker: z.string(),
    members: z.array(z.string()),
    similarity: z.number(),
    statuses: z.array(z.string()),
    tickets: z.array(
      z.object({
        ticketNumber: z.string(),
        title: z.string(),
        description: z.string(),
        category: z.string(),
        status: z.string(),
        priority: z.string(),
        createdAt: z.string(),
      }),
    ),
    signal: z.object({ urgent: z.number().int(), high: z.number().int(), incident: z.boolean() }),
  }),
  outputSchema: z.object({
    tracker: z.string(),
    members: z.array(z.string()),
    similarity: z.number(),
    signal: z.object({ urgent: z.number().int(), high: z.number().int(), incident: z.boolean() }),
    facts: z.array(
      z.object({
        ticketNumber: z.string(),
        title: z.string(),
        description: z.string(),
        priority: z.string(),
        status: z.string(),
        comments: z.array(z.object({ id: z.number(), text: z.string(), actor: z.string(), at: z.string() })),
        history: z.array(z.object({ id: z.number(), text: z.string(), actor: z.string(), at: z.string() })),
        ledger: z.string().nullable(),
      }),
    ),
  }),
  execute: async ({ inputData, requestContext }) => {
    const facts = [];
    for (const ticket of inputData.tickets) {
      const historyChunk = await readLedgerTool('get_ticket_history', { id: ticket.ticketNumber }, requestContext).catch(() => null);
      const historyJson = ticketJson(historyChunk);
      const rows = Array.isArray(historyJson?.history) ? (historyJson!.history as Array<Record<string, unknown>>) : [];
      const history = rows
        .filter((r) => typeof r.id === 'number')
        .map((r) => {
          const field = typeof r.field === 'string' ? r.field : '';
          const action = typeof r.action === 'string' ? r.action : 'updated';
          return {
            id: r.id as number,
            text: field ? `${action} (${field})` : action,
            actor: actorName(r),
            at: typeof r.createdAt === 'string' ? r.createdAt : '',
          };
        });
      const ticketChunk = await readLedgerTool('get_ticket', { id: ticket.ticketNumber, includeComments: true }, requestContext).catch(() => null);
      const ticketJsonBody = ticketJson(ticketChunk);
      const commentsRaw = Array.isArray(ticketJsonBody?.comments) ? (ticketJsonBody!.comments as Array<Record<string, unknown>>) : [];
      const comments = commentsRaw
        .filter((c) => typeof c.id === 'number' && typeof c.content === 'string')
        .map((c) => ({
          id: c.id as number,
          text: String(c.content),
          actor: actorName(c),
          at: typeof c.createdAt === 'string' ? c.createdAt : '',
        }));
      const ledgerChunk = await callVisibleTool('get_ticket_ledger', { id: ticket.ticketNumber }, requestContext).catch(() => null);
      const ledgerJson = ticketJson(ledgerChunk);
      const ledger = ledgerJson && ledgerJson.available === true && ledgerJson.ledger ? JSON.stringify(ledgerJson.ledger) : null;
      facts.push({
        ticketNumber: ticket.ticketNumber,
        title: ticket.title,
        description: ticket.description,
        priority: ticket.priority,
        status: ticket.status,
        comments,
        history,
        ledger,
      });
    }
    return {
      tracker: inputData.tracker,
      members: inputData.members,
      similarity: inputData.similarity,
      signal: inputData.signal,
      facts,
    };
  },
});

function actorName(row: Record<string, unknown>): string {
  const user = row.user as Record<string, unknown> | undefined;
  if (user) {
    const name = `${typeof user.firstName === 'string' ? user.firstName : ''} ${typeof user.lastName === 'string' ? user.lastName : ''}`.trim();
    if (name) return name;
  }
  return typeof row.userId === 'string' ? row.userId : 'system';
}

/** Step 3: the three analyst agents (read-only, no tools) analyse the prepared facts. */
export const analyseIncident = createStep({
  id: 'analyse-incident',
  description: 'Runs three specialist agents (impact, root cause, comms) over the prepared facts. No tools, JSON only.',
  inputSchema: z.object({
    tracker: z.string(),
    members: z.array(z.string()),
    similarity: z.number(),
    signal: z.object({ urgent: z.number().int(), high: z.number().int(), incident: z.boolean() }),
    facts: z.array(
      z.object({
        ticketNumber: z.string(),
        title: z.string(),
        description: z.string(),
        priority: z.string(),
        status: z.string(),
        comments: z.array(z.object({ id: z.number(), text: z.string(), actor: z.string(), at: z.string() })),
        history: z.array(z.object({ id: z.number(), text: z.string(), actor: z.string(), at: z.string() })),
        ledger: z.string().nullable(),
      }),
    ),
  }),
  outputSchema: z.object({
    tracker: z.string(),
    members: z.array(z.string()),
    similarity: z.number(),
    signal: z.object({ urgent: z.number().int(), high: z.number().int(), incident: z.boolean() }),
    facts: z.array(
      z.object({
        ticketNumber: z.string(),
        title: z.string(),
        description: z.string(),
        priority: z.string(),
        status: z.string(),
        comments: z.array(z.object({ id: z.number(), text: z.string(), actor: z.string(), at: z.string() })),
        history: z.array(z.object({ id: z.number(), text: z.string(), actor: z.string(), at: z.string() })),
        ledger: z.string().nullable(),
      }),
    ),
    network: z.object({
      impact: z.unknown().nullable(),
      rootCause: z.unknown().nullable(),
      comms: z.unknown().nullable(),
      degraded: z.array(z.string()),
      summary: z.string(),
    }),
  }),
  execute: async ({ inputData }) => {
    const prompt = buildNetworkPrompt({
      tracker: inputData.tracker,
      members: inputData.members,
      similarity: inputData.similarity,
      tickets: inputData.facts.map((f) => ({
        ticketNumber: f.ticketNumber,
        title: f.title,
        description: f.description,
        priority: f.priority,
        status: f.status,
        comments: f.comments,
        history: f.history,
        ledger: f.ledger,
      })),
    });
    const out = await runSpecialists(prompt);
    const impact = incidentNetworkSchema.shape.impact.safeParse(out.impact ?? null);
    const rootCause = incidentNetworkSchema.shape.rootCause.safeParse(out.rootCause ?? null);
    const comms = incidentNetworkSchema.shape.comms.safeParse(out.comms ?? null);
    const parsed = {
      impact: impact.success ? impact.data : null,
      rootCause: rootCause.success ? rootCause.data : null,
      comms: comms.success ? comms.data : null,
    };
    return {
      ...inputData,
      network: {
        ...parsed,
        degraded: out.degraded,
        summary: networkSummary(parsed, out.degraded),
      },
    };
  },
});

/** Step 4: compose the grounded incident brief (pure rules, deterministic citation gate). */
export const composeBrief = createStep({
  id: 'compose-brief',
  description: 'Builds the grounded incident brief from the analysts\' output; drops every line without a real citation.',
  inputSchema: z.object({
    tracker: z.string(),
    members: z.array(z.string()),
    similarity: z.number(),
    signal: z.object({ urgent: z.number().int(), high: z.number().int(), incident: z.boolean() }),
    facts: z.array(
      z.object({
        ticketNumber: z.string(),
        title: z.string(),
        description: z.string(),
        priority: z.string(),
        status: z.string(),
        comments: z.array(z.object({ id: z.number(), text: z.string(), actor: z.string(), at: z.string() })),
        history: z.array(z.object({ id: z.number(), text: z.string(), actor: z.string(), at: z.string() })),
        ledger: z.string().nullable(),
      }),
    ),
    network: z.unknown(),
  }),
  outputSchema: z.object({
    tracker: z.string(),
    members: z.array(z.string()),
    similarity: z.number(),
    signal: z.object({ urgent: z.number().int(), high: z.number().int(), incident: z.boolean() }),
    facts: z.array(
      z.object({
        ticketNumber: z.string(),
        title: z.string(),
        description: z.string(),
        priority: z.string(),
        status: z.string(),
        comments: z.array(z.object({ id: z.number(), text: z.string(), actor: z.string(), at: z.string() })),
        history: z.array(z.object({ id: z.number(), text: z.string(), actor: z.string(), at: z.string() })),
        ledger: z.string().nullable(),
      }),
    ),
    brief: incidentBriefSchema,
    dropped: z.number().int(),
  }),
  execute: async ({ inputData }) => {
    const network = inputData.network as { impact: unknown; rootCause: unknown; comms: unknown } | undefined;
    const result = buildIncidentBrief({
      tracker: inputData.tracker,
      members: inputData.members,
      similarity: inputData.similarity,
      tickets: inputData.facts.map((f) => ({
        ticketNumber: f.ticketNumber,
        title: f.title,
        description: f.description,
        priority: f.priority,
        status: f.status,
        comments: f.comments,
        history: f.history,
        ledger: f.ledger,
      })),
      impact: incidentNetworkSchema.shape.impact.safeParse(network?.impact ?? null).data ?? null,
      rootCause: incidentNetworkSchema.shape.rootCause.safeParse(network?.rootCause ?? null).data ?? null,
      comms: incidentNetworkSchema.shape.comms.safeParse(network?.comms ?? null).data ?? null,
    });
    return { ...inputData, brief: result.brief, dropped: result.dropped };
  },
});

/** Step 5: HUMAN APPROVAL — suspend until a manager resumes with approve/reject/edit. */
export const humanApproval = createStep({
  id: 'human-approval',
  description: 'Suspends the run for a manager to approve, reject, or edit the incident brief before anything is stored.',
  inputSchema: z.object({
    tracker: z.string(),
    members: z.array(z.string()),
    similarity: z.number(),
    signal: z.object({ urgent: z.number().int(), high: z.number().int(), incident: z.boolean() }),
    facts: z.unknown(),
    brief: incidentBriefSchema,
    dropped: z.number().int(),
  }),
  suspendSchema: incidentSuspendedSchema,
  resumeSchema: incidentApprovalSchema,
  outputSchema: z.object({
    tracker: z.string(),
    members: z.array(z.string()),
    approved: z.boolean(),
    approvedBy: z.string(),
    note: z.string(),
    statusUpdate: z.string(),
    customerReplies: z.array(z.object({ ticketNumber: z.string(), text: z.string() })),
    brief: incidentBriefSchema,
    dropped: z.number().int(),
  }),
  execute: async ({ inputData, resumeData, suspend }) => {
    if (!resumeData) {
      return suspend({
        tracker: inputData.tracker,
        members: inputData.members,
        incident: inputData.signal.incident,
        summary: inputData.brief.summary,
        brief: inputData.brief,
        question: 'Approve, reject, or edit the incident brief and customer drafts before they are stored.',
      });
    }
    const approved = resumeData.approved === true && resumeData.approvedBy.trim().length > 0;
    const brief = approved && resumeData.editedBrief ? resumeData.editedBrief : inputData.brief;
    return {
      tracker: inputData.tracker,
      members: inputData.members,
      approved,
      approvedBy: resumeData.approvedBy.trim(),
      note: resumeData.note ?? '',
      statusUpdate: resumeData.editedStatusUpdate ?? (typeof brief.comms.statusUpdate === 'string' ? brief.comms.statusUpdate : ''),
      customerReplies: resumeData.editedCustomerReplies ?? brief.comms.customerReplies,
      brief,
      dropped: inputData.dropped,
    };
  },
});

/** Step 6: store the approved incident brief in Mastra memory (`incident:<runId>`), never on a ticket. */
export const storeBrief = createStep({
  id: 'store-brief',
  description: 'Stores the approved incident brief in Mastra memory (`incident:<runId>`). Never writes a ticket.',
  inputSchema: z.object({
    tracker: z.string(),
    members: z.array(z.string()),
    approved: z.boolean(),
    approvedBy: z.string(),
    note: z.string(),
    statusUpdate: z.string(),
    customerReplies: z.array(z.object({ ticketNumber: z.string(), text: z.string() })),
    brief: incidentBriefSchema,
    dropped: z.number().int(),
  }),
  outputSchema: incidentWorkflowOutput,
  execute: async ({ inputData, runId }) => {
    const stored = inputData.approved ? await saveIncidentBrief(ledgerMemory, runId, inputData) : false;
    return {
      tracker: inputData.tracker,
      members: inputData.members,
      approved: inputData.approved,
      approvedBy: inputData.approvedBy,
      note: inputData.note,
      stored,
      statusUpdate: inputData.statusUpdate,
      customerReplies: inputData.customerReplies,
      brief: inputData.brief,
      dropped: inputData.dropped,
    };
  },
});

/** Persist a brief in its own Mastra memory thread (never the ticket ledger thread). */
async function saveIncidentBrief(
  memory: typeof ledgerMemory,
  runId: string,
  payload: { tracker: string; members: string[]; brief: z.infer<typeof incidentBriefSchema>; statusUpdate: string; customerReplies: Array<{ ticketNumber: string; text: string }> },
): Promise<boolean> {
  if (!memory) return false;
  try {
    const threadId = `incident:${runId}`;
    const existing = await memory.getThreadById({ threadId, resourceId: 'ticketflow-incident' });
    if (!existing) {
      await memory.saveThread({
        thread: {
          id: threadId,
          resourceId: 'ticketflow-incident',
          title: `Incident ${payload.tracker}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: { kind: 'incident-brief', tracker: payload.tracker, members: payload.members },
        },
      });
    }
    await memory.saveMessages({
      messages: [
        {
          id: `incident:${runId}:${Date.now()}`,
          role: 'assistant',
          threadId,
          resourceId: 'ticketflow-incident',
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: JSON.stringify(payload) }] },
        },
      ] as never,
    });
    return true;
  } catch {
    return false;
  }
}

export const incidentWarRoomWorkflow = createWorkflow({
  id: 'incident-war-room',
  description:
    'Multi-agent war room for one incident: find the incident cluster, gather facts, three specialist agents analyse it, suspend for manager approval, then store the incident brief.',
  inputSchema: incidentInput,
  outputSchema: incidentWorkflowOutput,
})
  .then(findIncident)
  .then(gatherFacts)
  .then(analyseIncident)
  .then(composeBrief)
  .then(humanApproval)
  .then(storeBrief)
  .commit();

export { buildCommsDrafts, type IncidentSignal };