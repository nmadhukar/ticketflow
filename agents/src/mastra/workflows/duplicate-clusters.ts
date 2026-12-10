/**
 * The pure half of the duplicate-cluster digest: turning the open queue into clusters of tickets that
 * report the same problem, and choosing the tracker of each cluster.
 *
 * WHY THIS IS PURE. The clustering rule is a decision a manager relies on ("these seven are one
 * issue"), so it must be provable without a model and without a database. The comparison is the
 * app's own create-time duplicate rule (server/services/tickets/duplicateMatch.ts): the same word
 * normalisation and the same overlap coefficient, so a pair this digest calls "one issue" is the
 * same pair the app would have linked as a duplicate. The workflow (duplicate-cluster-workflow.ts)
 * only fetches the tickets with the real MCP tools and asks the model to word a card; it never
 * decides membership.
 *
 * THE SAME FILE IS COPIED INTO THE APP (server/mastra/duplicate-clusters.ts) by
 * scripts/sync-duplicate-clusters.mjs, because the app may not import this package and this package
 * may not import the app (each image copies only its own tree). A test keeps the two copies equal.
 *
 * No Mastra, no model, no I/O.
 */

/** Minimum overlap of the normalised word sets for two tickets to report the same problem. */
export const DUPLICATE_CLUSTER_MIN_SIMILARITY = 0.5;

/** The word normalisation the app uses for duplicate detection (kept identical on purpose). */
const DATE_OR_TIME_WORDS = new Set([
  'today', 'yesterday', 'tomorrow', 'morning', 'evening', 'afternoon', 'night', 'week', 'weekly',
  'day', 'daily', 'hour', 'hourly', 'minute', 'minutes', 'every', 'each', 'since', 'started',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'january',
  'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october',
  'november', 'december', 'time', 'times', 'again',
]);

/** The word normalisation the app uses for duplicate detection (kept identical on purpose). */
const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'so', 'to', 'of', 'in', 'on', 'at', 'for', 'from', 'with', 'by',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'do', 'does', 'did', 'have', 'has', 'had', 'can', 'could',
  'will', 'would', 'shall', 'should', 'may', 'might', 'must', 'it', 'its', 'this', 'that', 'these', 'those', 'my',
  'me', 'i', 'we', 'our', 'you', 'your', 'he', 'she', 'they', 'them', 'his', 'her', 'their', 'not', 'no', 'yes',
  'please', 'help', 'urgent', 'asap', 'hi', 'hello', 'team', 'ticket', 'issue', 'problem', 'getting', 'get', 'got',
  'while', 'when', 'whenever', 'after', 'before', 'again', 'still', 'now', 'just', 'also', 'very', 'really', 'any',
  'all', 'some', 'more', 'most', 'much', 'many', 'there', 'here', 'about', 'into', 'over', 'under', 'up', 'down',
  'out', 'off', 'than', 'too', 'only', 'same', 'other', 'another', 'new', 'old', 'one', 'two', 'three', 'every',
  'each', 'because', 'since', 'until', 'though', 'although', 'however', 'what', 'which', 'who', 'how', 'why',
  'where', 'able', 'unable', 'cannot', 'due', 'etc', 'like', 'want', 'need', 'tried', 'trying', 'try',
]);

/** The comparison words of one ticket: lowercase, no punctuation/numbers, fillers dropped. */
export function clusterWords(title: string, description: string): Set<string> {
  return new Set(
    `${title} ${description ?? ''}`
      .toLowerCase()
      .replace(/[^a-z\s]/g, ' ')
      .split(/\s+/)
      .filter((word) => word.length >= 3 && !STOPWORDS.has(word))
      .filter((word) => !DATE_OR_TIME_WORDS.has(word)),
  );
}

/**
 * How much of the SMALLER problem is shared by the other (overlap coefficient): 0 when either is
 * empty, 1 when one text is contained in the other. A second report adds detail, and this does not
 * punish it; unrelated tickets still share nothing.
 */
export function clusterSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  a.forEach((word) => {
    if (b.has(word)) shared += 1;
  });
  return shared / Math.min(a.size, b.size);
}

/** One open ticket, as the digest sees it. Only fields a queue listing already returns to staff. */
export interface QueueTicket {
  ticketNumber: string;
  title: string;
  description: string;
  category: string;
  status: string;
  priority: string;
  createdAt: string;
}

