# DEMO — Agent Continuity Ledger (Idea 6)

A short, structured **staff-internal case file per ticket** (summary, hypothesis, next best step,
open questions, tried-and-failed, timeline), updated automatically on ticket events and read by
staff / the staff assistant / the ticket page. Every line cites the comment or history row it came
from; an update with nothing new makes **no model call** (honest empty).

## What is where

| Piece | Location |
|---|---|
| Schemas | `agents/src/mastra/ledger/schema.ts` |
| Pure rules (delta, grounding gate, prompt, caps) | `agents/src/mastra/ledger/rules.ts` |
| Mastra memory store (`ticket:<id>`, resource `ticketflow-ledger`) | `agents/src/mastra/ledger/store.ts` |
| The one model hop (`case-file` agent, no tools) | `agents/src/mastra/ledger/agent.ts` |
| Workflow `ticket-ledger` (5 steps) | `agents/src/mastra/workflows/ticket-ledger-workflow.ts` |
| Sidecar routes `POST /ledger`, `GET /ledger` | `agents/src/mastra/ledger/route.ts` |
| Ledger retention (`LEDGER_RETENTION_DAYS`, 30) | `agents/src/mastra/ledger/retention.ts` |
| App: scheduler (2s debounce, 10s cap, single-flight) | `server/services/tickets/ledgerScheduler.ts` |
| App: sidecar client (run as `ensureAiSystemUser()`) | `server/services/tickets/ledgerClient.ts` |
| App: read + manual refresh bridges | `server/services/tickets/ledgerRead.ts`, `ledgerRefresh.ts` |
| Hooks: `afterTicketUpdated`, `addComment`, `runTicketCreatedHooks` | `notifier.ts`, `ticketService.ts`, `create.ts` |
| MCP tool | `get_ticket_ledger` (staff assistant only) |
| REST | `GET /api/ticket-ledger/:id`, `POST /api/ticket-ledger/:id/refresh` (staff-only) |
| UI | `client/src/components/ticket-ledger-card.tsx` on the ticket detail page |

## Env (both services)

```
# app (root .env)
ASSISTANT_ENABLED=true
ASSISTANT_LEDGER_ENABLED=true
# optional: ASSISTANT_AGENT_URL=http://127.0.0.1:4111
# agents (agents/.env)
ASSISTANT_LEDGER_ENABLED=true
LEDGER_MODEL_ID=openrouter/openai/gpt-4o-mini     # or openrouter/deepseek/deepseek-chat
OPENROUTER_API_KEY=sk-or-...                       # if not already set
# optional: LEDGER_RETENTION_DAYS=30
```

## a) Start Studio + app + DB

```powershell
# Postgres + app + agents + Studio (Studio → http://localhost:4111)
# EVAL_EXTRA_USER_IDS: local-only staff/admin ids the dev eval route may open a run for.
# Required when the demo must run as an admin on an admin-created ticket.
$env:EVAL_EXTRA_USER_IDS='e98b8033-c9c8-4650-b433-7629ac8258ab'
docker compose -f docker-compose.yml -f docker-compose.studio.yml up -d
# or locally: npm run db:migrate-sql; npm run db:push; npm run dev   (with the env above)
```

The `app` service in `docker-compose.studio.yml` sets `MASTRA_STUDIO_RUNS=true` and
`EVAL_RUNS_ENABLED=true` (never in `docker-compose.yml`), which is what registers
`POST /api/assistant/eval/run` on the app. If the app container was started from the plain
`docker-compose.yml`, the route is absent and the demo fails at the first request with 404. To
recreate the app with the Studio override:

```powershell
docker compose -f docker-compose.yml -f docker-compose.studio.yml up -d --force-recreate app
# or one command that also verifies the route: npm run studio
```

Studio → **Workflows** lists `ticket-ledger` with its 5 steps (`read-ticket → extract-event →
apply-ledger → validate-ledger → write-ledger`); **Memory** → resource `ticketflow-ledger` holds
threads `ticket:<id>`; **Traces** shows each run (only `apply-ledger` has a model span).

