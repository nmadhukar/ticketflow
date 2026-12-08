/**
 * The deterministic ranker behind cross-ticket "proven solutions" (provenSolutions.ts).
 *
 * Kept in its own module with NO database or model import, so the matching rule can be unit-tested
 * without a provisioned database, and so the score is one function both the service and the tests
 * read - they cannot drift apart. A token-overlap over the problem text: the same query and the
 * same ticket always give the same number.
 */

/** Lowercase word tokens of 3+ characters: cheap, deterministic overlap for ranking. */
export function tokens(text: string): Set<string> {
  const set = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []) set.add(word);
  return set;
}

/** Jaccard-style overlap of the query against a ticket's title+description, in 0..1. */
function similarity(queryTokens: Set<string>, haystack: string): number {
  if (queryTokens.size === 0) return 0;
  const candidate = tokens(haystack);
  if (candidate.size === 0) return 0;
  let shared = 0;
  queryTokens.forEach((token) => {
    if (candidate.has(token)) shared += 1;
  });
  // Divide by the query size, not the union: a long ticket should still match a short query well.
  return shared / queryTokens.size;
}

/**
 * How well `ticketText` answers `query` (0..1). No model call, so the same query and the same ticket
 * always give the same score - the point of this feature: a reliable, repeatable match.
 */
export function provenSolutionSimilarity(query: string, ticketText: string): number {
  return Math.round(similarity(tokens(query.trim()), ticketText) * 100) / 100;
}

/** The query's tokens, exposed so the service tokenises once per call rather than per candidate. */
export function queryTokens(query: string): Set<string> {
  return tokens(query.trim());
}

/** Score a candidate against pre-tokenised query tokens (the service's hot path). */
export function scoreAgainst(queryTokensSet: Set<string>, ticketText: string): number {
  return similarity(queryTokensSet, ticketText);
}
