/**
 * The pure rules of the Incident War Room — testable without a model, a database or MCP.
 *
 * 1. clusterIsIncident: a cluster is an incident when it has an urgent ticket or at least two
 *    high-priority tickets (same deterministic reading the queue digest can use).
 * 2. buildNetworkPrompt: the ONE prompt every specialist reads: only the run user's visible rows.
 * 3. buildIncidentBrief: the grounding gate. Every timeline/cause/tried line must cite a real
 *    comment or history id of a member ticket; a line that does not is dropped and counted.
 *    A customer reply for a ticket that is not a member is dropped. The status update is clipped.
 * 4. networkSummary: the one-line state of the analysis, honest about agents that failed.
 * 5. buildCommsDrafts: the deterministic fallback drafts when the comms agent is unavailable:
 *    a manager always gets something to approve, never an invented cause.
 */
import { z } from 'zod';
import { incidentBriefSchema, incidentComms, incidentImpact, incidentRootCause } from './schema.ts';

/** Incident-sized: any urgent ticket, or two or more high-priority tickets. */
export function clusterIsIncident(members: Array<{ priority: string; status: string }>): boolean {
  const urgent = members.filter((m) => m.priority === 'urgent').length;
  if (urgent > 0) return true;
  const high = members.filter((m) => m.priority === 'high').length;
  return high >= 2;
}

export interface IncidentSignal {
  urgent: number;
  high: number;
  incident: boolean;
}

export function incidentCluster(members: Array<{ priority: string; status: string }>): IncidentSignal {
  const urgent = members.filter((m) => m.priority === 'urgent').length;
  const high = members.filter((m) => m.priority === 'high').length;
  return { urgent, high, incident: clusterIsIncident(members) };
}

/** The facts a member ticket contributes, already filtered to what the run's user could see. */
export interface IncidentTicketFact {
  ticketNumber: string;
  title: string;
  description: string;
  priority: string;
  status: string;
  comments: Array<{ id: number; text: string; actor: string; at: string }>;
  history: Array<{ id: number; text: string; actor: string; at: string }>;
  ledger: string | null;
}

export interface IncidentFactsInput {
  tracker: string;
  members: string[];
  similarity: number;
  tickets: IncidentTicketFact[];
}

/** Clips text for a prompt and the brief: one long comment must not blow the context. */
export function clip(text: string, max = 200): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

/** The single prompt the three analysts (and the tests) work from. Deterministic ordering. */
export function buildNetworkPrompt(input: IncidentFactsInput): string {
  const lines: string[] = [];
  lines.push(`INCIDENT CLUSTER: ${input.tracker} tracker; members: ${input.members.join(', ')}; similarity ${input.similarity}`);
  for (const ticket of input.tickets) {
    lines.push('');
    lines.push(`TICKET ${ticket.ticketNumber} [${ticket.priority}/${ticket.status}] ${clip(ticket.title, 160)}`);
    lines.push(`  description: ${clip(ticket.description, 240)}`);
    if (ticket.comments.length > 0) {
      lines.push('  comments:');
      for (const c of ticket.comments) lines.push(`    - {kind:"comment",id:${c.id}} ${clip(c.actor, 40)} at ${c.at}: ${clip(c.text, 240)}`);
    }
    if (ticket.history.length > 0) {
      lines.push('  history:');
      for (const h of ticket.history) lines.push(`    - {kind:"history",id:${h.id}} ${clip(h.actor, 40)} at ${h.at}: ${clip(h.text, 200)}`);
    }
    if (ticket.ledger) lines.push(`  ledger: ${clip(ticket.ledger, 600)}`);
  }
  lines.push('');
  lines.push('Return ONLY the JSON object your role\'s instructions describe. Cite only ids present above.');
  return lines.join('\n');
}

export type ImpactOutput = z.infer<typeof incidentImpact>;
export type RootCauseOutput = z.infer<typeof incidentRootCause>;
export type CommsOutput = z.infer<typeof incidentComms>;

/** Citation is real when it matches a comment or history id of a member ticket. */
export function citationIsReal(
  citation: { kind: 'comment' | 'history'; id: number } | null | undefined,
  tickets: IncidentTicketFact[],
): boolean {
  if (!citation) return false;
  for (const ticket of tickets) {
    const rows = citation.kind === 'comment' ? ticket.comments : ticket.history;
    if (rows.some((row) => row.id === citation.id)) return true;
  }
  return false;
}

