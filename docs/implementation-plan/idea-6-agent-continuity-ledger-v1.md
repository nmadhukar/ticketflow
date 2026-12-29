# Idea 6 — Agent Continuity Ledger (v1: staff / internal only)

> **Status:** implementation plan, nothing built yet.
> **Scope of v1:** a *staff-only, internal* structured case-file per ticket. **No customer-safe
> ledger** (no customer projection, no customer-assistant read) — that is v2.
>
> Design in one line: *every ticket event (create, status change, comment, reopen, SLA breach,
> reassignment) updates a small, grounded, structured "case file" stored in Mastra memory under
> `threadId = ticket:<id>`; the next staff member or the staff assistant reads it first instead
> of scrolling the whole thread, and every line cites a real history/comment id.*

---

## 1. What v1 is (and is not)

| In v1 | Not in v1 (v2+) |
|---|---|
| One ledger per ticket, **staff/internal** visibility | Customer-safe projection / customer assistant read |
| Incremental update on every ticket event (the event funnel `afterTicketUpdated` + comment + create) | Backfilling all old tickets (a lazy `rebuild` on first read is the v1 fallback) |
| Stored in Mastra memory: `ticket:<id>` thread, `resource = ticketflow-ledger` | Its own Postgres table (no migration in v1) |
| Deterministic `extract` + one Zod `update` LLM call + grounded/citation rule + secret shield | Summarising attachments; ordering across customers |
| Read path: (a) staff assistant `get_ticket_ledger` MCP tool, (b) staff ticket-detail "Case file" panel | Editing the ledger by hand |
| Reads are visibility-scoped through the app's own run (same as every other tool) | |

**Hard rule kept from the rest of the repo:** the ledger is *derived* state. It never replaces
comments/history; if the ledger is wrong, the history is the evidence. Same discipline as
"the agent is a driver, not a second source of truth".

---

## 2. Event → ledger: the realtime pipeline (with the 2s debounce)

```
ANY ticket event
  ├─ create      → runTicketCreatedHooks (after duplicate + auto-response + SLA) → scheduleLedgerUpdate(task.id)
  ├─ update      → updateTicket() → afterTicketUpdated(...)                     → scheduleLedgerUpdate(ticketId)
  ├─ comment     → addComment()  → notifyCommentAdded(id)                       → scheduleLedgerUpdate(id)
  ├─ reopen      → reopenTicket() → moveStatus → updateTicket → afterTicketUpdated → same funnel
  ├─ close       → closeTicket()  → moveStatus → updateTicket → afterTicketUpdated → same funnel
  └─ SLA breach  → sweepSla() → storage.updateTask + afterTicketUpdated          → same funnel
                  └─ escalation (escalateTicket) → afterTicketUpdated            → same funnel

scheduleLedgerUpdate(ticketId)          ← server/services/tickets/ledgerScheduler.ts  (DEBOUNCE, 2s)
   │  key = ticketId in a Map<string, {timer: NodeJS.Timeout, firstAt: number, dirty: bool}>
   │  • first event: set a 2000 ms timer (unref'd so Jest never hangs)
   │  • further events inside the window: reset the timer (debounce) — a burst = ONE run
   │  • hard cap firstAt + 10_000 ms: if the window keeps resetting, fire once at the cap
   │
   ▼  fireLedgerUpdate(ticketId)  →  POST {sidecar}/ledger  (fire-and-forget, never throws)
        │  opens an assistant run as a STAFF actor (see §7) and closes it after the call
        ▼
      Mastra workflow `ticket-ledger`  (agents/src/mastra/workflows/ticket-ledger-workflow.ts)
        step 1  read-ticket       deterministic  — ticket + comments + history (via app's own tools)
        step 2  extract-event     deterministic  — normalises the delta since the last ledger
        step 3  apply-ledger      LLM (Zod .strict()) — produces the next ledger object
        step 4  validate-ledger   deterministic  — grounding rule + secret shield + caps
        step 5  write-ledger      deterministic  — upsert `ticket:<id>` thread in Mastra memory
        ▼
      realtime broadcast  { type: "ticket_ledger_updated", ticketId, ts }  (staff recipients only)
        ▼
      • ticket-detail "Case file" panel refetches (TanStack Query invalidate)
      • next staff turn on this ticket preloads the ledger first
```

**Why 2s debounce + 10s cap:** a user who saves a form + adds a comment + changes assignee in a
burst produces **one** ledger run, not three. The cap stops a pathological stream (typing many
comments) from starving the update forever.

**Why no mutation of ticket state:** the ledger workflow only writes Mastra memory + broadcasts
a tiny ws message. It never writes `tasks`, comments or history.

---

## 3. Exact files

### 3.1 New files — agents sidecar (`agents/`)

