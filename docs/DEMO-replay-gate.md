# DEMO — Replay Lab CI Gate (proof of execution)

**What this proves:** when someone changes an AI agent's **prompt, instructions or model**, the
change is replayed against real saved conversations **before** it ships; if the candidate agent
dropped a check (a hallucination, a wrong tool, a broken tone), the pull request is blocked. The
same before/after diff is visible in **Mastra Studio → Workflows → `replay-lab`**, so a manager can
read the "why" without reading code.

Normal software has unit tests; AI agents now have this.

Two ways to prove it, in order of preference:

- **A. In Mastra Studio** — run `replay-lab` with the change in the input form; open the step
  outputs; the manager reads **GO / MIXED / NO-GO**.
- **B. From the terminal / CI** — the gate rules are pure (no model, no database): show exit codes
  `0 / 1 / 3`, then the real `--fixture` replay.

Both sides use the same decision (`replay-diff.ts` `decisionOf`): the Studio verdict and the PR
verdict cannot disagree. The gate adds the CI parts — exit code, PR comment, merge-blocking check
(`replay-gate.ts`, `.github/workflows/replay-gate.yml`).

> **Honest note (like `DEMO-sla.md`):** the gate's **decision** and **CI check** are not a separate
> Studio screen — `replay-lab` in Studio shows the diff and verdict, the GitHub check enforces the
> same verdict. Nothing in this feature writes a ticket: the replay runs read-only tools as the
> seeded eval account.

---

## 0. Prerequisites (5 minutes, do once)

Studio + app + Postgres together (the compose file used by the other demos):

```powershell
cd C:\Users\Dsig\Desktop\ticketflow-main
docker compose -f docker-compose.yml -f docker-compose.studio.yml up -d --build agents-studio
```

- Open **http://localhost:4111** (local Studio: auth off, `MASTRA_STUDIO_NO_AUTH` / Studio token).
- `docker-compose.studio.yml` already sets `EVAL_RUNS_ENABLED=true` and `MASTRA_STUDIO_RUNS=true`
  on the app — the dev-only route (`server/assistant/evalRuns.ts`) the Replay Lab needs to open its
  **read-only** run (`POST /api/assistant/eval/run`). The sidecar never holds the MCP secret.
- Seed the eval accounts (and the `mastra` schema where saved staff threads live):

  ```powershell
  node scripts/db/seed-eval-users.mjs
  ```

- Set a model key in `.env` before `up` (`OPENROUTER_API_KEY` or `OPENAI_API_KEY`), and
  `ASSISTANT_STAFF_HISTORY=true` on the sidecar so `load-corpus` has saved threads to read.
  `ASSISTANT_JUDGE_MODEL` is optional: unset = the agent's own model; `none` = rules-only grading.
- Sanity check before you present (the workflow must be listed):

  ```powershell
  curl.exe -s http://127.0.0.1:4111/api/workflows | Select-String replay-lab
  ```

---

## A. In Mastra Studio (the screens to show)

### A1 — Workflows → `replay-lab` (the graph)

**Studio → Workflows → `replay-lab`**. Point at the four steps, top to bottom:

`load-corpus` → `replay-and-grade` → `diff-results` → `write-report`

Say: *"this is the experiment, step by step — which conversations were chosen, what the candidate
answered, how both sides were graded, the comparison, and the one-sentence verdict."*

### A2 — Run the baseline (no change)

Click **Run** with an empty candidate (leave `model` and `instructionAddendum` blank). The agent is
replayed against itself. Open the step outputs:

- `load-corpus` — the saved threads it chose (thread ids, the first prompt, tool names);
- `replay-and-grade` — saved vs candidate checks per thread (`hallucination`, `grounding`, `tone`,
  `rules`, each 1/0/null);
- `diff-results` — counts and `decision` (expect `NO-SIGNAL` when nothing moved);
- `write-report` — the sentence.

Say: *"the baseline is the agent as it is today. If nothing changed, the replay does not pretend to
have found an improvement — it answers NO-SIGNAL, not GO."*

### A3 — Run the change you are proposing (the manager's question)

Click **Run** and use the input form (generated from `inputSchema`):

```json
{ "limit": 5, "model": "openai/gpt-4o-mini" }
```

or a prompt/instruction change:

```json
{ "limit": 5, "instructionAddendum": "Always cite the article title and ticket number before any steps." }
```

The output is one block a manager reads:

- **`decision`** — `GO` / `MIXED` / `NO-GO` / `NO-SIGNAL`
- **`summary`** — `Replayed 5 saved conversation(s): 2 improved, 0 regressed, 3 unchanged.`
- `savedAvg -> candidateAvg` and `netChange`
- `topRegressions` / `topImprovements` — worst/best thread with the checks that moved
- `verdict` — `GO: … Safe to ship.` / `MIXED: … Ship only with a human review.` /
  `NO-GO: … Do not ship.`

### A4 — Open the receipts (trace + cost)