/**
 * The deterministic grounding gate. Returns the brief the manager will approve, plus the count of
 * cited lines that were dropped because the id does not exist on any member ticket. Never throws
 * and never invents a citation.
 */
export function buildIncidentBrief(args: {
  tracker: string;
  members: string[];
  similarity: number;
  tickets: IncidentTicketFact[];
  impact: ImpactOutput | null;
  rootCause: RootCauseOutput | null;
  comms: CommsOutput | null;
}): { brief: z.infer<typeof incidentBriefSchema>; dropped: number } {
  const { tracker, members, similarity, tickets } = args;
  const memberSet = new Set(members);
  let dropped = 0;

  const impact: ImpactOutput | null = args.impact
    ? {
        summary: args.impact.summary,
        affectedCount: Math.min(Math.max(args.impact.affectedCount, 0), tickets.length),
        firstSeen: args.impact.firstSeen ?? null,
        timeline: args.impact.timeline.filter((line) => {
          const ok = memberSet.has(line.ticketNumber) && citationIsReal(line.citation, tickets);
          if (!ok) dropped += 1;
          return ok;
        }),
        risks: args.impact.risks,
      }
    : null;

  const rootCause: RootCauseOutput | null = args.rootCause
    ? {
        summary: args.rootCause.summary,
        probableCauses: args.rootCause.probableCauses.filter((line) => {
          const ok = citationIsReal(line.citation, tickets);
          if (!ok) dropped += 1;
          return ok;
        }),
        tried: args.rootCause.tried.filter((line) => {
          const ok = citationIsReal(line.citation, tickets);
          if (!ok) dropped += 1;
          return ok;
        }),
        nextSteps: args.rootCause.nextSteps,
      }
    : null;

  // Comms: every reply must be for a member ticket; a citation, when given, must be real.
  let comms: CommsOutput;
  if (args.comms) {
    const replies = args.comms.customerReplies.filter((reply) => {
      const ok = memberSet.has(reply.ticketNumber) && (!reply.citation || citationIsReal(reply.citation, tickets));
      if (!ok) dropped += 1;
      return ok;
    });
    comms = { statusUpdate: clip(args.comms.statusUpdate, 1200), customerReplies: replies };
  } else {
    comms = buildCommsDrafts({ tracker, members, tickets });
  }

  const degraded = [args.impact ? null : 'incident-impact', args.rootCause ? null : 'incident-root-cause', args.comms ? null : 'incident-comms'].filter(
    (x): x is string => x !== null,
  );

  const summary =
    `Incident cluster ${tracker}: ${members.length} ticket(s), ${tickets.filter((t) => t.priority === 'urgent').length} urgent, ` +
    `${tickets.filter((t) => t.priority === 'high').length} high. ` +
    (rootCause?.summary ? clip(rootCause.summary, 140) : 'Root cause not analysed.');

  return {
    brief: {
      tracker,
      members,
      similarity,
      summary: clip(summary, 280),
      impact,
      rootCause,
      comms,
      degraded,
      generatedAt: new Date().toISOString(),
    },
    dropped,
  };
}

/** Deterministic drafts when the comms agent is unavailable: a status line + one draft per member. */
export function buildCommsDrafts(input: { tracker: string; members: string[]; tickets: IncidentTicketFact[] }): CommsOutput {
  const urgent = input.tickets.filter((t) => t.priority === 'urgent').length;
  const high = input.tickets.filter((t) => t.priority === 'high').length;
  const statusUpdate =
    `We are investigating one issue reported by ${input.members.length} tickets (${urgent} urgent, ${high} high). ` +
    `Follow ${input.tracker} for updates. No customer message has been sent.`;
  const customerReplies = input.members.map((number) => ({
    ticketNumber: number,
    text: `We are investigating this issue and will update you on ${input.tracker}. No changes have been made to your ticket yet.`,
  }));
  return { statusUpdate, customerReplies };
}

/** The one-line state of the analysis, honest about agents that failed (never "all good"). */
export function networkSummary(
  parsed: { impact: unknown; rootCause: unknown; comms: unknown },
  degraded: string[],
): string {
  const ok = ['impact', 'rootCause', 'comms'].filter((key) => parsed[key as keyof typeof parsed] !== null);
  if (ok.length === 3) return 'Three specialists analysed the incident (impact, root cause, comms).';
  if (ok.length === 0) return `All specialists were unavailable (${degraded.join(', ') || 'model refused'}); deterministic drafts only.`;
  return `${ok.join(', ')} available; ${degraded.join(', ')} unavailable; deterministic drafts used where missing.`;
}