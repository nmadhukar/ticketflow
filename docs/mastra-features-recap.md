# Mastra Features — Recap (manager call notes)

Quick, Mastra-specific recap of everything built on Mastra in TicketFlow so far.
Each feature: **What it is · Why · Benefit.**

Two places Mastra lives:
- **`agents/` sidecar** — the Mastra instance: agents, processors, scorers, workflow, workspace, observability, Studio. Port 4111.
- **`server/`** — the app that calls the sidecar (copilot/ticket agent, MCP client, propose-first narrowing).

---

## 1. Agents

### 1.1 Support Assistant (`support-assistant`)
- **What:** Mastra `Agent` for **customers**. Talks about their own tickets, searches the knowledge base, and prepares ticket / comment proposals. Tool set is scoped to the signed-in customer.
- **Why:** Customers need answers and a way to raise tickets without filling forms.
- **Benefit:** One assistant where the customer finds fixes and raises tickets in the same chat — no separate ticket form needed.

### 1.2 Ticket Assistant (`ticket-assistant`)
- **What:** Mastra `Agent` for **staff** (agent/manager/admin). Reads a ticket, finds similar past tickets + knowledge articles, drafts a customer-ready reply. Sees only what the user's role sees.
- **Why:** Support staff re-do work that was already solved.
- **Benefit:** Staff resolve faster by reusing what already worked; no extra access beyond the app's own rules.

### 1.3 Structured Triage Agent (`triage-agent`)
- **What:** A schema-driven agent (`triageSchema`, Zod `.strict()`) that classifies a ticket into category, priority, sentiment, urgency, tags, confidence, `needsHumanTriage`, `teamId`. **Off by default** (`MASTRA_TRIAGE_MODEL`).
- **Why:** The app's old path asked the model for JSON in a prompt, then stripped fences, parsed and coerced fields by hand — easy to throw away a good answer.
- **Benefit:** The answer is an object or a clear error — nothing in between. Closed enums stop the model inventing teams/categories; a 0–1 confidence keeps routing decisions honest.

### 1.4 Ticket Agent (app side, `server/mastra`)
- **What:** The app's own Mastra agent (staff + customer modes). Every capability is an **MCP tool** the TicketFlow server authorises.
- **Why:** Keep role checks, validation and audit in one place (the app), not duplicated in the agent.
- **Benefit:** One brain, one authorisation point — the agent is a "driver", not a second source of truth.

---

## 2. Guardrails — Processors (Mastra input/output processors)

### 2.1 Content Guard (input)
- **What:** Input processor that runs the same abuse/insult/threat rules as the app on the user's message, **before** the model is called.
- **Why:** Stop abusive prompts from reaching the model and burning tokens.
- **Benefit:** Blocked at the door, instantly (deterministic, no model call), zero cost for bad input.

### 2.2 Secret Shield (output)
- **What:** Output processor that stops a reply from ever leaking a password / API key / token / card number, at three points: streamed deltas (`processOutputStream`), each model step (`processOutputStep`, re-draft once with `retry`), and end of turn (`processOutputResult`).
- **Why:** Replies become proposals (cards) the customer sees; a leaked credential would land in a comment/ticket.
- **Benefit:** Hard guarantee — a secret never leaves the sidecar, and the model re-drafts cleanly instead of the turn dying.

### 2.3 TokenLimiter (input + output)
- **What:** Mastra `TokenLimiter` caps prompt size (30k in) and reply size (8k out).
- **Why:** One huge ticket could flood the prompt / cost.
- **Benefit:** Predictable cost and context; large tickets are trimmed, not fatal.

### 2.4 Refused-run marker
- **What:** Makes a guardrail-refused run show as **FAILED** in Studio's Traces (Mastra stores aborts as normal finishes).
- **Why:** Otherwise "my password is …" shows as a green "OK" run and a manager can't see the guard fired.
- **Benefit:** Traces are honest — refusals are visible, category-only (never the secret) in the message.

### 2.5 Propose-first narrowing (app side)
- **What:** When a customer asks for a ticket, the tool list is narrowed to `propose_ticket` (+ `get_ticket`) for that turn.
- **Why:** Observed failure: model looped `get_ticket(1/2/…)` + search, burned every step, ended with no card.
- **Benefit:** The "raise a ticket" request always ends in a proposal card — no dead turns.

---

## 3. Workflows