| File | Responsibility | ~size |
|---|---|---|
| `agents/src/mastra/ledger/schema.ts` | Zod schemas (ledger, input, event). Single source of truth, `zod` (already a dep of `agents`, v4.6.7) | ~90 lines |
| `agents/src/mastra/ledger/rules.ts` | **Pure** functions: `emptyLedger`, `applyEventToLedger` (merge rule, caps, dedupe), `validateLedger` (grounding: every line cites an id), `ledgerPrompt` (the LLM prompt built from the delta). No model, no I/O — like `postmortem/rules.ts` | ~180 lines |
| `agents/src/mastra/ledger/store.ts` | Reads/writes the ledger via `@mastra/pg` `PostgresStore` (the existing `storage`/`PostgresStore` in `storage.ts`, `schemaName: 'mastra'`). Thread id `ticket:<id>`, resource `ticketflow-ledger`, message text = JSON ledger. `loadLedger`, `saveLedger`, `deleteLedger` | ~80 lines |
| `agents/src/mastra/ledger/route.ts` | Custom Mastra api route **`POST /ledger`** (bare path — same rule as `/triage` and `/postmortem`, see `postmortem/route.ts`). Input `{ ticketId: string }` (id or `TKT-…`). **404 when the feature switch is off** (`ASSISTANT_LEDGER_ENABLED !== "true"`). Calls the workflow via `mastra.getWorkflow('ticket-ledger')` or runs the steps directly. Returns `{ ok, ledger }` (bounded) — never ticket text | ~110 lines |
| `agents/src/mastra/workflows/ticket-ledger-workflow.ts` | `createWorkflow('ticket-ledger')` with the 5 steps from §2, each with `inputSchema`/`outputSchema` (Studio shows them). Registered in `agents/src/mastra/index.ts` alongside the other 3 workflows | ~220 lines |
| `agents/src/mastra/ledger/agent.ts` | (Optional small agent config used by `apply-ledger`: **no tools**, model = a cheap ledger model or the assistant model; `output` = `ledgerAgentOutput` Zod `.strict()`). Same "no tools on purpose" pattern as `triage/schema.ts` | ~40 lines |
| `agents/src/mastra/digest-tools.ts` (extend) | Add `readLedgerTools(requestContext)`: thin wrappers that call `get_ticket`, `get_ticket_history`, `list_tickets` through the **same MCP client** (`loadRunTools` in `mcp.ts`) the agents use — exactly like `listVisibleTicketPage`. So the workflow is authorised by the app, not by a bypass | +~40 lines |
| `agents/tests/ledger-rules.test.mjs` | Unit tests for the pure rules (no model/DB) — see §8 | ~200 lines |
| `agents/tests/ledger-route.test.mjs` | Route contract: 404 when off, 400 on bad input, refuses a non-run caller, returns the bounded ledger shape, calls the workflow | ~120 lines |
| `agents/scripts/ledger-demo.ts` | CLI demo: opens an eval staff run (same pattern as `digest-live.ts`), runs the `ticket-ledger` workflow for one ticket, prints ledger JSON | ~90 lines |

### 3.2 New files — app side (`server/`, `client/`)

| File | Responsibility | ~size |
|---|---|---|
| `server/services/tickets/ledgerScheduler.ts` | **The 2s debounce + 10s cap** (pure-ish, testable with injectable `now`/`setTimeout`/`fire`). Exports `scheduleLedgerUpdate(ticketId)`, `flushLedgerUpdates()` (tests), `cancelLedgerUpdates()` (shutdown). Unref'd timers. Holds an in-flight `Set` so the same ticket never runs two ledger jobs at once (a second event during a run marks `dirty` → re-run after) | ~110 lines |
| `server/services/tickets/ledgerClient.ts` | `requestLedgerUpdate(ticketId, env?)`: lazy-imports `assistantRuns()`, opens a run for the **ledger actor** (§7), `POST {agentUrl}/ledger` with the agent + MCP tokens, `AbortSignal.timeout(15_000)`, ends the run in `finally`. Never throws (logs error type only) | ~90 lines |
| `server/services/tickets/ledgerRead.ts` | `getTicketLedger(user, ticketId)`: access check first (`getTicket` — NOT_FOUND/FORBIDDEN), then sidecar `GET /ledger?ticketId=…` as that user inside one run (same pattern as `assistant/postmortem.ts`), returns `{ available: true, ledger } \| { available: false, unavailable }`. Also used by the MCP tool and the REST endpoint | ~90 lines |
| `server/__tests__/unit/ledgerScheduler.test.ts` | Debounce behaviour (see §8) | ~140 lines |
| `server/__tests__/unit/assistant/ledgerRead.test.ts` | Access check before sidecar call; "unavailable" instead of guessing; run opened/ended | ~90 lines |
| `server/__tests__/integration/ledger.test.ts` | Event → scheduled → (fake sidecar) → ws message; visibility: customer cannot read a ledger; no double-run on a burst | ~150 lines |
| `client/src/components/ticket-ledger-card.tsx` | The **"Case file"** panel: `openQuestions`, `triedAndFailed`, `currentHypothesis`, `nextBestStep`, timeline (each with the citation id). Collapsible; "Updated Ns ago" | ~140 lines |

