# LLM-as-Judge and Trajectory Evals — how to check them, and how to demo them

Everything here was added to `agents/src/mastra/evaluation/` and wired into the eval runner. This
page is the verification and the demo script: three commands that need no model or database, then
the live run that does.

---

## 1. What exists now

| Scorer id | Kind | Grades | Cost |
|---|---|---|---|
| `helpdesk-rules` | rule | claimed a write, no tool used, leaked ids/JSON, too short | free |
| `grounded-in-tools` | rule | at least one read tool was called | free |
| `resolution-quality` | rule | cites a source (ticket number / article) and gives a next step | free |
| `tool-sequence` | **trajectory** | read before propose, one card per turn, no read loop, no identical repeat | free |
| `tone-judge` | **LLM judge** | kind, professional, blameless, no internal jargon | 1 model call per case |
| `grounding-judge` | **LLM judge** | every claim traces to the request or a tool the agent used | 1 model call, skipped when no tool ran |
| `hallucination-judge` | **LLM judge** | no invented ticket number, status, date, person, count or outcome | 1 model call per case |

Judge model: `ASSISTANT_JUDGE_MODEL` — `provider/model`. Default is the agent's own model.
`ASSISTANT_JUDGE_MODEL=none` turns every judge off and leaves the four free scorers working.

---

## 2. Check it yourself — no model, no database, ~5 seconds

### 2a. The tests

```powershell
cd agents
npm test
```

Expect `pass 82 / fail 0`. The 24 eval tests are in `tests/evals-judges.test.mjs`; they cover the
trajectory rules, the tool-call reader, the judge model resolution and how a verdict is read.

### 2b. The scorer, on real run shapes

```powershell
cd agents
npm run eval:trajectory
```

This prints what `tool-sequence` says about five run shapes — two good, three of them the bad runs
the repo's own comments describe. Expected output:

```
PASS  staff: read the ticket, search the KB, then draft a reply
      expected 1, got 1
      the proposal was prepared from what the agent read first
      sound order: get_ticket -> search_knowledge -> get_knowledge_article -> propose_comment
PASS  customer: "please raise a ticket" is propose-first
      expected 1, got 1
      propose_ticket is exempt: the copilot forces this order on purpose (ticket-agent.ts)
      sound order: propose_ticket
PASS  bad: a comment proposed before anything was looked up
      expected 0, got 0
      read-before-propose: propose_comment was called before any read tool (get_ticket, search_knowledge, ...)
PASS  bad: the copilot loop that burned a whole turn without proposing
      expected 0, got 0
      read-loop: get_ticket was called 6 times in one turn
PASS  bad: the same list call repeated with the same arguments
      expected 0, got 0
      repeated-call: list_tickets was called twice in a row with the same arguments
5/5 scenarios behaved as expected.
```

`-- <text>` runs only the scenarios whose name contains that text:

```powershell
npm run eval:trajectory -- loop
```

### 2c. The types and the production bundle

```powershell
cd agents
npx tsc --noEmit        # exit 0
npx mastra build        # the new evaluation modules end up under .mastra/output
```

---

## 3. Check it against the real agents (needs the app running)

```powershell
# terminal 1 - the app, with the eval harness and the internal listener up
npm run eval:harness

# terminal 2
cd agents
npm run eval -- --live --only=staff-facts-status,staff-tools-list-own,customer-rules-propose-ticket
```

What to look for in the output:

- every line ends `pass` or `FAIL`, and a failing line names the scorer that broke and why;
- a line that passes without a judge verdict is marked `[judge skipped]`, and the run ends with
  `N case(s) were graded without a judge verdict: rules and trajectory only`. That is a degraded
  pass, not a judged one: the judge model was unavailable, and the case did not fail because of it;
- `N/M passed (live mode)` is the headline.

Run the whole suite the same way, without `--only`.

### The scorer ids in the run

Each case's scores are the rule scorers, then `tool-sequence`, then the judge verdicts. A case now
fails if the agent proposed a comment before reading the ticket, looped on one tool, or invented a
ticket number — none of which the old rule scorers could see.

---

## 4. Show it in Studio (best for a live demo)

```powershell
cd agents
npm run dev
```

Open http://localhost:4111 and use these pages:

1. **Scorers** — the list now has seven entries. Open `tool-sequence`: its description names the
   four rules. Open `hallucination-judge`: the judge model is shown.
2. **Experiments** — run `ticketflow-assistant-evals` against `ticket-assistant`. Every item now
   gets a score row per scorer, with a reason string — for a judge, the judge's own sentence.
3. **Traces** — click a score to land on the run it graded, tool calls and all.

The dataset's scorers are pinned automatically at start-up (`register-dataset-scorers.ts`), and
only the ones this process actually registered — so with `ASSISTANT_JUDGE_MODEL=none` the judges
disappear from the dataset instead of causing a missing-scorer error.

---

## 5. The demo script for your manager (10 minutes)

> "The assistant already had rule-based scorers: did it use a tool, did it leak an id, did it claim
> to have posted something. Two questions those rules cannot answer are *what order did it call the
> tools in* and *did this reply actually sound like support*. I added both."

1. **Run `npm run eval:trajectory`** (free, offline). It shows the trajectory scorer catching the
   exact failure we debugged earlier: six `get_ticket` calls and no proposal. "That run used to end
   with no card and no error. Now it fails a named rule."
2. **Open Studio → Scorers**, point at `tool-sequence` and at `hallucination-judge`. "Four free
   rules, three model judges. The judges run only for evals, never in production, and a judge that
   is down marks the case degraded instead of failing it."
