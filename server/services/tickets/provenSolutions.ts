import { and, eq, inArray, or, ilike, desc, type SQL } from "drizzle-orm";
import type { User } from "@shared/schema";
import { tasks } from "@shared/schema";
import { db } from "../../storage/db";
import { storage } from "../../storage";
import { ticketVisibilityWhere } from "../../permissions/ticketAccess";
import { normalizeRole } from "../../permissions/roles";
import { containsPattern } from "../../utils/like";
import { queryTokens as tokenizeQuery, scoreAgainst } from "./provenSolutionsRanking";

/**
 * CROSS-TICKET PROVEN SOLUTIONS — the reusable memory of what already closed a recurring problem.
 *
 * WHY. The assistant searches the knowledge base fresh every time a recurring issue arrives, but many
 * real fixes live in CLOSED tickets (a staff reply, a workaround, a root cause) and were never written
 * up as an article. This module lets the agent reuse those proven resolutions: given a new ticket's
 * problem text, it returns the closed/resolved tickets whose problem matches, with the reply that
 * actually resolved them, so a repeat ticket can be answered from a real precedent instead of a
 * fresh guess - the same, reliable answer every time.
 *
 * SCOPE IS THE SECURITY. It reuses the ONE visibility rule (ticketVisibilityWhere): a caller only ever
 * sees resolutions from tickets they could already open in the app. A customer sees only their own
 * closed tickets; an agent sees their teams'; a manager their departments'; an admin everything. No
 * new data is exposed and nothing is written - this is a read over tickets the caller already owns.
 *
 * WHAT COUNTS AS A RESOLUTION. Only tickets whose status is resolved or closed, and only STAFF-authored
 * comments (a customer's "still broken" is not a fix) plus the ticket's notes. The most recent such
 * comment is the fix; earlier staff comments are kept as supporting detail.
 *
 * RANKING is deterministic (no model call, so it is free and repeatable): a token-overlap score over
 * title + description, ties broken by recency. The agent then reads the best match with get_ticket if
 * it needs the full thread. This keeps the tool honest: it surfaces candidates, it never invents one.
 */

/** A staff comment as returned to the model: text and when, never a user id it could misuse. */
export interface ProvenSolutionComment {
  content: string;
  createdAt: string;
}

/** One reusable precedent. */
export interface ProvenSolution {
  /** The ticket number, so the agent can cite it and open it with get_ticket. */
  ticketNumber: string;
  title: string;
  category: string;
  status: string;
  /** 0-1 text-overlap score with the query; higher is a closer problem. */
  similarity: number;
  /** The staff reply that resolved it (the most recent staff comment), or the ticket's notes. */
  resolution: string;
  /** Up to two earlier staff comments, as supporting detail (may be empty). */
  supportingComments: ProvenSolutionComment[];
  /** When the ticket was resolved/closed, for "recent precedents first" ordering in the reply. */
  resolvedAt: string | null;
}

export interface ProvenSolutionsQuery {
  /** The new ticket's problem, in the customer's words. */
  query: string;
  /** Only precedents in this category. Optional. */
  category?: string;
  /** How many to return, 1-20 (default 5). */
  limit?: number;
}

const MAX_LIMIT = 20;
const DEFAULT_LIMIT = 5;
/** A result below this overlap is too weak to present as "this solved it"; dropped. */
const MIN_SIMILARITY = 0.05;
/** Cap the resolution text handed to the model, so one long thread cannot flood the prompt. */
const MAX_RESOLUTION_CHARS = 1200;
const MAX_SUPPORTING_COMMENTS = 2;

/** True when a user id belongs to a staff member (agent/manager/admin), i.e. not a customer. */
function isStaffRole(role: unknown): boolean {
  const normalized = normalizeRole(role);
  return normalized === "agent" || normalized === "manager" || normalized === "admin";
}

function clip(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_RESOLUTION_CHARS ? `${trimmed.slice(0, MAX_RESOLUTION_CHARS)}…` : trimmed;
}