### 3.3 Edited files (small, targeted)

| File | Change |
|---|---|
| `server/services/tickets/notifier.ts` | At the end of `afterTicketUpdated()`: `scheduleLedgerUpdate(ticketId)` (after the realtime broadcast — so the UI updates first). One line + import |
| `server/services/tickets/ticketService.ts` | In `addComment()` after `notifyCommentAdded(id)`: `scheduleLedgerUpdate(id)`. One line |
| `server/services/tickets/create.ts` | In `runTicketCreatedHooks()` after the re-read (`current`): `scheduleLedgerUpdate(current.id)` — the whole create is one burst, debounced with any update that follows |
| `server/index.ts` / `shutdown.ts` | `cancelLedgerUpdates()` on shutdown (alongside the other cleanup) |
| `server/mcp/appTools.ts` | New read-only MCP tool **`get_ticket_ledger`** (staff-only via tool policy) — calls `getTicketLedger(user, id)` |
| `server/assistant/toolPolicy.ts` | Add `get_ticket_ledger` to `ticket-assistant` reads only (not `SHARED_READS`) → tool count 24 → 25 |
| `server/assistant/mcpServer.ts` | Add `get_ticket_ledger` to `TICKET_REF_TOOLS` so a ticket number is accepted too |
| `server/routes/index.ts` | `GET /api/tasks/:id/ledger` (staff-only, `requireTaskAccess()`, returns `{ available, ledger }`) |
| `server/realtime/ws.ts` | New ws message helper `notifyStaffLedgerUpdated(ticketId)` → `notifyStaff("ticket_ledger_updated", { ticketId, ts, v: 1 })` (staff-only, already exists for departments) |
| `client/src/components/ticket-detail.tsx` | Render `<TicketLedgerCard ticketId={…} />` (staff roles only) |
| `client/src/hooks/useWebSocket.tsx` | Handle `ticket_ledger_updated` → `queryClient.invalidateQueries({ queryKey: ["/api/tasks", ticketId, "ledger"] })` (follow the existing `ticket_updated` case) |
| `agents/src/mastra/auth.ts` | (a) allow `POST /ledger` and `GET /ledger` for a **staff** run (`user.agentId === HISTORY_AGENT_ID`) — same rule as `/postmortem`; (b) add `ticket-ledger` to the workflow route allowlist (`isDigestWorkflowRoute`-style helper) so Studio/app can start it |
| `agents/src/mastra/index.ts` | Register `'ticket-ledger': ticketLedgerWorkflow` in `workflows` |
| `agents/src/mastra/server-config.ts` | Register the `/ledger` route (`registerLedgerRoutes(env)`) |
| `agents/src/mastra/config.ts` | `ledgerEnabled(env)` (`ASSISTANT_LEDGER_ENABLED === 'true'`), `ledgerModelId(env)` (defaults to the assistant model; optional `LEDGER_MODEL_ID`) |
| `agents/src/mastra/retention.ts` | Extend the sweep: also delete `ticket:<id>` ledger threads for tickets closed > `LEDGER_RETENTION_DAYS` (default 30) — **needs a tiny app lookup or a deletion list passed in**; v1 simplest: ledger threads follow the same retention days as staff history and are swept by age |
| `server/assistant/toolPolicy` test + `server/__tests__/unit/assistant/toolCounts.test.ts` + `server/__tests__/unit/mcp/toolsList.test.ts` | Update the pinned counts (24 → 25 staff tools) |
| `agents/tests/server-config.test.mjs` | Assert the new `/ledger` route + `ticket-ledger` workflow registration |
| `docs/mastra-features-recap.md`, new `docs/DEMO-ledger.md` | Recap row + demo script |

---

## 4. Zod schemas (`agents/src/mastra/ledger/schema.ts`)