**Studio → Observability → Traces** → the newest `replay-lab` run → open it. Show the candidate
agent's tool calls, model call, tokens, cost and duration (the cost calculator is attached before
the sensitive-data filter). Say: *"same evidence the live agent produces — the replay is a real,
read-only run, not a mock."*

### A5 — Then the PR side (the enforcement)

Open a pull request that touches `agents/src/mastra/agents/**` (or `evaluation/**`, `workflows/**`).
The **Replay Lab CI Gate** check runs (`.github/workflows/replay-gate.yml`) and:

- runs the gate tests (no model, no database) — type-check + `replay-gate.test.mjs`;
- runs the gate and writes `replay-gate.json` (also in the job summary);
- updates **one** PR comment (marked `<!-- replay-lab-gate -->`) with the verdict table
  (thread id, outcome, saved passed, candidate passed, changes — never the answer text);
- **fails the check** on `NO-GO` / `MIXED` / `NO-SIGNAL` — the merge is blocked until the prompt
  is fixed or a human reviewed the trade-off.

Say: *"Studio shows the why; the pull request enforces it."*

### A6 — Talk-track for the four verdicts

| Verdict | What it means | What the manager should do |
|---|---|---|
| **GO** | improved, nothing regressed | ship |
| **MIXED** | improved some, regressed some | a human decides — review the regressions, or pass `--allow=GO,MIXED --max-regressed=1` for a reviewed trade-off |
| **NO-GO** | a thread got worse | do not ship — fix the prompt/model |
| **NO-SIGNAL** | nothing comparable was replayed | the gate is **not** green: configure the harness/threads/judge, or run the offline fixture |

---

## B. From the terminal (fast fallback / same proof, no clicking)

### B1 — The gate rules, offline (no model, no key, no database) — show this first

```powershell
cd agents
npx tsc --noEmit
node --experimental-strip-types --no-warnings --test tests/replay-gate.test.mjs
```

Expected: **all tests pass** (~18). They pin GO / NO-GO / MIXED / NO-SIGNAL, exit codes
`0 / 1 / 3`, the report text, the diff-file reader (including Windows BOM), and the CLI flags.

### B2 — Grade an existing Replay Lab diff (the CI path, no model)

The gate ships three committed sample diffs in `agents/tests/fixtures/replay-diff/`:
`go.json`, `mixed.json`, `empty.json`. Run them straight from the repo root (`cd agents` first):

```powershell
cd agents
npm run gate:diff -- --diff=tests/fixtures/replay-diff/go.json
Write-Output $LASTEXITCODE        # 0   -> "## Replay Lab CI Gate: GO" / "PASS - safe to ship."

npm run gate:diff -- --diff=tests/fixtures/replay-diff/mixed.json
Write-Output $LASTEXITCODE        # 1   -> "## Replay Lab CI Gate: MIXED" / "BLOCKED - do not ship."

npm run gate:diff -- --diff=tests/fixtures/replay-diff/empty.json
Write-Output $LASTEXITCODE        # 3   -> "## Replay Lab CI Gate: NO-SIGNAL"
```

**What the parser expects (`readDiffFile` in `replay-gate-cli.ts`):**

- `--diff=<path>` is the path to a JSON file (relative to the folder you run the script from, or
  absolute). Missing file -> `diff file not found: <path>` (exit 1). Invalid JSON -> `diff file is
  not valid JSON: <path>` (exit 1, a UTF-8 BOM is tolerated).
