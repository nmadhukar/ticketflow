// Before anything that opens storage or builds agents: a bad configuration must stop the service
// with its own reason. Imported by name, and read below, so the production bundle cannot drop it.
import { startupConfigChecked } from './startup-check.ts';
import { Mastra } from '@mastra/core';
import { ConsoleLogger } from '@mastra/core/logger';
import { supportAssistant } from './agents/support-assistant.ts';
import { ticketAssistant } from './agents/ticket-assistant.ts';
import { startRetentionSweep } from './retention.ts';
import { ledgerRetentionDays } from './ledger/config.ts';
import { createServerConfig } from './server-config.ts';
import { retentionStore, storage, ledgerMemory } from './storage.ts';
import { staffHistoryEnabled } from './config.ts';
import { scorers } from './evaluation/scorers.ts';
import { judgeScorers } from './evaluation/judges.ts';
import { trajectoryScorers } from './evaluation/trajectory.ts';
import { attachDatasetScorers } from './evaluation/register-dataset-scorers.ts';
import { workspace } from './workspace.ts';
import { helpdeskWorkflow } from './workflows/helpdesk-workflow.ts';
import { duplicateClusterDigest } from './workflows/duplicate-cluster-workflow.ts';
import { replayLabWorkflow } from './workflows/replay-lab-workflow.ts';
import { ticketLedgerWorkflow } from './workflows/ticket-ledger-workflow.ts';
import { incidentWarRoomWorkflow } from './incident/workflow.ts';
import { observability } from './observability.ts';
import { listStudioToolsFor } from './tool-listing.ts';
import { studioToolRegistry, setStudioRegistryTarget } from './studio-tools.ts';
import { ticketFlowMcpServers } from './mcp.ts';
import { triageAgents } from './triage/schema.ts';

if (startupConfigChecked !== true) throw new Error('[ticketflow-agents] Agents configuration was not checked.');

// Studio's Tools page reads the INSTANCE registry (`new Mastra({ tools })`); the agents resolve
// theirs per run. Local Studio only: this reuses the same eval run to list the permitted tools.
const { tools: studioTools, problem: studioToolsProblem } = await studioToolRegistry();
if (studioToolsProblem) console.warn(studioToolsProblem);

// The one MCP server this instance lists: TicketFlow's own endpoint (a client proxy), so Studio's
// MCP page shows it with its tools.
const ticketFlowMcp = ticketFlowMcpServers();

// Registered under their ids, which are also what the auth route allowlist and the app use.
export const mastra = new Mastra({
  agents: listStudioToolsFor({
    'support-assistant': supportAssistant,
    'ticket-assistant': ticketAssistant,
    // Structured triage, only when MASTRA_TRIAGE_MODEL names a model (triage/schema.ts).
    ...triageAgents,
  }),
  // Studio's Scorers and Experiments pages. Deterministic rules, no model call to grade.
  // The trajectory scorer grades the ORDER of tool calls; the judges grade what no rule can
  // (tone, grounding, invention) and are empty when ASSISTANT_JUDGE_MODEL=none. Spread through
  // unknown: the judge map is typed by its own entry, Mastra's option wants the general scorer.
  scorers: { ...scorers, ...trajectoryScorers, ...(judgeScorers as unknown as Record<string, never>) },
  // Studio's MCP page lists the MCP servers given to the instance. The one entry is TicketFlow's
  // endpoint itself, exposed as a proxy of the same MCP client (mcp.ts): Studio shows it as a
  // remote server with its tools, while the agents still call it directly per run.
  mcpServers: ticketFlowMcp,
  // Studio's Tools page: the permitted TicketFlow tools, local Studio only (empty in production).
  // loadRunTools returns the runtime tools toolFromDefinition builds (real Mastra tools), so one
  // cast at this boundary is honest and keeps studio-tools.ts free of Mastra's generic signature.
  tools: studioTools as never,
  // Studio's Workflows page: the helpdesk process, step by step, the queue-level duplicate digest
  // (one run over the open queue; it reads only and never writes - see the workflow's header), the
  // Replay Lab and the continuity ledger (one ticket's staff-internal case file).
  workflows: {
    'helpdesk-resolution': helpdeskWorkflow,
    'duplicate-cluster-digest': duplicateClusterDigest,
    'replay-lab': replayLabWorkflow,
    'ticket-ledger': ticketLedgerWorkflow,
    'incident-war-room': incidentWarRoomWorkflow,
  },
  // Studio's Workspaces page: the skills and reference notes the agent works from.
  workspace,
  // Studio's Traces / Logs / Metrics pages. Stored in the same schema as datasets.
  observability,
  // ConsoleLogger, not PinoLogger: it is the one that attaches to Observability, so log lines
  // are stored next to the trace and appear on Studio's Logs page. PinoLogger writes to stdout
  // only, which leaves that page empty.
  logger: new ConsoleLogger({ name: 'ticketflow-agents', level: 'info' }),
  // PostgreSQL (the `mastra` schema) only while staff history is on; otherwise Mastra keeps its
  // working state in memory and nothing is saved.
  ...(storage ? { storage } : {}),
  server: createServerConfig(),
});

// The Tools page refills the registry on demand if the boot-time fetch missed (the app was not
// reachable yet): the middleware reads the instance through this setter, not an import cycle.
setStudioRegistryTarget(mastra as never);

// An experiment started from Studio's Experiments page scores with the DATASET's attached scorers,
// not with the instance registry alone. Without this the runs were recorded with no scores at all.
// Deferred: the dataset may not exist yet (the first eval run creates it), and a failure must never
// stop the service.
void attachDatasetScorers({
  list: () => mastra.datasets.list(),
  get: (args) => mastra.datasets.get(args),
  // Only the scorers this process registered: with ASSISTANT_JUDGE_MODEL=none the judges are absent.
  available: () => Object.keys(mastra.listScorers() ?? {}),
})
  .then((id) => {
    if (id) console.log(`[ticketflow-agents] experiment scorers ready on dataset ${id}`);
  })
  .catch((error) =>
    console.warn(`[ticketflow-agents] experiment scorers not attached [${error instanceof Error ? error.name : 'error'}]`),
  );

// Whenever saved conversations may exist, including after staff history was switched off: the
// 30-day deletion must not depend on the feature still being on. A store not given to Mastra is
// initialised here (Mastra initialises its own).
//
// Only while staff history is on: with it off no conversation is ever saved, so there is nothing
// to delete, and the memory tables may not exist yet (the store is now created for datasets too).
if (retentionStore && staffHistoryEnabled()) {
  const { memory, store } = retentionStore;
  const ready = storage ? Promise.resolve() : store.init();
  ready
    .then(() => startRetentionSweep(memory))
    .catch((error) => console.warn(`[ticketflow-agents] conversation retention could not start [${error instanceof Error ? error.name : 'error'}]`));
}

// Continuity Ledger retention: ledger threads (resource `ticketflow-ledger`, thread `ticket:<id>`)
// are deleted after LEDGER_RETENTION_DAYS (30) of no activity, beside the conversation sweep.
// Starts whenever the store exists and the ledger switch is on (the ledger is written only then).
if (ledgerMemory) {
  const { startLedgerRetentionSweep } = await import('./ledger/retention.ts');
  startLedgerRetentionSweep(ledgerMemory, ledgerRetentionDays());
}
