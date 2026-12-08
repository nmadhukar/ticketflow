# DEMO & CHECK — Cross-ticket "proven solutions" memory

**What this adds.** The staff assistant no longer searches fresh every time a recurring issue comes in.
A new read tool, `search_proven_solutions`, returns **closed/resolved tickets that fixed a similar
problem**, each with the **staff reply that resolved it**. The agent reuses that proven precedent
instead of starting from zero — so repeat tickets get a consistent, reliable answer (not a different
guess each time) and staff can close them from a ready-made draft.

**Why it matters to the business.** Many real fixes live in closed tickets, never written up as a
knowledge article. This makes those fixes reusable: lower resolution time, consistent answers on
recurring issues, less re-investigation.

---

## 1. Where it plugs in (one picture)

```
new/recurring ticket
  → ticket-assistant (or helpdesk-resolution workflow, step 2 "find-solution")
      1. search_proven_solutions   ← NEW: closed tickets that fixed a similar problem + the staff reply
      2. search_knowledge / get_knowledge_article   ← as before (general, reusable write-ups)
      3. check_citation → grounded reply
```

Security is unchanged: the tool reuses the app's **one visibility rule**
(`ticketVisibilityWhere`), so a caller only ever sees resolutions from tickets they can already open
(a customer → their own; an agent → their teams'; a manager → their departments'; admin → all), and
only **staff-authored** replies count as "the fix".

Files:
| Piece | File |
|---|---|
| Ranking (deterministic, no model) | `server/services/tickets/provenSolutionsRanking.ts` |
| The read service (visibility + staff-only + resolved/closed) | `server/services/tickets/provenSolutions.ts` |
| MCP tool `search_proven_solutions` | `server/mcp/appTools.ts` |
| Allowlists (staff + customer + triage) | `server/mastra/config.ts`, `server/assistant/toolPolicy.ts` |
| Agent instructions + workflow step | `agents/src/mastra/agents/ticket-assistant.ts`, `agents/src/mastra/workflows/helpdesk-workflow.ts` |

---

## 2. How to CHECK it (proof of correctness — no clicking)

### 2a. Automated tests
```powershell
# from the repo root
npx jest --runInBand server/__tests__/unit/provenSolutions.test.ts            # ranking (5 tests, no DB)
npx jest --selectProjects integration --runInBand server/__tests__/integration/provenSolutions.test.ts  # DB scoping (4 tests)
```
Expected: **5 passed** and **4 passed**. The integration test proves, over a real database:
- only **resolved/closed** tickets count (an open ticket is never a precedent);
- the returned "fix" is the **staff** reply, never the customer's own "still broken";
- the **closer problem ranks first**, and an unrelated query returns nothing;
- a **customer never sees another customer's** resolution.

### 2b. Tool is listed (both agents can reach it)
```powershell
npx jest --runInBand server/__tests__/unit/mcp/toolsList.test.ts server/__tests__/unit/assistant/mcpServer.test.ts
```
Expected: passes; the public MCP surface is now **35 tools** and includes `search_proven_solutions`.

### 2c. Full gate
```powershell
npm.cmd run check      # typecheck
npm.cmd run lint       # 0 errors
```

---

## 3. How to DEMO it (Mastra Studio)

### Seed a precedent (the "closed ticket with a real fix") — one command
```powershell
# from the repo root, with DATABASE_URL set (the app container has it)
node scripts/db/seed-proven-solutions.mjs
```
This creates **TKT-2099-0004** (closed, owned by `eval-customer`, assigned to `eval-staff`) with a
**staff-authored fix** comment about the invoice export timeout, so both Studio accounts can see it.
It is idempotent — running it twice changes nothing.

> Only **status = resolved/closed** and a **staff** comment matter. A customer's comment is ignored.
> In the UI you can do the same: open a ticket about the recurring problem, add a comment **as staff**
> that reads like the fix, then set it to **resolved** or **closed**.

### Start Studio
```powershell
docker compose -f docker-compose.yml -f docker-compose.studio.yml up -d --build agents-studio
# open http://localhost:4111
```

### Show the raw tool first (clearest proof)
**Studio → Agents → ticket-assistant → Tools** → find **`ticketflow_search_proven_solutions`**.
Its description already states: "Search CLOSED/RESOLVED tickets for a precedent that already fixed a
similar problem, and return the staff reply that resolved it."

Then run it directly (Studio's tool runner) with:
```json
{ "query": "invoice export timeout month end" }
```
Expected: `{ solutions: [ { ticketNumber: "TKT-2099-0004", title: "Invoice export times out on month-end",
similarity: 0.6, resolution: "Clear the export cache, then retry; …", status: "closed" } ] }`.

> If it returns `solutions: []`, the precedent did not match: check the ticket is **closed** and its
> fix is a **staff** comment (run the seed command above), and that `query` uses the problem's words.

**Talk track:** "This is the memory. It found the ticket that already solved this, and handed back the
exact reply that worked. The match is deterministic — same problem, same result — not a fresh guess."

### Then in the chat (the agent uses it)
**Studio → Agents → ticket-assistant → Chat**, send:
> "A customer reports the invoice export times out again on month-end. Draft a reply."

Show in the trace (**Observability → Traces**) that the agent called
**`ticketflow_search_proven_solutions`** first, then drafted from the precedent (and cited the ticket
number). That trace is the proof it is wired into the real agent, not just a tool lying around.

### Run the workflow step (auditable version)
**Studio → Workflows → helpdesk-resolution → Run** with:
```json
{ "ticketId": "TKT-2099-0002", "problem": "Invoice export fails with a timeout" }
```
The **find-solution** step now calls `search_proven_solutions` and lists the precedent's ticket
number among the sources — visible step by step.

---

## 4. What to say to the manager (one paragraph)

> "Recurring tickets used to be re-investigated from scratch. The agent now has cross-ticket memory of
> what actually resolved similar problems — the real fix, from closed tickets, not just knowledge-base
> articles. It reuses that proven reply, so repeat tickets close faster and customers get a consistent,
> reliable answer instead of a different guess each time. It is scoped to what each user can already see,
> counts only staff-authored fixes, and is fully covered by tests — plus you can watch the agent call it
> in Studio's trace."

## 5. Troubleshooting
| Symptom | Cause | Fix |
|---|---|---|
| `solutions: []` for a problem you know closed | precedent ticket not **resolved/closed**, or its fix was a **customer** comment, or no words overlap | resolve it, add a **staff** comment, use the problem's key words in `query` |
| Tool not in Studio's list | Studio built before this change | rebuild the agents image (`--build`) |
| Chat doesn't cite the precedent | agent chose the knowledge article instead | acceptable — the instructions say prefer a real precedent; ask a direct "what fixed this before?" |
| Integration test fails on DB | no test database provisioned | run with the integration project's normal DB setup as other suites |