```ts
import { z } from 'zod';

/** A citation: must point at a real history row or comment of THIS ticket. */
export const ledgerCitation = z.object({
  kind: z.enum(['comment', 'history']),
  id: z.number().int().positive(),
});

export const ledgerItem = z.object({
  text: z.string().trim().min(3).max(240),
  citation: ledgerCitation,
  at: z.string().datetime(),              // ISO time of the cited event
});

export const ledgerTimelineEntry = z.object({
  at: z.string().datetime(),
  actor: z.string().max(80).describe('Display name only, never an email or id'),
  what: z.string().trim().min(3).max(160),
  citation: ledgerCitation,
});

/** The persisted case file — ONE per ticket. */
export const ticketLedger = z
  .object({
    version: z.literal(1),
    ticketNumber: z.string().regex(/^TKT-\d{4}-\d+$/),
    ticketId: z.number().int().positive(),
    updatedAt: z.string().datetime(),
    /** Last history/comment id folded into the ledger; makes updates incremental + idempotent. */
    lastEventId: z.number().int().nonnegative(),
    /** One-line state of the case right now. */
    summary: z.string().trim().max(280),
    currentHypothesis: z.string().trim().max(240).nullable(),
    nextBestStep: z.string().trim().max(240).nullable(),
    openQuestions: z.array(ledgerItem).max(5),
    triedAndFailed: z.array(ledgerItem).max(8),
    timeline: z.array(ledgerTimelineEntry).max(12),   // newest last; oldest trimmed first
  })
  .strict();

export type TicketLedger = z.infer<typeof ticketLedger>;

/** What the app sends to POST /ledger. */
export const ledgerRequestInput = z
  .object({
    ticketId: z.union([z.number().int().positive(), z.string().regex(/^TKT-\d{4}-\d+$/)]),
  })
  .strict();

/** What the model returns for one update — NewLedger = the same shape, without the bookkeeping. */
export const ledgerUpdateOutput = z
  .object({
    summary: z.string().trim().max(280),
    currentHypothesis: z.string().trim().max(240).nullable(),
    nextBestStep: z.string().trim().max(240).nullable(),
    openQuestions: z.array(ledgerItem).max(5),
    triedAndFailed: z.array(ledgerItem).max(8),
    newTimeline: z.array(ledgerTimelineEntry).max(12),
  })
  .strict();
```

**Workflow input / output** (inside `ticket-ledger-workflow.ts`):

```ts
const ledgerWorkflowInput = z.object({
  ticketId: z.union([z.number().int().positive(), z.string().regex(/^TKT-\d{4}-\d+$/)]),
});
const ledgerWorkflowOutput = z.object({
  ticketId: z.number().int().positive(),
  ticketNumber: z.string(),
  changed: z.boolean(),         // false when the delta had nothing new (idempotent re-run)
  ledger: ticketLedger.nullable(),
});
```

**Freeze the contract:** once written, these shapes are the API between app, sidecar and tests. No
`optional` fields added later without a `version` bump.

---

## 5. Workflow steps (`ticket-ledger-workflow.ts`)

Each step has `id`, `description`, `inputSchema`, `outputSchema` — so Studio's Workflows page shows
them, same shape as `helpdesk-workflow.ts`.

### Step 1 — `read-ticket` (deterministic)
- **Input:** `ledgerWorkflowInput`
- **Does:** calls the app's own MCP tools through the run context (`digest-tools.ts` pattern, `requestContext`):
  - `get_ticket(id, includeComments: true)`
  - `get_ticket_history(id)`
- **Output:** `{ ticketId, ticketNumber, status, priority, assignee, comments: [{id, userId, content, createdAt, role}], history: [{id, action, field, oldValue, newValue, createdAt, userId}] }`
- **No model.** Fails loudly if the tool is unreachable (`readLedgerTools` returns `found: false` → throw, exactly like `collect-queue`).

### Step 2 — `extract-event` (deterministic, pure)
- **Input:** step 1 output
- **Does:** loads the current ledger (`store.loadLedger(ticketId)` — null if none), computes the **delta**:
  - the highest `task_history.id` and `task_comments.id`
  - only the rows with `id > lastEventId` (or *all* rows when no ledger exists yet = first build)
  - caps the delta to the newest 20 items (a huge backlog → the ledger is built from the recent window; the summary states "recent events only")
- **Output:** `{ ticketId, ticketNumber, existing: TicketLedger | null, delta: { comments[], history[] }, lastEventId }`
- **Pure** `buildDelta(existing, rows)` lives in `rules.ts` and is unit-tested.

### Step 3 — `apply-ledger` (the only LLM step)
- **Input:** step 2 output
- **Does:** one `ledgerAgent.generate(prompt, { output: ledgerUpdateOutput })` (no tools; same
  "schema is the tool" idea as `triage/schema.ts`).
  - prompt = the existing ledger JSON (or "no ledger yet") + the delta rows (id, at, actor role,
    what changed / comment text, clipped to 800 chars each) + the rule:
    *"Return the updated ledger. Every item must cite a comment/history id that appears in the
    input. Do not invent facts. If nothing new is worth recording, return the existing ledger
    unchanged."*
- **Output:** `ledgerUpdateOutput`
- **Errors:** a `.strict()` Zod failure = retry once (`route.ts` loop, like `triage/route.ts`), then give up → `changed: false`, ledger stays as it was (honest no-op; never a partial write).

### Step 4 — `validate-ledger` (deterministic, pure — the grounding gate)
- **Input:** step 3 output + step 2 context
- **Does** (`validateLedger` in `rules.ts`):
  1. every `citation.id` in `openQuestions`, `triedAndFailed`, `timeline` must exist in
     `delta.comments` ∪ `delta.history` ∪ the *existing* ledger's cited ids → else drop that item
     (do **not** fail the whole update; record `dropped: n`)
  2. run the existing **secret shield** text check (`checkAssistantText` from
     `agents/agents/contentGuard.ts`) over every string → any hit → drop the string, mark
     `redacted: true`
  3. caps: `openQuestions ≤ 5`, `triedAndFailed ≤ 8`, `timeline ≤ 12` (oldest dropped)
  4. final shape validated with `ticketLedger.strict()`
