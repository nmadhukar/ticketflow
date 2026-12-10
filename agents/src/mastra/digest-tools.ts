/**
 * The digest's deterministic reads, straight from TicketFlow's MCP client.
 *
 * WHY NOT A MODEL. The digest asks one question - "list the visible tickets, page by page" - with
 * exactly known arguments. Making a model choose that call is how the first live run went wrong: with
 * no TicketFlow run behind it the agent had no tools, and the turn spent itself re-reading tickets
 * instead of listing them. A workflow does not need a model to know which tool to call; it needs the
 * tool. This module calls it directly, through the SAME MCP client the agents use (mcp.ts), so the
 * app authorises every call exactly as it does for a chat.
 *
 * WHAT AUTHORISES THE CALL. Nothing is widened here. The request context a caller passes (a live
 * run, or Studio's seeded eval account through the client's own run handling) is what the app sees;
 * without a run, the client refuses the call, exactly as it does for an agent.
 *
 * READ-ONLY: the digest only ever lists tickets.
 */
import { loadRunTools } from './mcp.ts';

/** The one tool the digest calls. The MCP client namespaces it, so this is the bare name. */
export const DIGEST_LIST_TOOL = 'list_tickets';

/**
 * One page of the visible queue, as the tool returned it (its `{ content: [...] }` result).
 *
 * Tools are discovered AS the run's user (mcp.ts loadRunTools: the app lists only what that user's
 * agent may call), so a digest can never read a tool the person could not use in the app. A missing
 * tool is an error, not an empty page: it means the run could not be authorised at all.
 */
export async function listVisibleTicketPage(
  filters: Record<string, unknown>,
  requestContext: unknown,
): Promise<unknown> {
  const tools = await loadRunTools({ requestContext: requestContext as never });
  const entry = Object.entries(tools).find(([name]) => name === `ticketflow_${DIGEST_LIST_TOOL}` || name === DIGEST_LIST_TOOL);
  if (!entry) throw new Error(`the digest needs the ${DIGEST_LIST_TOOL} tool, and the run's tool list does not include it`);
  const tool = entry[1] as { execute?: (args: unknown, context: unknown) => Promise<unknown> } | undefined;
  if (typeof tool?.execute !== 'function') throw new Error(`the ${DIGEST_LIST_TOOL} tool has no execute()`);
  // Mastra tools take (args, context); the client builds its context from this run's request.
  return tool.execute(filters, { requestContext });
}