- The file may be either a plain `ReplayDiff` (the Replay Lab workflow's `write-report` output) or
  a gate report (top-level `{ gate, diff }`).
- **Required summary numbers:** `total`, `improved`, `regressed`, `savedAvg`, `candidateAvg`
  (all numbers). Optional: `unchanged` (defaults to 0), `netChange` (defaults to
  `candidateAvg - savedAvg`), `summary` (defaults to `""`).
- **`verdicts[]`** — the per-thread evidence the gate reads: each row must have `threadId` (string),
  `outcome` (string), `fixed[]`, `broke[]`, `savedPassed`, `candidatePassed`, `compared` (numbers).
  A row missing any of these is refused with `diff file verdicts[<index>] is not a ReplayVerdict`.
  A row counts as **comparable** when `compared > 0`; the gate needs at least one comparable row
  (`--min-comparable`, default 1).
- `topRegressions[]` / `topImprovements[]` are optional and only fill the report tables.
- The decision itself comes from `replay-diff.ts` `decisionOf` on `total/improved/regressed`:
  `GO` = improved > 0 and regressed = 0; `MIXED` = both; `NO-GO` = regressed > 0 only;
  `NO-SIGNAL` = `total` 0 or nothing moved. The gate adds: default allow-list is `GO` only,
  `--max-regressed=0`, `--min-comparable=1`. So a file with only summary numbers and an **empty**
  `verdicts[]` is NO-SIGNAL by design ("do not green a replay with no evidence").

To make your own fixture, copy one of the three committed files and change the numbers — the gate
rejects a hand-written row that is missing a field rather than silently answering NO-SIGNAL.

<details>
<summary>One-liner fixtures (no files to copy)</summary>

```powershell
cd agents
'{"total":1,"improved":1,"regressed":0,"unchanged":0,"savedAvg":3,"candidateAvg":4,"netChange":1,"summary":"GO","verdicts":[{"threadId":"t1","outcome":"improved","fixed":["tone"],"broke":[],"savedPassed":3,"candidatePassed":4,"compared":4}],"topRegressions":[],"topImprovements":[]}' | Set-Content -Encoding utf8 $env:TEMP\go.json
npm run gate:diff -- --diff=$env:TEMP\go.json          # exit 0
'{"total":2,"improved":1,"regressed":1,"unchanged":0,"savedAvg":3,"candidateAvg":3,"netChange":0,"summary":"MIXED","verdicts":[{"threadId":"t1","outcome":"improved","fixed":["tone"],"broke":[],"savedPassed":3,"candidatePassed":4,"compared":4},{"threadId":"t2","outcome":"regressed","fixed":[],"broke":["grounding"],"savedPassed":4,"candidatePassed":3,"compared":4}],"topRegressions":[],"topImprovements":[]}' | Set-Content -Encoding utf8 $env:TEMP\mixed.json
npm run gate:diff -- --diff=$env:TEMP\mixed.json       # exit 1
'{"total":0,"improved":0,"regressed":0,"unchanged":0,"savedAvg":0,"candidateAvg":0,"netChange":0,"summary":"none","verdicts":[]}' | Set-Content -Encoding utf8 $env:TEMP\empty.json
npm run gate:diff -- --diff=$env:TEMP\empty.json       # exit 3
```

</details>

### B3 — Live replay, bounded offline corpus (real candidate model, read-only tools)

```powershell
cd agents
npm run gate:replay -- --fixture --model=openai/gpt-4o-mini
# smoke subset (first 2 items):
npm run gate:replay -- --fixture --smoke --model=openai/gpt-4o-mini
```

Needs a model key and `EVAL_APP_URL` (or `STUDIO_APP_URL` → `http://app:5000` inside compose).
The offline corpus is `replay-gate-fixture.ts` (4 synthetic helpdesk conversations: invoice export,
SSO, duplicate charge, unknown ticket). Nothing is written; the candidate runs with the read-only
tools `loadRunTools` already filters.

### B4 — Live replay over the newest saved staff threads

```powershell
cd agents
npm run gate:replay -- --limit=8 --model=openai/gpt-4o-mini
```

By default the corpus is the newest saved threads across all users (`loadReplayCorpus`); pass
`--user=<id>` to scope to one account. Without saved threads the gate answers NO-SIGNAL — it does
not pretend to pass.

---

## C. Use it in CI

`.github/workflows/replay-gate.yml` runs on PRs that touch
`agents/src/mastra/agents/**`, `evaluation/**`, `workflows/**`, `postmortem/**`, `config.ts`,
`skills/**`, `server/assistant/**`, `nextBestAction.ts`, `provenSolutions*.ts`. It also has
`workflow_dispatch` inputs (`model`, `addendum`, `agent`, `limit`) to try a change by hand from
the Actions tab.

**Secrets for the live replay** (repo → Settings → Secrets and variables → Actions):

| Secret | Used for |
|---|---|
| `EVAL_APP_URL` | the app's eval harness (`/api/assistant/eval/run`) that opens the read-only run |
| `MASTRA_DATABASE_URL` | the `mastra` schema, where saved staff threads live |
| `OPENROUTER_API_KEY` / `OPENAI_API_KEY` | the candidate model and the judges |

Without them the job cannot collect a corpus and the gate answers **NO-SIGNAL (exit 3, blocked)** —
the check fails with `::error title=Replay Lab CI Gate::NO-SIGNAL`. That is deliberate: a missing
replay must never read as a pass.

Tuning (when a trade-off is reviewed): `--allow=GO,MIXED --max-regressed=1` (or `--min-comparable`).
The report always states the allow-list and the regression bound it used.

---

## D. Where things live

| Piece | File |
|---|---|
| Gate rules, exit codes, markdown + JSON report | `agents/src/mastra/evaluation/replay-gate.ts` |
| The CLI the CI step calls | `agents/src/mastra/evaluation/replay-gate-cli.ts` |
| Offline corpus (4 synthetic conversations) | `agents/src/mastra/evaluation/replay-gate-fixture.ts` |
| Tests (pure, no model/DB) | `agents/tests/replay-gate.test.mjs` |
| Sample diffs for `gate:diff` (GO / MIXED / NO-SIGNAL) | `agents/tests/fixtures/replay-diff/{go,mixed,empty}.json` |
| The Studio workflow a manager runs | `agents/src/mastra/workflows/replay-lab-workflow.ts` |
| The diff/verdict both sides share | `agents/src/mastra/evaluation/replay-diff.ts` |
| GitHub Actions check + PR comment | `.github/workflows/replay-gate.yml` |
| Short reference | `agents/README-replay-gate.md` |
