# DEMO — Incident War Room

When one problem arrives as a cluster of urgent/high tickets, three specialist agents analyse it
read-only and the workflow **suspends for a human manager's approval** before an incident brief is
stored. Nothing is posted to a ticket: the brief is a staff-internal artifact in Mastra memory.

## What is where

| Piece | Location |
|---|---|
| Pure rules (incident sizing, prompt, grounding gate, fallback drafts) | `agents/src/mastra/incident/rules.ts` |
| Schemas (input, agent outputs, suspend/resume, brief) | `agents/src/mastra/incident/schema.ts` |
| Workflow `incident-war-room` (6 steps) | `agents/src/mastra/incident/workflow.ts` |
| Run/resume helpers | `agents/src/mastra/incident/run.ts` |
| Sidecar routes `POST /incident`, `POST /incident/:runId/resume` | `agents/src/mastra/incident/route.ts` |
| Tests | `agents/tests/incident-rules.test.mjs` |
| CLI demo | `agents/scripts/incident-demo.ts` |

## How it works

1. **find-incident** — reads the visible live queue (or accepts an explicit cluster) and groups
   tickets with the app's duplicate rule (`duplicate-clusters.ts`). A cluster is incident-sized when
   it holds an urgent ticket or at least two high ones. No model.
2. **gather-facts** — reads each member ticket's history, comments and continuity ledger through
   the same TicketFlow MCP tools the agents use (as the run's user). No model.
3. **analyse-incident** — three specialist agents run over the SAME prepared facts, no tools, JSON
   only: *impact*, *root-cause*, *comms*. Each failure is reported, never hidden.
4. **compose-brief** — the deterministic grounding gate drops any line whose citation is not a
   real comment/history id of a member ticket (and any reply to a non-member), and falls back to
   deterministic comms drafts when the comms agent is unavailable.
5. **human-approval** — `suspend()`: the run stops and shows the brief. A manager resumes with
   `{ approved, approvedBy, note?, editedStatusUpdate?, editedCustomerReplies? }`.
6. **store-brief** — only an approved brief is stored, in Mastra memory thread
   `incident:<runId>` (resource `ticketflow-incident`). A rejected approval stores nothing.

## Run it

```powershell
# Studio (local only, after rebuilding agents-studio):
docker compose -f docker-compose.yml -f docker-compose.studio.yml up -d --build agents-studio
# Studio -> Workflows -> incident-war-room -> Run with:
# { "tracker": "TKT-2026-4882", "tickets": [ ... ] }

# or the CLI demo (exercises start -> suspend -> resume against the running service):
npm --prefix agents run incident:demo
```

## Env

- `ASSISTANT_LEDGER_ENABLED=true` on the agents sidecar enables the routes (same switch as the
  ledger; both routes answer 404 while off).
- Same model settings as the ledger (`ASSISTANT_MODEL`, `LEDGER_MODEL_ID`): the three specialists
  need a model with quota. When the model is refused the workflow still suspends with the
  deterministic drafts and `degraded` lists the agents that failed.