### 3.1 `helpdesk-resolution` Workflow
- **What:** `createWorkflow` with 3 steps — **read-ticket → find-solution → draft-reply** — each calling the real Ticket Assistant. Inspectable step-by-step in Studio's Workflows page.
- **Why:** The same work as the chat agent, but auditable and repeatable.
- **Benefit:** A manager can run and inspect each step (inputs/outputs) and see exactly where a fix came from.

---

## 4. Evaluation — Scorers, Datasets, Experiments

### 4.1 Rule scorers (deterministic)
- **What:** `helpdesk-rules`, `grounded-in-tools`, `resolution-quality` — check facts from tools, no invented numbers, no claimed write, source + next step.
- **Why:** Grade answers objectively, with no model cost.
- **Benefit:** Same answer → same score; free; catches the most common contract breaks.

### 4.2 Trajectory scorer (`tool-sequence`)
- **What:** Grades **tool ORDER** (read before propose, one card, no loops), not just which tools.
- **Why:** A right answer from the wrong path is fragile.
- **Benefit:** Catches wasted turns and looping — the exact failure modes seen in Studio.

### 4.3 LLM judges (`tone`, `grounding`, `hallucination`)
- **What:** Three model-backed scorers for what no rule can judge. Optional (`ASSISTANT_JUDGE_MODEL`; empty when `none`).
- **Why:** Tone, grounding and invention need judgement, not regex.
- **Benefit:** Zero-tolerance hallucination check + quality signal on wording, only when you opt in.

### 4.4 Eval dataset + experiments wiring
- **What:** Cases (`datasets/cases.ts`) grouped by what they protect (facts/tools/rules/format); scorers pinned on the dataset so Studio's Experiments page records scores.
- **Why:** Before pinning, experiments ran cases but stored **no scores**.
- **Benefit:** One place to run all cases against all scorers and see real numbers per run.

---

## 5. Memory & Storage

### 5.1 Staff memory (`ASSISTANT_STAFF_HISTORY`)
- **What:** `@mastra/pg` `PostgresStore` + `Memory` in the `mastra` schema under the assistant's own DB role. Gate: off by default.
- **Why:** Staff conversations need continuity so they can follow up ("and the next one?").
- **Benefit:** Multi-turn staff support without re-sending context; scoped to the user twice (resource + thread prefix).

### 5.2 Retention sweep
- **What:** Deletes saved threads older than N days (30 default) at start + every 6h, even if history is later switched off.
- **Why:** Saved conversations hold ticket text — data can't live forever.
- **Benefit:** Automatic privacy/data-hygiene; no manual cleanup.

### 5.3 Studio demo memory
- **What:** Separate `Memory` for a **local** Studio only (`MASTRA_STUDIO_NO_AUTH`), on the seeded eval accounts.
- **Why:** Demo conversations should survive a page reload without storing real customer chats.
- **Benefit:** Smooth walk-through demos; production unchanged, customer chats never saved.

---

## 6. Studio, Workspace, Observability

### 6.1 Studio tool listing (`tool-listing.ts`)
- **What:** Wraps each agent so Studio's Tools page can list TicketFlow tools (agents declare tools as a function; Studio otherwise errored "Failed to fetch").
- **Why:** Tools are only discovered during a run; the page asked with no run.
- **Benefit:** Studio's Tools page is useful for demos without changing any agent behaviour.

### 6.2 Workspace + skills
- **What:** A read-only `Workspace` exposing `SKILL.md` procedures/reference notes to Studio's Workspaces page.
- **Why:** The helpdesk procedure should be visible/editable, not buried in a prompt string.
- **Benefit:** The agent's know-how is documented and reviewable; nothing written back to source.

### 6.3 Observability
- **What:** `Observability` with `MastraStorageExporter` + `SensitiveDataFilter` + `ConsoleLogger`.
- **Why:** Every run becomes a trace (agent, tool calls, model, tokens, cost, duration) — but traces hold ticket text.
- **Benefit:** Traces/Logs/Metrics pages light up for debugging; sensitive fields masked before storage.

---

## 7. Security & Auth (Mastra-specific)

### 7.1 Sidecar auth (`auth.ts` + `session-token.ts`)
- **What:** `CompositeAuth`: app calls carry a Bearer agent-hop token + MCP-hop token header; the user is the token's subject, for that agent/run only. Studio (local) uses a static token.
- **Why:** Reaching the sidecar port must grant nothing.
- **Benefit:** Per-run, per-user credentials; no shared standing key.