Studio's own workflow runner (the **Run** button on that graph) has no TicketFlow request context,
so it falls back to the seeded `eval-staff` account (`agents/src/mastra/mcp.ts: studioRunUser`).
An admin-created ticket is therefore `NOT_FOUND` there, just as it is in the CLI under `eval-staff`.
The CLI run in b (as an admin in `EVAL_EXTRA_USER_IDS`) is what proves the admin-created ticket;
its run is listed under **Workflows → ticket-ledger → Runs** in Studio with every step's output.

## b) Empty ticket — no LLM call

WHO OPENS THE RUN. `ledger:demo` opens a run as `DIGEST_USER` (default `eval-staff`) through the
app's dev-only eval route, and the app authorises every read as that user
(`server/permissions/ticketAccess.ts`). `eval-staff` is the seeded staff eval account: it sees its
own queue (assigned to them, their team, or created by them). A ticket outside that scope — e.g.
one an **admin** created — resolves to `NOT_FOUND` in `read-ticket` (the same visibility filter as
`resolveTicketNumber`), and the demo prints the reason and exits 1.

For a ticket an admin created, run as an admin account that can see it. The eval route accepts the
seeded eval accounts plus any id listed in the app's `EVAL_EXTRA_USER_IDS` (see a); a staff/admin
id not listed there is refused with `403`:

```powershell
$env:EVAL_EXTRA_USER_IDS='e98b8033-c9c8-4650-b433-7629ac8258ab'   # admin@ticketflow.local
docker compose -f docker-compose.yml -f docker-compose.studio.yml up -d --force-recreate app
$env:DIGEST_USER='e98b8033-c9c8-4650-b433-7629ac8258ab'
npm --prefix agents run ledger:demo -- TKT-2026-4882
```

The demo's last step, `write-ledger`, returns the ledger JSON. With a working model key it holds
the case file (`changed: true`); if the model call is refused (429/401) the same step reports
`failed: true` and `ledger: null` — the read half of the workflow is still proven, the model half
needs a key with quota (see c).

```powershell
npm --prefix agents run ledger:demo -- TKT-2099-0001
```
Expect: `apply-ledger` short-circuits (`empty: true`), **no model call**, (no 429), and the output
`changed: false, ledger: null` (or the existing ledger unchanged if one already exists). The
ticket number is checked against the run user's queue by the run.

## c) Ticket WITH comments/history — real LLM extraction + persisted ledger

Add a comment to a ticket (or pick one that has comments), then:

```powershell
npm --prefix agents run ledger:demo -- TKT-2026-0151
# admin-created ticket (requires EVAL_EXTRA_USER_IDS, see b):
$env:DIGEST_USER='e98b8033-c9c8-4650-b433-7629ac8258ab'
npm --prefix agents run ledger:demo -- TKT-2026-4882
```
Expect: `apply-ledger` calls the model once, `validate-ledger` reports `dropped`/`redacted`
counts (any uncited line is dropped), `write-ledger` stores `changed: true` and the ledger JSON.
In the app the scheduler does the same automatically 2s after a ticket event.

## d) Verify UI card + API + MCP

- **UI**: open the ticket as staff → **Case file** card above the header (summary, hypothesis,
  next best step, open questions, tried and failed, timeline, citations, Refresh button; empty
  state text when no ledger; hidden for customers). A ws `ticket_ledger_updated` message refetches it.
- **REST**:
  ```
  GET  /api/ticket-ledger/:id           -> { available: true, ledger } | { available: false, unavailable: "no ledger" }
  POST /api/ticket-ledger/:id/refresh   -> { available: true, changed, ledger }
  ```
  (staff-only: 403 for a customer)
- **MCP**: tool `get_ticket_ledger` with `{ "id": "<id or TKT-…>" }` returns the same shape; the
  staff assistant (25 tools) can call it; the customer assistant (14 tools) cannot.

## Tests

```powershell
cd agents; npm test; npx tsc --noEmit          # 268 tests
cd ..; npm run test:unit; npm run test:client   # unit + client
npx jest --selectProjects unit --testPathPatterns "ledger"
```