- **Output:** `{ ledger: TicketLedger, dropped: number, redacted: boolean, changed: boolean }`
- **Why this is the most important step:** it is the difference between "a summary" and a *trusted
  case file*. A model can only add a line it can cite; an uncited line silently disappears.

### Step 5 — `write-ledger` (deterministic)
- **Input:** step 4 output
- **Does:** `store.saveLedger(ledger)` → upsert in Mastra memory under `ticket:<id>`
  (`resource = ticketflow-ledger`; same `PostgresStore`, `schemaName: mastra`).
  - `changed === false` → no write, no broadcast.
  - `changed === true` → returns `{ ticketId, ticketNumber, changed, ledger }`.
- **Never** touches ticket tables / history / comments.

**Idempotency:** re-running for the same ticket with no new rows → step 2 delta is empty → step 3
is **skipped** (short-circuit: return `existing` unchanged) → `changed: false`. So a double
schedule or a retry writes nothing. The `lastEventId` field is the guard.

---

## 6. Where the hook goes — exact edits

### 6.1 `server/services/tickets/notifier.ts` (inside `afterTicketUpdated`, after the broadcast)

```ts
  // ... existing webhook + realtime broadcast ...
  if (reassigns) {
    const recipientsAfter = await recipientsNow(ticketId);
    await notifyTicket(ticketId, "updated", [...recipientsBefore, ...recipientsAfter]);
  } else {
    await notifyTicket(ticketId, "updated");
  }

  // Continuity Ledger: schedule one debounced update (2s) — the workflow reads the ticket back
  // itself; nothing here blocks the response or may throw.
  scheduleLedgerUpdate(ticketId);
}
```

### 6.2 `server/services/tickets/ticketService.ts`

- `addComment()` after `await notifyCommentAdded(id);`:
  `scheduleLedgerUpdate(id);`
- (`updateTicket`, `closeTicket`, `reopenTicket` already go through `afterTicketUpdated` → covered.)

### 6.3 `server/services/tickets/create.ts`

Inside `runTicketCreatedHooks`, after `current` is re-read and broadcast:

```ts
  scheduleLedgerUpdate(current.id);
```

> Note: a customer creating a ticket triggers one ledger run. That run is **staff-internal**, but
> the run itself reads the ticket **as the ledger actor** (§7) — not as the customer. This is the
> same pattern as `runStructuredTriage`, which opens a run as the ticket's creator for its
> agent-id check; here we deliberately choose the actor.

### 6.4 `server/services/tickets/ledgerScheduler.ts` — the 2s debounce (full shape)

```ts
/**
 * Debounced ledger updates: one ticket, one 2s window, one run.
 * A burst (save + comment + assignee within the window) is ONE ledger run; a stream that keeps
 * arriving fires anyway at the 10s cap so a ticket is never starved.
 */
export const LEDGER_DEBOUNCE_MS = 2000;
export const LEDGER_MAX_DELAY_MS = 10_000;

export interface LedgerSchedulerDeps {
  fire: (ticketId: number) => Promise<void>;   // default: ledgerClient.requestLedgerUpdate
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  now?: () => number;
  debounceMs?: number;     // tests pass 5
  maxDelayMs?: number;     // tests pass 20
}

export function createLedgerScheduler(deps: LedgerSchedulerDeps) {
  const pending = new Map<number, { timer: ReturnType<typeof setTimeout>; firstAt: number }>();
  const running = new Set<number>();
  const dirty = new Set<number>();

  async function run(ticketId: number) {
    if (running.has(ticketId)) { dirty.add(ticketId); return; }   // one run per ticket at a time
    running.add(ticketId);
    try { await deps.fire(ticketId); }
    catch { /* never throws to the caller */ }
    finally {
      running.delete(ticketId);
      if (dirty.delete(ticketId)) schedule(ticketId);             // an event arrived mid-run
    }
  }

  function schedule(ticketId: number) {
    const now = deps.now?.() ?? Date.now();
    const existing = pending.get(ticketId);
    if (existing) {
      // Debounce: reset the timer, but never past the max delay from the first event.
      (deps.clearTimeout ?? clearTimeout)(existing.timer);
      const due = Math.min(now + (deps.debounceMs ?? LEDGER_DEBOUNCE_MS), existing.firstAt + (deps.maxDelayMs ?? LEDGER_MAX_DELAY_MS));
      const timer = (deps.setTimeout ?? setTimeout)(() => { pending.delete(ticketId); void run(ticketId); }, Math.max(0, due - now));
      timer.unref?.();
      pending.set(ticketId, { timer, firstAt: existing.firstAt });
    } else {
      const timer = (deps.setTimeout ?? setTimeout)(() => { pending.delete(ticketId); void run(ticketId); }, deps.debounceMs ?? LEDGER_DEBOUNCE_MS);
      timer.unref?.();
      pending.set(ticketId, { timer, firstAt: now });
    }
  }

  function cancelAll() { for (const e of pending.values()) (deps.clearTimeout ?? clearTimeout)(e.timer); pending.clear(); }
  return { schedule, cancelAll };
}

// module-level singleton used by the hooks
const defaultScheduler = createLedgerScheduler({ fire: (id) => requestLedgerUpdate(id) });
export const scheduleLedgerUpdate = (ticketId: number) => defaultScheduler.schedule(ticketId);
export const cancelLedgerUpdates = () => defaultScheduler.cancelAll();
```

