# Replay Lab CI Gate

The Replay Lab's **GO / NO-GO** verdict for CI. Just like unit tests gate a code change, this gate
blocks a pull request that changes an agent's **instructions or model** when replaying the saved
conversations through the candidate agent says the change is a regression.

## What it does

1. **Collects a Replay Lab diff** - the same comparison `replay-diff.ts` produces in Studio:
   per thread, the candidate's graded checks (hallucination, grounding, tone, rules) vs the saved run.
2. **Applies the gate** (`evaluation/replay-gate.ts`, pure):
   - **GO** - improved, no regression, enough comparable evidence -> **PASS** (exit 0).
   - **NO-GO** - any regressed thread -> **BLOCKED** (exit 1).
   - **MIXED** - improved some, regressed some -> **BLOCKED** (exit 1); a human decides.
   - **NO-SIGNAL** - nothing comparable was replayed -> **BLOCKED** (exit 3); never a silent green.
3. **Prints a report**: markdown (for a PR comment / job summary) + a compact JSON report
   (`--out=replay-gate.json`, which the workflow reads to write the PR comment).

No ticket is read or written: the replay runs the **read-only** tools as the seeded eval account
(`replay-lab.ts`), exactly like the Studio spoke.

## Local use

```powershell
cd agents

# Grade an existing Replay Lab diff JSON - no model, no database
npm run gate:diff -- --diff=replay.json --out=replay-gate.json

# Offline corpus, replays the candidate against the real model
npm run gate:replay -- --fixture --model=openai/gpt-4o-mini

# Newest saved staff threads, a custom instruction addendum, a smoke subset
npm run gate:replay -- --addendum="Always cite the article title." --limit=8

# Help
npm run gate:replay -- --help
```

Flags: `--diff=FILE`, `--out=FILE`, `--fixture`, `--smoke`, `--agent=ticket-assistant|support-assistant`,
`--model=provider/model`, `--addendum=TEXT`, `--user=ID`, `--limit=1..20`,
`--allow=GO[,MIXED]` (default `GO`), `--max-regressed=N` (default 0), `--min-comparable=N` (default 1),
`--label=TEXT`.

Exit codes: `0` PASS, `1` BLOCKED, `3` NO-SIGNAL.

## CI wiring

`.github/workflows/replay-gate.yml` runs on pull requests that touch agent instructions/evaluation
(`agents/src/mastra/agents/**`, `evaluation/**`, `workflows/**`, ...), plus `workflow_dispatch`
to try a model/addendum by hand. It:

- type-checks the agents package and runs `tests/replay-gate.test.mjs` (no model, no database);
- runs the gate (`REPLAY_GATE_RESULT=...` in the log), writes the report to `replay-gate.json`;
- posts/updates a single PR comment (marked `<!-- replay-lab-gate -->`) with the verdict table;
- **fails the check** on any non-zero gate code.

**Secrets needed for a live replay:** `EVAL_APP_URL` (the app's eval harness), `MASTRA_DATABASE_URL`
(the `mastra` schema, where saved staff threads live) and a model key (`OPENROUTER_API_KEY` /
`OPENAI_API_KEY`). Without them the replay cannot collect a corpus and the gate answers
**NO-SIGNAL** (blocked) instead of pretending to pass - that is deliberate.

## Tuning the gate

The defaults are the strict Replay Lab rule: GO only, zero regressions allowed, at least one
comparable thread. A team that has reviewed a trade-off can pass `--allow=GO,MIXED` (and
`--max-regressed=N`) so a MIXED change still ships; the report always states the allow-list and
the regression bound it used.
