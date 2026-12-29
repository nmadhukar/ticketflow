/**
 * Runs the ticket-ledger workflow for one ticket and returns its bounded result.
 *
 * Kept apart from the route so the workflow can be started without HTTP (the route, and a test).
 * The workflow is started through the Mastra instance the process registered (index.ts), looked up
 * lazily at call time: importing index.ts at module load would run the startup configuration check
 * in every test that only wants the route's guard paths. Tests can inject a runner instead.
 */
import { ledgerWorkflowOutput, type LedgerWorkflowOutput } from './schema.ts';

/** Starts the `ticket-ledger` workflow with the caller's requestContext and returns its result. */
export type LedgerRunner = (ticketId: number | string, requestContext: unknown) => Promise<unknown>;

let injected: LedgerRunner | null = null;

/** Test seam: replace the runner (null restores the real Mastra instance). Not used in production. */
export function __setLedgerRunnerForTests(runner: LedgerRunner | null): void {
  injected = runner;
}

const defaultRunner: LedgerRunner = async (ticketId, requestContext) => {
  const { mastra } = await import('../index.ts');
  const workflow = mastra.getWorkflow('ticket-ledger');
  const run = await workflow.createRun();
  const result = await run.start({
    // The workflow input accepts an id or a ticket number; the schema is enforced at the route.
    inputData: { ticketId: ticketId as string },
    requestContext: requestContext as never,
  });
  if (result.status !== 'success') {
    // A failed step (e.g. the ticket was not found for this run's user) is reported as one error.
    const failed = result as { error?: unknown };
    throw new Error(typeof failed.error === 'string' ? failed.error : `ledger workflow ${result.status}`);
  }
  return result.result;
};

export async function runLedgerForTicket(
  ticketId: number | string,
  requestContext: unknown,
): Promise<LedgerWorkflowOutput> {
  const raw = await (injected ?? defaultRunner)(ticketId, requestContext);
  const parsed = ledgerWorkflowOutput.safeParse(raw);
  if (!parsed.success) throw new Error('ledger workflow returned an unexpected shape');
  return parsed.data;
}