**Rules it enforces:**
1. **One run at a time per ticket** (`running` set) — a comment during a run sets `dirty`, reruns after.
2. **Debounce 2s** — burst → one run.
3. **Cap 10s** — a continuous stream still fires.
4. **Never throws into the request** — ledger failure can't break a ticket write.
5. **Unref'd timers** — Jest does not hang.
6. **Cancelled on shutdown.**

### 6.5 `server/services/tickets/ledgerClient.ts` — the actor and the call

```ts
export const LEDGER_ACTOR_USER_ID = process.env.ASSISTANT_LEDGER_ACTOR_USER_ID?.trim() || "ai-system";

export async function requestLedgerUpdate(ticketId: number, env = process.env, deps = {}): Promise<void> {
  if (!ledgerEnabledApp(env)) return;                 // ASSISTANT_ENABLED && ASSISTANT_LEDGER_ENABLED
  const runs = await (await import("../../assistant/runs")).assistantRuns();
  // The ledger is staff/internal: the run's subject is the configured ledger actor (a staff
  // account), never the customer who triggered the event.
  const run = runs.start(LEDGER_ACTOR_USER_ID, "ticket-assistant");
  try {
    const res = await (deps.fetch ?? fetch)(new URL("/ledger", agentUrl(env)), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${run.agentToken}`,
        "X-TicketFlow-MCP-Session": run.mcpToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ticketId }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
    });
    await res.body?.cancel();                          // we don't need the body
  } catch (error) {
    console.error(`ledger update failed [${error instanceof Error ? error.name : "error"}]`);  // error type only
  } finally {
    runs.end(run.runId);
  }
}
```

**Decision for v1 (call it out in review):** the ledger actor is the **existing AI system user**
(`ensureAiSystemUser()` already exists for SLA sweeps — `slaService.ts`), because the run registry
needs a real user whose role maps to `ticket-assistant` (agent/manager/admin). Reuse that user id;
fall back to an env override `ASSISTANT_LEDGER_ACTOR_USER_ID`. This must be a **staff** account;
the helper refuses to start a run as a customer (`agentForRole` check will reject a customer role →
log once, no ledger).

---

## 7. Read paths

### 7.1 Staff assistant tool: `get_ticket_ledger` (MCP)

`server/mcp/appTools.ts` — read-only, staff-only (toolPolicy), accepts ticket id or number
(`TICKET_REF_TOOLS`), calls `getTicketLedger(user, ticketId)`:
- **access first** through `getTicket(user, id)` (NOT_FOUND / FORBIDDEN), exactly like every other
  ticket tool — a customer calling it gets the same answer they'd get for any ticket they can't see.
- then `GET /ledger?ticketId=<id>` on the sidecar as this user inside one run (same bridge shape as
  `server/assistant/postmortem.ts`).
- returns `{ available: false, unavailable: "no ledger" }` when the sidecar is off / no ledger yet —
  **not** an empty "all clear" ledger.
- never returns ticket text beyond the ledger object.

**Why the preload matters:** `ticket-assistant` instructions already say "call `next_best_action` first".
Add: *"If `get_ticket_ledger` is available, read it before answering: `triedAndFailed` are fixes the
customer already declined — do not propose them again."* That one line is what makes the
"no repeated advice" benefit real.

### 7.2 REST for the UI: `GET /api/tasks/:id/ledger`

- `isAuthenticated`, `requireTaskAccess()`, staff roles only (customer → 403/404 like other staff reads).
- returns `{ available: boolean, ledger?: TicketLedger, unavailable?: string }`.
- `client/src/components/ticket-detail.tsx`: staff sees the **"Case file"** card
  (`ticket-ledger-card.tsx`): summary, hypothesis, next step, two lists with citation chips
  (`comment #12`, `history #40` → click jumps to it), timeline; a small "Updated 5s ago".

### 7.3 Studio

- **Workflows → `ticket-ledger` → Run** with `{ "ticketId": "TKT-2026-0151" }` (Studio's seeded eval
  account run — same as `duplicate-cluster-digest`): step-by-step inputs/outputs visible.
- **Memory → resource `ticketflow-ledger` → threads `ticket:<id>`**: the persisted ledger JSON.
- **Traces**: every ledger run is a trace; the LLM step shows tokens; `cost-span-processor` gives its cost.
- **Scorers** (optional): run the existing `grounded-in-tools` rule over the ledger prompt/answer.