/**
 * Find closed/resolved tickets whose problem resembles `query`, with the staff reply that resolved
 * them. Read-only; scoped to what `user` can already see. Never throws a raw error to the model:
 * an empty list means "no precedent", which the agent handles like an empty knowledge search.
 */
export async function findProvenSolutions(
  user: User,
  { query, category, limit }: ProvenSolutionsQuery,
): Promise<{ solutions: ProvenSolution[]; query: string; returned: number }> {
  const trimmed = query.trim();
  const role = normalizeRole(user?.role);
  if (!role || !trimmed) return { solutions: [], query: trimmed, returned: 0 };

  const take = Math.min(Math.max(limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  const queryTokens = tokenizeQuery(trimmed);

  // 1. Candidate tickets: resolved/closed, visible to this user, matching ANY significant word of
  // the query (not the whole phrase: a recurring problem is worded differently each time). The
  // precise ordering is the token-overlap score below; this only keeps the candidate page small.
  const words = Array.from(queryTokens).slice(0, 12);
  const wordMatch = words.length
    ? or(
        ...words.flatMap((word) => [
          ilike(tasks.title, containsPattern(word)),
          ilike(tasks.description, containsPattern(word)),
        ]),
      )
    : or(ilike(tasks.title, containsPattern(trimmed)), ilike(tasks.description, containsPattern(trimmed)));
  const filters: SQL[] = [
    ticketVisibilityWhere(user),
    inArray(tasks.status, ["resolved", "closed"]),
    wordMatch!,
  ];
  if (category) filters.push(eq(tasks.category, category));

  // Pull a wider page than requested so ranking has something to choose from, newest first so ties
  // favour the most recent precedent.
  const rows = await db
    .select({
      id: tasks.id,
      ticketNumber: tasks.ticketNumber,
      title: tasks.title,
      description: tasks.description,
      category: tasks.category,
      status: tasks.status,
      notes: tasks.notes,
      resolvedAt: tasks.resolvedAt,
      closedAt: tasks.closedAt,
    })
    .from(tasks)
    .where(and(...filters))
    .orderBy(desc(tasks.resolvedAt), desc(tasks.closedAt), desc(tasks.id))
    .limit(take * 4);

  if (rows.length === 0) return { solutions: [], query: trimmed, returned: 0 };

  // 2. Rank by text overlap, then keep the best `take`.
  const ranked = rows
    .map((row) => ({ row, score: scoreAgainst(queryTokens, `${row.title} ${row.description ?? ""}`) }))
    .filter((r) => r.score >= MIN_SIMILARITY)
    .sort((a, b) => b.score - a.score)
    .slice(0, take);

  if (ranked.length === 0) return { solutions: [], query: trimmed, returned: 0 };

  // 3. For each, read its comments and keep only staff-authored ones (a customer's reply is not a fix).
  const solutions = await Promise.all(
    ranked.map(async ({ row, score }) => {
      const comments = await storage.getTaskComments(row.id);
      // getTaskComments is newest-first. Keep only comments by staff: the joined user carries a role
      // (agent/manager/admin). A customer's own replies are never a "proven fix".
      const staffComments = comments.filter((c) => isStaffRole((c.user as { role?: unknown } | undefined)?.role));

      const resolution = clip(
        staffComments[0]?.content ?? row.notes ?? "",
      );
      const supportingComments: ProvenSolutionComment[] = staffComments
        .slice(1, 1 + MAX_SUPPORTING_COMMENTS)
        .map((c) => ({ content: clip(c.content), createdAt: (c.createdAt ?? new Date()).toISOString() }));

      const solution: ProvenSolution = {
        ticketNumber: row.ticketNumber,
        title: row.title,
        category: row.category,
        status: row.status,
        similarity: Math.round(score * 100) / 100,
        resolution,
        supportingComments,
        resolvedAt: (row.resolvedAt ?? row.closedAt ?? null)?.toISOString?.() ?? null,
      };
      return solution;
    }),
  );

  // A precedent with no staff-authored fix and no notes is not a "proven solution": drop it.
  const withFix = solutions.filter((s) => s.resolution.length > 0);
  return { solutions: withFix, query: trimmed, returned: withFix.length };
}
