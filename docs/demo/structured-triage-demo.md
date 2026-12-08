# DEMO — Create-time structured triage (proof of execution)

**What this proves:** a new ticket's team/priority/human-escalation decision is now made by a
*schema-validated* Mastra triage agent (structured output), wired into the live create flow —
not by "ask the model for JSON, then strip/parse/coerce it". The demo shows the exact decision the
app makes, and Studio shows the run and its trace.

Two ways to prove it, in order of preference:
- **A. In Mastra Studio** — the agent is listed, you run it, and its **trace** is the evidence.
- **B. From the terminal** — one script prints the object + the routing decision as a pass/fail table.

Both run the *same* `triage-agent` (`agents/src/mastra/triage/schema.ts`). No ticket is created and
no database is touched.

---

## 0. Prerequisites (5 minutes, do once)

```powershell
cd C:\Users\Dsig\Desktop\ticketflow-main
```

Studio (app + agents together, SQLite-free) — the one used in the demo guide:

```powershell
docker compose -f docker-compose.yml -f docker-compose.studio.yml up -d --build agents-studio
```

- Open **http://localhost:4111** (no login; auth is off for local Studio).
- The compose file already sets `MASTRA_TRIAGE_MODEL=openai/gpt-4o-mini` and passes `OPENAI_API_KEY`
  (or `OPENROUTER_API_KEY`). **Set the key in `.env` before `up`**, else the call returns 502.
- Sanity check before you present:

```powershell
curl.exe -s http://127.0.0.1:4111/api/agents | Select-String triage-agent
# expect a JSON body that includes "triage-agent"
```

If the Agents page does not list `triage-agent`, the switch (`MASTRA_TRIAGE_MODEL`) or the key is
missing — the route then answers 404 by design.

---

## A. In Mastra Studio (the screens to show)

### A1 — The Agents page lists the triage agent
**Studio → Agents** → **`triage-agent`** (name "TicketFlow Triage (structured)"). This agent exists
**only** when a triage model is configured; its presence is proof the feature is on this deployment.

### A2 — Run it and get a structured object
**Studio → Agents → triage-agent → Chat** and send this (it is already the shape the route builds):

```
Subject: Invoice export fails with a timeout

Clicking Export on the monthly invoice spins for a while, then fails with a timeout. I need it for month-end close.

Teams you may name (use the exact id, or null): 1=Finance Ops, 2=Core Platform, 3=IT Support
```

The answer must be a **single JSON object** with exactly these fields — no prose, no code fence:

| field | example |
|---|---|
| category | `bug` (one of billing / bug / access / hardware / other) |
| priority | `high` |
| sentiment | `frustrated` |
| urgencyLevel | `4` (1–5) |
| suggestedTags | `["invoice", "export", "timeout"]` |
| confidence | `0.86` (0–1) |
| reason | one sentence |
| needsHumanTriage | `false` |
| teamId | `2` (one of the ids it was given, or null) |

**Point to say out loud:** "There is no clean-up step. If the model adds a sentence before the brace,
quotes `"0.86"`, or invents a field, the schema rejects it — the answer is an object or an error,
never a half-parsed one."

### A3 — Open the trace (the proof of execution)
**Studio → Observability → Traces** → the newest run → open it. Show:
- the `triage-agent` run, the **model call** (tokens, cost, duration);
- the **exact prompt** it received and the **structured output** it returned.

That trace is the evidence: the run happened, on this model, with this answer.

### A4 — Show it refuses an invented value (integrity)
Re-run with a category the schema does not know — e.g. start the message with `Subject: Refund` and
ask for a "payment" category in the body. The answer is still restricted to the five enum values;
the model cannot invent `payment`. (This is the schema, not the prompt, doing the work.)

---

## B. From the terminal (fast fallback / same proof, no clicking)

### B1 — Decision gates, offline (no model, no key) — show this first
```powershell
cd agents
npm run triage:routing-demo -- --check
```
Proves the **routing decision** logic that was wired into `routeTicket`:

```
PASS  confident, known team                 -> team 2 = Core Platform
PASS  weak confidence (0.4)                  -> triage queue (human)
PASS  billing dispute flagged for a human    -> triage queue (human)
PASS  invented team id (999)                 -> triage queue (human)
PASS  no owner (teamId null)                 -> triage queue (human)
```

### B2 — Live model call + the decision
```powershell
cd agents
npm run triage:routing-demo
# custom ticket:
npm run triage:routing-demo -- "Invoice export times out" "Exporting spins then fails."
```

Expected output (abridged):

```
--- 1. the structured object the model returned (schema-validated) ---
{ "category": "bug", "priority": "high", ... "teamId": 2 }
schema: PASS - every field present, typed, none extra

--- 2. the team the model named ---
PASS  2=Core Platform (one of the teams it was given)

--- 3. the create-time routing decision (the part just wired in) ---
decision: team 2 = Core Platform
reason:   confidence 0.86, export timeout is a platform bug
model call: 812 ms
```

To show the **human gate** live, ask for something a person must handle (security/legal/billing
dispute), e.g.:

```powershell
npm run triage:routing-demo -- "Double refund charge" "I demand a refund, this is a billing dispute and I will escalate legally."
```
The decision line becomes `triage queue (human)` with reason `needsHumanTriage: a person must look first`.

---

## What changed (for the reviewer's questions)

| Piece | File | Role |
|---|---|---|
| Structured triage agent + `POST /api/triage` | `agents/src/mastra/triage/schema.ts`, `route.ts` | Schema-validated classification; 404 when off |
| Sidecar auth allows app runs on `/api/triage` | `agents/src/mastra/auth.ts` | App token → POST only |
| App client | `server/services/ai/structuredTriage.ts` | Opens a run as the ticket creator, calls the sidecar, **never throws** |
| Wiring into create-time routing | `server/services/ai/ticketRouting.ts` (`routeTicket`) | Triage first → confidence + human gates → **fallback** to the old classifier |

**The safety property to emphasise:** if the sidecar is off, unreachable, or returns an unusable
answer, the client returns `null` and `routeTicket` falls back to the app's own classifier — so a
deployment that never enabled triage behaves exactly as before. Duplicate detection and auto-response
are unchanged.

---

## Troubleshooting (in the room)

| Symptom | Cause | Fix |
|---|---|---|
| `/api/triage` answers **404** | `MASTRA_TRIAGE_MODEL` unset or not a `provider/model` | set it in `.env` / compose, rebuild `agents-studio` |
| `/api/triage` answers **502** | model key missing or model unreachable | set `OPENAI_API_KEY`/`OPENROUTER_API_KEY`; try another model |
| Agents page has no `triage-agent` | switch off at build | rebuild the image (new `src/` needs a rebuild, not a restart) |
| `triage:routing-demo` exits 2 | no switch or no key in `agents/.env` | copy `agents/.env.example`, set model + key |
| Studio run has no tools/trace | Studio started without the app | use the `docker-compose.studio.yml` override (it sets `MASTRA_STUDIO_RUNS`) |

## One-line takeaway for the manager
> "Every new ticket's routing decision is now made by a schema-validated Mastra agent with a visible
> trace in Studio, and it refuses to move a ticket when it is not confident or when a human should
> look first — with a safe fallback so nothing else changed."
