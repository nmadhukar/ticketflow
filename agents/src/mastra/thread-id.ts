/**
 * The thread id rule, one copy for the whole sidecar.
 *
 * The app prefixes every staff thread with its user (`u:<id>:<thread>`) before it reaches Mastra
 * (server/assistant/bridge.ts), and the sidecar's auth scopes memory to `user:<id>`. Together those
 * two make one user's saved conversation unreachable from another's. The reopen postmortem reads a
 * saved run by thread id, so it must build the id with the SAME rule rather than its own copy: a
 * second implementation here could drift and read a thread the app would never address.
 *
 * Mirrors server/assistant/history.ts (mastraThreadId / STAFF_AGENT).
 */

/** The only agent with saved conversations. */
export const STAFF_AGENT = 'ticket-assistant' as const;

/** The Mastra thread id for one of this user's conversations. */
export function mastraThreadId(userId: string, threadId: string): string {
  return `u:${userId}:${threadId}`;
}

/** The memory resource a user's conversations belong to (auth.ts mapUserToResourceId). */
export function memoryResourceId(userId: string): string {
  return `user:${userId}`;
}
