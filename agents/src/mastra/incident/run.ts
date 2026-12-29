/**
 * Starts and resumes the Incident War Room workflow outside the HTTP layer (route + demo + tests).
 * The workflow is looked up lazily through the Mastra instance (index.ts), so importing this
 * module in a test does not run the startup config check.
 */
import type { IncidentApproval, IncidentInput } from './schema.ts';

/** Starts a new run and returns `{ runId, status, suspended?, result? }` (a suspended run has the brief). */
export async function createRunFor(
  input: IncidentInput,
  requestContext: unknown,
): Promise<{ runId: string; status: string; suspended: unknown; result: unknown }> {
  const { mastra } = await import('../index.ts');
  const workflow = mastra.getWorkflow('incident-war-room');
  const run = await workflow.createRun();
  const result = await run.start({ inputData: input as never, requestContext: requestContext as never });
  return {
    runId: run.runId,
    status: result.status,
    suspended: result.status === 'suspended' ? (result.suspended as unknown) : null,
    result: result.status === 'success' ? (result.result as unknown) : null,
  };
}

/** Resumes a suspended run with the manager's approval decision. */
export async function resumeIncidentRun(
  runId: string,
  approval: IncidentApproval,
  requestContext: unknown,
): Promise<{ runId: string; status: string; result: unknown } | null> {
  const { mastra } = await import('../index.ts');
  const workflow = mastra.getWorkflow('incident-war-room');
  const existing = await workflow.getWorkflowRunById(runId).catch(() => null);
  if (!existing) return null;
  const run = await workflow.createRun({ runId });
  const result = await run.resume({ step: 'human-approval', resumeData: approval as never, requestContext: requestContext as never });
  return { runId: run.runId, status: result.status, result: result.status === 'success' ? (result.result as unknown) : null };
}