### 7.2 MCP client + per-run tokens (`mcp.ts`)
- **What:** One `MCPClient` to TicketFlow's `/internal/mcp`; each request carries its run's own MCP token (renewed near expiry); no token → refused.
- **Why:** Concurrent users must never share a credential.
- **Benefit:** The sidecar is only a courier — the app still authorises every call.

### 7.3 Config validation + startup check
- **What:** `config-issues.ts` + `startup-check.ts` refuse to boot with a named, value-free reason (bad secret, Studio auth in prod, etc.).
- **Why:** A misconfig must stop the service with its own reason, not fail later.
- **Benefit:** Fail fast, fail safe, never leak secrets in the error.

### 7.4 Model fallback (`config.ts`)
- **What:** Per-agent model overrides; falls back to the other provider's key when only one is set.
- **Why:** One pasted key should still work; bad model ids are treated as off, not silently paid.
- **Benefit:** Simple ops, no accidental spend from a typo.

---

## 8. Recent additions (this cycle)

### 8.1 Secret Shield (featured above, §2.2)
- **What:** Streaming-aware secret redaction as an output processor.
- **Benefit:** Secrets can't reach the browser or a proposal card.

### 8.2 Real-time duplicate detection (app-level, feeds the agents/tools)
- **What:** On ticket create, a duplicate is linked to the live ticket that tracks the same issue; create-time auto-response is skipped; `check_duplicate` MCP tool + duplicate status surface it to agents.
- **Why:** Same problem raised twice (UI + chat/email) → two threads, two answers.
- **Benefit:** Customer gets one answer; agents/UI can see a ticket is a duplicate. (Not Mastra-specific, but wired into the MCP tool set the agents use.)

### 8.3 Reopen postmortem (`reopen_postmortem`, `POST /api/postmortem`)
- **What:** When a ticket comes back, the sidecar loads the SAVED staff run that answered it from Mastra memory and grades that run with the existing judges (`tone`, `grounding`, `hallucination` - the same instructions and prompts, via `askJudge`), plus a deterministic "did it cite a source" rule. Pure rules (`postmortem/rules.ts`) reduce the verdicts to ONE `likelyCause` (`fabricated` / `ungrounded` / `wrong-fix` / `incomplete` / `no-answer`) and ONE `suggestedNextTool`.
- **Why:** A reopen is the expensive event, and the quality of the answer that failed was never consulted after the fact.
- **Off unless it can be honest:** `ASSISTANT_STAFF_HISTORY=true` (to have a run to read) AND a judge model (`ASSISTANT_JUDGE_MODEL`, not `none`). Otherwise the route answers 404 and the tool says `{ available: false, unavailable: "no saved run" }`.
- **Bounded:** `rulesOnly: true` when no judge could be asked, so a rules-only verdict never reads as a judged pass; the response carries no ticket text and no answer text.

---

## Quick "how to demo" cheatsheet

| Want to show | Where | Command / env |
|---|---|---|
| Studio (agents, tools, traces, evals) | `http://localhost:4111` | `docker compose -f docker-compose.yml -f docker-compose.studio.yml up -d agents-studio` |
| Secret shield + duplicate demo | `docs/DEMO-shield-and-duplicates.md` | — |
| Structured triage | `POST /api/triage` | set `MASTRA_TRIAGE_MODEL=openai/gpt-4o-mini` |
| Judges | Studio Scorers | set `ASSISTANT_JUDGE_MODEL` (else `none`) |
| Staff memory | Studio Memory | `ASSISTANT_STAFF_HISTORY=true` + `MASTRA_DATABASE_URL` |
| Reopen postmortem | staff chat: ask "why did TKT-… come back?" | `ASSISTANT_STAFF_HISTORY=true` + `ASSISTANT_JUDGE_MODEL` |
| SLA policies & escalation | `docs/DEMO-sla.md` | `npm run db:migrate-sql && npm run db:push` |
| Run evals | `npm run eval` (agents) | seeded eval users |
| Replay Lab CI Gate (Studio `replay-lab` + PR check) | `docs/DEMO-replay-gate.md` | `npm run gate:diff -- --diff=<file>` else `npm run gate:replay -- --fixture` |