/** One group of tickets that report the same problem. */
export interface DuplicateCluster {
  /** The member that stays the main ticket: the oldest, the one that started the thread. */
  tracker: QueueTicket;
  /** Every member, tracker first, then oldest first. */
  members: QueueTicket[];
  /** The weakest pair inside the cluster, 0-1: the confidence the whole cluster hangs on. */
  similarity: number;
  /** Statuses present in the cluster, so a "some already resolved" cluster is not called open. */
  statuses: string[];
}

/** At most this many clusters are handed to the model: a digest is a page, not the whole queue. */
export const MAX_DIGEST_CLUSTERS = 10;

/**
 * Groups tickets that report the same problem.
 *
 * Union-find over every pair that passes the similarity threshold (deterministic: pairs are visited
 * in a fixed order and the highest scoring pair from the oldest ticket wins, so the same queue
 * always produces the same clusters). A cluster needs at least two members; a single ticket is
 * never "duplicate work".
 *
 * The result is sorted by how many tickets the digest could remove (members - 1), then size, then
 * the tracker's age - so the most expensive mess is first.
 */
export function clusterTickets(tickets: QueueTicket[], minSimilarity = DUPLICATE_CLUSTER_MIN_SIMILARITY): DuplicateCluster[] {
  if (!Array.isArray(tickets) || tickets.length < 2) return [];

  const byAge = [...tickets].sort(
    (a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.ticketNumber.localeCompare(b.ticketNumber),
  );
  const words = byAge.map((ticket) => clusterWords(ticket.title, ticket.description));

  const parent = byAge.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root];
    // Path compression: a long chain of merges stays cheap.
    let cursor = index;
    while (parent[cursor] !== root) {
      const next = parent[cursor];
      parent[cursor] = root;
      cursor = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };

  const pairScore = new Map<string, number>();
  for (let i = 0; i < byAge.length; i += 1) {
    for (let j = i + 1; j < byAge.length; j += 1) {
      // A resolved/closed ticket is not a member of a live queue cluster's tracker choice, but a
      // cluster can still contain one (staff decides what to do with it); membership is by text.
      const score = clusterSimilarity(words[i], words[j]);
      if (score >= minSimilarity) {
        union(i, j);
        pairScore.set(`${i}:${j}`, score);
      }
    }
  }

  const groups = new Map<number, number[]>();
  byAge.forEach((_, index) => {
    const root = find(index);
    const list = groups.get(root) ?? [];
    list.push(index);
    groups.set(root, list);
  });

  const clusters: DuplicateCluster[] = [];
  for (const indices of clusterValues(groups)) {
    if (indices.length < 2) continue;
    const members: QueueTicket[] = indices.map((index) => byAge[index] as QueueTicket);
    // The weakest link inside the cluster: the pair with the lowest score still above the bar.
    let weakest = 1;
    for (let a = 0; a < indices.length; a += 1) {
      for (let b = a + 1; b < indices.length; b += 1) {
        const score = pairScore.get(`${indices[a]}:${indices[b]}`);
        if (score !== undefined) weakest = Math.min(weakest, score);
      }
    }
    clusters.push({
      tracker: members[0] as QueueTicket,
      members,
      similarity: Math.round(weakest * 100) / 100,
      statuses: uniqueStrings(members.map((member) => member.status)),
    });
  }

  return clusters.sort(
    (a, b) =>
      b.members.length - a.members.length ||
      String(a.tracker.createdAt).localeCompare(String(b.tracker.createdAt)) ||
      a.tracker.ticketNumber.localeCompare(b.tracker.ticketNumber),
  );
}

/** Typed wrappers, so the app's older TS target (ES5, no downlevelIteration) compiles the copy. */
export function clusterValues<K, V>(map: Map<K, V>): V[] {
  return Array.from(map.values());
}

export function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values));
}

/** One line of the digest, for the model and for the trace: the tracker and who should follow it. */
export function clusterLine(cluster: DuplicateCluster): string {
  const followers = cluster.members.slice(1).map((member) => member.ticketNumber).join(', ');
  return `${cluster.tracker.ticketNumber} "${cluster.tracker.title}" (${cluster.tracker.category}, ${cluster.statuses.join('/')}) keeps ${followers} (similarity ${cluster.similarity})`;
}

/** The digest as the model reads it. Empty clusters produce an empty body, never a fake one. */
export function digestBody(clusters: DuplicateCluster[]): string {
  return clusters.slice(0, MAX_DIGEST_CLUSTERS).map((cluster, index) => `${index + 1}. ${clusterLine(cluster)}`).join('\n');
}
