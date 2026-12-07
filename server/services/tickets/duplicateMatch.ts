/**
 * The pure half of real-time duplicate detection: turning a ticket's problem text into comparison
 * words, scoring two texts against each other, and the one comment a duplicate gets. No database and
 * no model here, so the rules can be tested on their own (server/__tests__/unit/duplicateDetector).
 *
 * The database half - find one of the customer's live tickets that matches, then link it - is
 * duplicateDetector.ts, which imports these.
 */

/** Minimum Jaccard overlap of the normalised word sets for two tickets to be the same issue. */
export const DUPLICATE_MIN_SIMILARITY = 0.5;

/** Statuses where a ticket is still the tracker for a new report of the same problem. */
export const DUPLICATE_LIVE_STATUSES = ["open", "in_progress", "on_hold"] as const;

/** Words that differ between two reports of one problem. */
const DATE_OR_TIME_WORDS = new Set([
  "today", "yesterday", "tomorrow", "morning", "evening", "afternoon", "night", "week", "weekly",
  "day", "daily", "hour", "hourly", "minute", "minutes", "every", "each", "since", "started",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "january",
  "february", "march", "april", "may", "june", "july", "august", "september", "october",
  "november", "december", "time", "times", "again",
]);

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "so", "to", "of", "in", "on", "at", "for", "from", "with", "by",
  "is", "are", "was", "were", "be", "been", "being", "am", "do", "does", "did", "have", "has", "had", "can", "could",
  "will", "would", "shall", "should", "may", "might", "must", "it", "its", "this", "that", "these", "those", "my",
  "me", "i", "we", "our", "you", "your", "he", "she", "they", "them", "his", "her", "their", "not", "no", "yes",
  "please", "help", "urgent", "asap", "hi", "hello", "team", "ticket", "issue", "problem", "getting", "get", "got",
  "while", "when", "whenever", "after", "before", "again", "still", "now", "just", "also", "very", "really", "any",
  "all", "some", "more", "most", "much", "many", "there", "here", "about", "into", "over", "under", "up", "down",
  "out", "off", "than", "too", "only", "same", "other", "another", "new", "old", "one", "two", "three", "every",
  "each", "because", "since", "until", "though", "although", "however", "what", "which", "who", "how", "why",
  "where", "able", "unable", "cannot", "due", "etc", "like", "want", "need", "tried", "trying", "try",
]);

/** The comparison words of one ticket: lowercase, no punctuation/numbers, fillers dropped. */
export function duplicateWords(title: string, description: string): Set<string> {
  return new Set(
    `${title} ${description}`
      .toLowerCase()
      // Keep letters; digits are rarely a problem word and dates, ids, version numbers and phone
      // numbers pollute the comparison (a timestamped title made two identical reports look different).
      .replace(/[^a-z\s]/g, " ")
      .split(/\s+/)
      .filter((word) => word.length >= 3 && !STOPWORDS.has(word))
      // Date, time and line-rate words differ between two reports of the same problem ("today",
      // "yesterday", "morning", "every") and carry no meaning about it.
      .filter((word) => !DATE_OR_TIME_WORDS.has(word))
  );
}

/**
 * How much of the SMALLER problem a ticket describes is shared by the other (Szymkiewicz-Simpson's
 * overlap coefficient): 0 when either is empty or they share nothing, 1 when one text is contained in
 * the other. Preferred over plain Jaccard because a second report of one bug usually adds detail
 * ("again this morning", "every 10 minutes"), which Jaccard punishes; the smaller set is still an
 * independent problem statement, so unrelated tickets keep sharing nothing.
 */
export function duplicateSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  a.forEach((word) => {
    if (b.has(word)) shared += 1;
  });
  return shared / Math.min(a.size, b.size);
}

/** The comment a duplicate gets. One sentence, and it never says the problem is solved. */
export function duplicateComment(parentTicketNumber: string): string {
  return (
    `This ticket has been linked as a duplicate of ${parentTicketNumber}, which is the main ticket ` +
    `tracking this same issue. Please follow ${parentTicketNumber} for updates; no separate reply is ` +
    `needed here.`
  );
}