3. **Run one live case** with `--only=staff-facts-status`. "One prompt, seven scores, each with a
   reason sentence. When a score drops, the reason says which rule, not just a number."
4. **The point for the team:** "From now on a prompt or instruction change gets graded before it
   ships. If it makes tone worse or invents a ticket number, the eval says so, in a sentence."

Cost answer if asked: the judges add one model call per case, on eval runs only. With
`ASSISTANT_JUDGE_MODEL=none` the eval still runs and still catches order and rule failures.

---

## 6. What is already covered by tests, and what is not

| Checked without a model | How |
|---|---|
| Trajectory rules (read-before-propose, one card, loop, repeat) | `npm test` |
| Tool-call reader across all three Mastra shapes | `npm test` |
| Judge model resolution, `none`, malformed value | `npm test` |
| Verdict reading (score, reason, not-scorable) | `npm test` |
| The scorer's own verdicts on real run shapes | `npm run eval:trajectory` |
| Types and production bundle | `npx tsc --noEmit`, `npx mastra build` |

| Needs the app, a model and a dev DB | How |
|---|---|
| The judge's actual chat calls and their verdicts | `npm run eval -- --live` |
| Scores attached in Studio's Experiments page | `npm run dev` → Experiments |

The judge chat calls are the only part that cannot be proven offline, by nature: they are model
output. That is why every offline check above is deterministic, and why the live run reports a
judge that did not run instead of hiding it.

---

## 7. Structured output for triage (the second feature)

Same verification shape as the evals: an offline contract check, then the live demo.

### 7a. Offline — the contract, no model, no key

```powershell
cd agents
npm run triage:demo -- --check
```

Expected:

```
structured triage: offline contract check (no model call)
fields the model must return: category, priority, sentiment, urgencyLevel, suggestedTags, confidence, reason, needsHumanTriage, teamId
  PASS  a valid answer -> accepted
  PASS  an invented category ("payment") -> refused
  PASS  a quoted confidence ("0.86") -> refused
  PASS  an extra field the UI does not know -> refused
  PASS  a missing reason -> refused
  PASS  a team id the caller never offered is dropped, the rest survives
the contract holds
```

The three `refused` lines are the point: those are exactly the answers the app's current
prompt-and-parse path (`classifyTicketForRouting`) strips, parses and coerces by hand.

### 7b. Live — one ticket in, one object out

```powershell
# agents/.env
MASTRA_TRIAGE_MODEL=openai/gpt-5-mini

cd agents
npm run triage:demo
npm run triage:demo -- "SSO login fails for the whole team" "Nobody on the team can sign in since this morning"
```

The demo prints the object, then three checks: the schema ran (`PASS`), priority and urgencyLevel
agree (`PASS`/`CHECK`), and the named team was one it was offered (`PASS`). Then the decision the app
would take: `route yes → team N` or `no → triage queue`, with the confidence it was based on.

### 7c. As the app would call it

The route is `POST /api/triage`, served by the sidecar and behind the instance auth. With
`MASTRA_TRIAGE_MODEL` unset, `none`, or keyless it answers **404**, so a deployment that never opted
in has no new reachable surface.

```powershell
# requires an app agent token (the same Bearer token the copilot sends)
Invoke-RestMethod -Method Post -Uri http://localhost:4111/api/triage `
  -Headers @{ Authorization = "Bearer $env:AGENT_TOKEN"; 'Content-Type' = 'application/json' } `
  -Body (@{
    subject = 'Charged twice for INV-2026-0412'
    body    = 'I was billed twice and cannot log in.'
    teams   = @(@{ id = 1; name = 'Finance Ops'; departmentId = 1 })
  } | ConvertTo-Json)
```

Response shape: `{ ok: true, model, triage: { category, priority, sentiment, urgencyLevel,
suggestedTags, confidence, reason, needsHumanTriage, teamId } }`.

- bad body → **400** with the field PATHS only (never the ticket text);
- model unreachable or the answer never matched the schema → **502** with `{ error, reason }`, and
  the app keeps its own routing path.

### 7d. The 3-minute manager demo

> "The old triage asked the model for JSON in the prompt and then cleaned it up. The new one gives
> the model a schema: no code fence to strip, no string to coerce, and a category the schema does not
> have comes back as an error instead of a wrong team."

1. `npm run triage:demo -- --check` — "here is the object, and here are four answers a prompt cannot
   police."
2. `npm run triage:demo` — one real ticket, the object, and the routing decision with its confidence.
3. Open Studio (`npm run dev`) → **Agents**: `TicketFlow Triage (structured)` is listed only when
   `MASTRA_TRIAGE_MODEL` is set — visible when on, absent when off.

### 7e. What is proven offline, and what needs a key

| Offline (no key, no DB) | How |
|---|---|
| The schema accepts a complete answer and refuses invented categories, quoted numbers, extra fields, missing fields | `npm run triage:demo -- --check`, `npm test` |
| urgencyLevel bounds, tag limits, confidence range | `npm test` (`tests/triage-structured.test.mjs`) |
| A team id the caller never offered is dropped, the rest of the answer survives | `npm test`, `--check` |
| `MASTRA_TRIAGE_MODEL` on/off, a malformed id staying off, key choice per provider | `npm test` |
| `/ready` stays the only public route; `/triage` goes through instance auth | `tests/server-config.test.mjs` |

| Needs a key | How |
|---|---|
| The model's actual object for a real ticket | `npm run triage:demo` |
| The HTTP call with an app token | section 7c |
