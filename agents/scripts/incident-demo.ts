/**
 * Live-run the Incident War Room through the agents sidecar's HTTP API (the same route the app
 * uses): POST /incident starts the run and suspends for approval, then this script resumes it with
 * an approval, so the whole human-in-the-loop path is exercised against a real running service.
 *
 * DEV ONLY: the route answers 404 unless ASSISTANT_LEDGER_ENABLED=true on the agents sidecar, and
 * the caller must be an authenticated TicketFlow staff run (or local Studio's no-auth mode).
 *
 *   node --experimental-strip-types --no-warnings --env-file=.env scripts/incident-demo.ts "{...}"
 *
 * Default: an explicit two-ticket incident cluster (no app read needed), so a bare run always
 * exercises find-incident -> gather-facts -> analyse-incident -> compose-brief -> human-approval
 * -> store-brief. Omit `tickets` to let the workflow find the incident in the live queue.
 */
export {};
const studioUrl = (process.env.MASTRA_STUDIO_URL || 'http://127.0.0.1:4111').replace(/\/$/, '');
const token = process.env.MASTRA_STUDIO_TOKEN?.trim() || '';

const input = JSON.parse(
  process.argv[2] ??
  JSON.stringify({
    tracker: 'TKT-2026-4882',
    similarity: 0.8,
    tickets: [
      {
        ticketNumber: 'TKT-2026-4882',
        title: 'VPN down for everyone',
        description: 'Cannot connect to VPN',
        category: 'technical',
        status: 'open',
        priority: 'urgent',
        createdAt: '2026-12-28T08:00:00Z',
      },
      {
        ticketNumber: 'TKT-2026-4881',
        title: 'VPN down for my team',
        description: 'VPN will not connect',
        category: 'technical',
        status: 'open',
        priority: 'high',
        createdAt: '2026-12-28T08:10:00Z',
      },
    ],
  }),
);

const headers = { 'content-type': 'application/json', ...(token ? { 'x-api-key': token } : {}) };

async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${studioUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} refused (${response.status}): ${text.slice(0, 400)}`);
  return JSON.parse(text) as Record<string, unknown>;
}

const created = await post('/api/workflows/incident-war-room/start-async', { inputData: input });
console.log('START:', JSON.stringify({ status: created.status, suspended: created.suspended, result: created.result }, null, 2));

// The HTTP start-async does not return the run id reliably across Mastra versions; if the run
// suspends, print the suspended payload (the brief a manager approves) and stop there. The resume
// path is exercised by resuming through the Studio run list when an id is present.
const runId = (created.runId ?? (created.stepResult as Record<string, unknown> | undefined)?.runId) as string | undefined;
if (created.status === 'suspended' && runId) {
  const resumed = await post(`/incident/${runId}/resume`, {
    approved: true,
    approvedBy: 'local-demo',
    note: 'Approved by incident-demo',
  });
  console.log('RESUME:', JSON.stringify(resumed, null, 2));
}