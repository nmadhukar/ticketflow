/**
 * SLA types and pure helpers (no I/O). The service in slaService.ts owns the database;
 * these helpers are what unit tests can pin down without a database.
 */
import { TICKET_CATEGORIES, TICKET_PRIORITIES } from "@shared/constants";

/** A policy's priority/category selector: '*' means any. */
export type SlaSelector = string;

export interface SlaPolicyInput {
  name: string;
  description?: string | null;
  priority: SlaSelector;
  category: SlaSelector;
  firstResponseMinutes: number;
  resolutionMinutes: number;
  isActive: boolean;
  isDefault: boolean;
  escalateToUserId?: string | null;
  escalateToTeamId?: number | null;
}

/** Per-ticket SLA state as the client shows it. */
export type SlaState =
  | "none"            // no policy covers the ticket
  | "on_track"        // both clocks within their targets
  | "at_risk"         // a clock is within its warning window
  | "breached"        // a clock passed its target
  | "met";            // first response and resolution both inside their targets

export interface TicketSlaInfo {
  policy: { id: number; name: string } | null;
  state: SlaState;
  firstResponseDueAt: string | null;
  resolutionDueAt: string | null;
  firstResponseAt: string | null;
  firstResponseBreached: boolean;
  resolutionBreached: boolean;
  breachedAt: string | null;
  escalatedAt: string | null;
  /** Minutes remaining on the nearest open clock; negative when overdue. Null once the clock is done. */
  minutesLeft: number | null;
}

/** Closed sets for the API boundary. '*' plus the shared ticket constants. */
export const SLA_PRIORITY_SELECTORS = ["*", ...TICKET_PRIORITIES] as const;
export const SLA_CATEGORY_SELECTORS = ["*", ...TICKET_CATEGORIES] as const;

/** Warning window before a due date (the "at risk" badge). */
export const SLA_AT_RISK_MINUTES = 60;

export function isAllSelector(v: unknown): v is "*" {
  return v === "*";
}

export function policyMatches(policy: { priority: string; category: string }, ticket: { priority: string; category: string }): boolean {
  const p = policy.priority === "*" || policy.priority === ticket.priority;
  const c = policy.category === "*" || policy.category === ticket.category;
  return p && c;
}

/**
 * Pick the policy for a ticket: the most specific active match wins (exact priority+category,
 * then exact priority, then exact category, then any), and a default policy breaks a tie.
 * Returns null when no policy is active (SLA off for this ticket).
 */
export function pickPolicy<T extends { id: number; priority: string; category: string; isActive: boolean; isDefault: boolean }>(
  policies: T[],
  ticket: { priority: string; category: string }
): T | null {
  const active = policies.filter((p) => p.isActive && policyMatches(p, ticket));
  if (active.length === 0) return null;
  const score = (p: T) =>
    (p.priority === "*" ? 0 : 2) + (p.category === "*" ? 0 : 1);
  active.sort((a, b) => {
    const d = score(b) - score(a);
    if (d !== 0) return d;
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    // Stable: the oldest policy wins a full tie, so reordering never surprises.
    return a.id - b.id;
  });
  return active[0];
}

export function addMinutes(base: Date | string, minutes: number): Date {
  const start = base instanceof Date ? base : new Date(base);
  return new Date(start.getTime() + minutes * 60_000);
}

/** The state of a ticket from its stored clocks and the current time. Pure. */
export function computeSlaState(args: {
  createdAt: Date | string;
  status: string;
  firstResponseDueAt: Date | string | null;
  resolutionDueAt: Date | string | null;
  firstResponseAt: Date | string | null;
  breachedAt: Date | string | null;
  now?: Date;
}): { state: SlaState; firstResponseBreached: boolean; resolutionBreached: boolean; minutesLeft: number | null } {
  const now = args.now ?? new Date();
  const nowMs = now.getTime();
  const frDue = args.firstResponseDueAt ? new Date(args.firstResponseDueAt).getTime() : null;
  const resDue = args.resolutionDueAt ? new Date(args.resolutionDueAt).getTime() : null;
  const frAt = args.firstResponseAt ? new Date(args.firstResponseAt).getTime() : null;
  const closed = args.status === "resolved" || args.status === "closed";

  const firstResponseBreached = frDue !== null && frAt !== null && frAt > frDue;
  const resolutionBreached =
    resDue !== null && (closed ? (args.breachedAt ? new Date(args.breachedAt).getTime() > resDue : false) : nowMs > resDue);
  const breached = firstResponseBreached || resolutionBreached || args.breachedAt !== null;

  if (frDue === null && resDue === null) {
    return { state: "none", firstResponseBreached: false, resolutionBreached: false, minutesLeft: null };
  }

  if (closed) {
    if (breached) return { state: "breached", firstResponseBreached, resolutionBreached, minutesLeft: null };
    return { state: "met", firstResponseBreached: false, resolutionBreached: false, minutesLeft: null };
  }

  const openClocks: number[] = [];
  if (frDue !== null && frAt === null) openClocks.push(frDue - nowMs);
  if (resDue !== null) openClocks.push(resDue - nowMs);
  if (openClocks.length === 0) openClocks.push(resDue !== null ? resDue - nowMs : 0);
  const minutesLeft = Math.round(Math.min(...openClocks) / 60_000);

  if (breached || minutesLeft < 0) {
    return { state: "breached", firstResponseBreached, resolutionBreached, minutesLeft };
  }
  if (minutesLeft <= SLA_AT_RISK_MINUTES) {
    return { state: "at_risk", firstResponseBreached, resolutionBreached, minutesLeft };
  }
  return { state: "on_track", firstResponseBreached, resolutionBreached, minutesLeft };
}