---

## 8. Unit tests (what each proves)

### 8.1 `agents/tests/ledger-rules.test.mjs` (pure — no model, no DB; node:test)

- `buildDelta` with no existing ledger → delta = all rows (capped 20, newest kept)
- `buildDelta` with existing ledger → only rows with id > `lastEventId`; empty delta → `changed: false`
- `applyEventToLedger` merge: `triedAndFailed` items dedupe on `citation.id`; caps 5 / 8 / 12 (oldest timeline dropped first)
- `validateLedger` **grounding**: an item citing an id that is not in comments/history → dropped, `dropped: 1`, update still succeeds
- `validateLedger` **secret**: a string containing `password=…` / an API key / a card number → dropped, `redacted: true` (reuse `checkAssistantText`)
- `validateLedger` **caps**: 9 `triedAndFailed` items → 8 returned
- `ticketLedger.strict()` rejects an unknown field (a future "small improvement" can't silently add one)
- `ledgerWorkflowOutput` `changed` semantics: unchanged re-run → `changed: false`, ledger identical
- **idempotency**: running the same delta twice produces the same ledger (no duplicate timeline entries)

### 8.2 `agents/tests/ledger-route.test.mjs`

- feature switch off → `POST /ledger` answers **404** (like `/triage` without a model)
- bad body (`{ ticketId: "not-a-ticket" }`) → 400 with a validation message, no workflow call
- a customer run calling `/ledger` is refused (only `HISTORY_AGENT_ID` allowed — same test style as `auth.test.mjs`)
- a staff run gets `{ ok: true, ledger }`; response carries no comment text outside the ledger

### 8.3 `server/__tests__/unit/ledgerScheduler.test.ts`

- one `schedule` → `fire` called once after `debounceMs` (fake timers)
- **burst:** 5 schedules inside the window → `fire` called **once**
- **cap:** schedules every 1s for 15s → still fires at ~`maxDelayMs` (not 0, not never)
- **single-flight:** `fire` is pending when a new event arrives → `fire` runs again only after the first resolves
- `fire` rejects → the rejection is swallowed; the next event still schedules
- `cancelAll` → pending timers cleared, nothing fires
- timers are unref'd (a scheduler with a pending timer does not keep the process alive — assert `timer.hasRef() === false` in Node)

### 8.4 `server/__tests__/unit/assistant/ledgerRead.test.ts`

- a ticket the caller cannot see → **NOT_FOUND/FORBIDDEN raised before any sidecar fetch** (same test as `postmortem.test.ts`)
- sidecar 404 → `{ available: false, unavailable: "no ledger" }`, no throw
- sidecar 200 → the ledger returned; run opened with the caller and ended in `finally`
- a customer role → refused (staff-only route)

### 8.5 `server/__tests__/integration/ledger.test.ts` (needs the test DB + fake sidecar)

- `PATCH /api/tasks/:id` → after 2s (fake timers) the fake sidecar received **one** `POST /ledger`
- `addComment` + `PATCH` within the window → **one** call
- `GET /api/tasks/:id/ledger` as staff → ledger; as a customer who cannot see the ticket → 404
- SLA sweep triggering `afterTicketUpdated` → schedules a ledger update
- the ws stream got `ticket_ledger_updated` for staff recipients after a ledger write

### 8.6 Existing tests to update

- `server/__tests__/unit/assistant/toolCounts.test.ts` — staff 24 → **25** (with `get_ticket_ledger`);
  customer stays **14**
- `server/__tests__/unit/mcp/toolsList.test.ts` — tool list count + presence of `get_ticket_ledger`
- `agents/tests/server-config.test.mjs` — `/ledger` route + `ticket-ledger` workflow registered

**Run:** `cd agents; npm run check; npm test` · root: `npm run check`, `npm run lint`, `npm run test:unit`,
`npm run test:client`, `npm run test:integration`.

---

## 9. Demo in Mastra Studio (5 minutes)

**One-time setup**

```powershell
# .env (sidecar)
ASSISTANT_LEDGER_ENABLED=true
LEDGER_MODEL_ID=openai/gpt-4o-mini        # optional; defaults to the assistant model
# app
ASSISTANT_LEDGER_ENABLED=true
ASSISTANT_LEDGER_ACTOR_USER_ID=<ai system user id>   # optional; default = existing ai-system user
```

```powershell
docker compose -f docker-compose.yml -f docker-compose.studio.yml up -d agents-studio
# Studio → http://localhost:4111
```

**Story to show (in order):**

1. **Studio → Workflows** — see `ticket-ledger` listed beside `helpdesk-resolution`,
   `duplicate-cluster-digest`, `replay-lab`. Open it → the 5 steps are visible:
   `read-ticket → extract-event → apply-ledger → validate-ledger → write-ledger`.
2. **Studio → Workflows → `ticket-ledger` → Run** with `{ "ticketId": "TKT-2026-0151" }`.
   - Open the run's output: `changed: true`, the `ledger` JSON — `summary`, `currentHypothesis`,
     `nextBestAction`, `triedAndFailed[]` each with a `citation` (`comment #12` / `history #40`),
     `timeline[]`.
   - **The "sell" moment:** point at `validate-ledger`'s output — `dropped` and `redacted` fields.
     Say: *"the model may only add a line it can cite from the ticket's own history; anything
     uncited was dropped here."*
3. **Studio → Memory** — resource `ticketflow-ledger`, thread `ticket:2026-0151` holds **the same JSON**.
   Reload the page: it survives (it's Postgres, not in-process state).
4. **Studio → Traces** — the run's trace: the deterministic steps are instant; only `apply-ledger`
   has a model span (tokens + cost from `cost-span-processor`). Point out the **cost is per event,
   not per turn** — that's why the 2s debounce exists.
5. **Back in the app** — open the ticket → the **"Case file"** card on the ticket detail (staff only).
   Add a comment → within ~2s the card updates (a `ticket_ledger_updated` ws message invalidated the
   query). The card's citation chips jump to the cited comment/history row.
6. **Staff assistant ("Ask AI")** — ask *"what has been tried on this ticket?"* → the agent calls
   `get_ticket_ledger` and answers from `triedAndFailed` + `nextBestStep`, citing the same ids.
7. **Bonus (cheap, powerful):** **Replay Lab** — the ledger workflow's `apply-ledger` step can be
   replayed with a candidate model just like any other saved thread, and is covered by the same
   `replay-gate` decision (`GO / NO-GO / MIXED / NO-SIGNAL`) — so a prompt change to the ledger
   cannot silently regress it.

**One-liner for the demo close:**
> "Comments say *what happened*. The ledger says *what to do next* — and every line cites the
> comment it came from."

---

## 10. Risks / guardrails (say these — they show judgment)

| Risk | v1 answer |
|---|---|
| **Latency / loop** — a model call per event | 2s debounce + 10s cap + one-in-flight per ticket + unref'd timers; the request never waits (fire-and-forget); failure logs the error type only |
| **Token cost** | Only the small delta goes to the model, not the whole thread; `apply-ledger` uses a cheap `LEDGER_MODEL_ID`; the workflow returns early (`changed: false`) when the delta is empty; cost visible in Traces |
| **Hallucination** | `validate-ledger` grounding rule: every item must cite an existing comment/history id → uncited items dropped; strict `ticketLedger` schema; "no new facts → keep the ledger" in the prompt |
| **Secret leak** | the existing Secret Shield text check runs over every ledger string in `validate-ledger` (redact + mark) before write; the ledger is staff-internal anyway |
| **Visibility** | ledger thread lives in Mastra memory under the assistant DB role (`mastra` schema) — customer tables unreachable; the staff-only route plus `requireTaskAccess()`/`getTicket` gates every read; the scheduler fires as a staff actor, never as the customer |
| **Source-of-truth drift** | ledger is derived; it never replaces comments/history; history is the evidence. A wrong ledger is a UI inconvenience, not a data loss |
| **Data retention** | the ledger thread follows the same retention sweep as staff history (`LEDGER_RETENTION_DAYS`, default 30); closed tickets' ledgers are deleted on age |
| **Double writes** | `lastEventId` + `changed` flag + one-in-flight per ticket make a re-run a no-op |
| **Feature off** | `ASSISTANT_LEDGER_ENABLED=false` (default): route 404, scheduler no-ops, UI hides the card — the repo's standard "opt-in, off by default" posture |

---

## 11. Build order (small PRs, each shippable)

1. **PR 1 — agents core:** `ledger/schema.ts`, `ledger/rules.ts`, `ledger/store.ts`, `ledger/route.ts`,
   `workflows/ticket-ledger-workflow.ts`, `index.ts` + `server-config.ts` + `auth.ts` wiring,
   `tests/ledger-rules.test.mjs`, `tests/ledger-route.test.mjs`, `scripts/ledger-demo.ts`.
2. **PR 2 — app hook:** `ledgerScheduler.ts`, `ledgerClient.ts`, the notifier/ticketService/create
   one-liners, `unit/ledgerScheduler.test.ts`, `integration/ledger.test.ts`.
3. **PR 3 — read path:** `ledgerRead.ts`, `get_ticket_ledger` MCP tool + toolPolicy count (24→25),
   `GET /api/tasks/:id/ledger`, `TicketLedgerCard` + ticket-detail + ws invalidation,
   `unit/assistant/ledgerRead.test.ts`, tool-count test updates.
4. **PR 4 — docs/demo:** `docs/DEMO-ledger.md`, recap row, retention row, retention test.

**Definition of done for v1:** PR 1–3 green (`npm run check`, `npm run lint`, unit + integration +
agents suite), demo §9 runs end-to-end on a seeded ticket, the customer assistant cannot reach the
ledger (test-pinned), and the feature is off by default.
