# Failure Triage — graph "whole-graph-is-done" (run 1)

Source: `test-reports/FINAL.md`. Every suite named in FINAL.md was re-run in this node's clone (`app/`, `npm install` first, no code changes). **No code was changed.**

---

## Re-run results vs FINAL.md

| Suite | Command | Re-run result | FINAL.md claim |
|---|---|---|---|
| Client & shared | `cd app && npx vitest run src/client src/shared` | 20 files, **376 passed, 0 failed** (726 ms) | 376/376 — matches |
| Server | `cd app && npx vitest run src/server --exclude 'src/server/engine/**'` | 14 files, **238 passed, 0 failed** (7.18 s) | 238/238 — matches |
| Engine | `cd app && npx vitest run src/server/engine` | 27 files, **250 passed, 0 failed, 2 skipped** (34.51 s) | 250/252 + 2 skipped — matches |
| Full suite (join) | `cd app && npm test` | 61 files, **864 passed, 0 failed, 2 skipped** (34.36 s) | 866 total, 864 passed + 2 skipped — matches |
| Typecheck | `cd app && npm run typecheck` (`tsc -p .`) | exit 0, no errors | PASSED — matches |

**There are no failing test suites.** FINAL.md lists none, and every re-run confirms 0 failed tests across all four vitest commands plus typecheck.

### Non-failure signals (informational, quoted verbatim from the re-runs)

These are intentional negative-case tests and gated suites, not failures — no fix needed:

- Engine skipped tests (both in `src/server/engine/podman.test.ts`, gated by `GV_PODMAN_TESTS=1` / Podman availability):
  1. `"two lane containers serve port 3000 simultaneously and are reachable through fresh host ports"`
  2. `"background processes are gone after the container is removed"`
- Server stderr from negative-case tests (informational only): `run view failed for graph "add-dark-mode": Cannot read properties of undefined (reading 'runView')`, `run view failed for graph "recipe-app-v1": ...`, plus settings/skill validation warnings and `ExperimentalWarning: SQLite`.

---

## The real failure: docs inconsistency (README.md STALE)

FINAL.md's docs-consistency audit reports `README.md`: **STALE** — 17 stale references — while the final verdict line says "ALL PASS" with no mention of the audit. That contradiction is the only failure item in the graph. There is no test suite to re-run for it; the "re-run" is the audit itself (re-read `README.md` against `docs/node-kinds.md`, `app/skills/graphview-architect/SKILL.md`, `app/src/server/engine/prompt.ts` — all three consistent per the audit).

### Failing items: 17 stale README references (from `test-reports/docs-consistency.md`, verbatim in FINAL.md)

1. Line 10 — node kinds list includes `command` (removed).
2. Line 12 — entire Command-node bullet + `timeoutSec` field.
3. Line 13 — Condition bullet: condition is now an **agent** conversation that calls `submit_route(route, reason)` itself; no "no LLM / no shell" claim.
4. Line 15 — Milestone "only after your approval" ties to removed `milestone.approve`.
5. Line 16 — `maxAttempts` per-node budget (removed field).
6. Line 18 — `parallelCap` per graph (removed field).
7. Line 20 — command parents, `exitCodes`/`match`, command-style routing, agent route-picking, acyclic claim.
8. Lines 22–30 — JSON example `{ "name": "pass", "description": "tests exited 0", "exitCodes": [0] }` and comment `// edges: { "from": "check", "to": "docs", "route": "pass" }` — removed `exitCodes` / command-style routing.
9. Line 34 — `milestone.scope` / `milestone.approve` fragments and per-node PR/reviewer loop.
10. Line 38 — `"attempt N of M" when configured` (no longer per-node configurable).
11. Line 39 — `reviewRounds`/reviewer removed, per-node PRs removed, conditions now **have** conversations.
12. Line 43 — `reviewRounds` and `reviewModel` removed settings in "Containers & review" tab description.
13. Line 48 — `command` node kind removed, per-node PR/reviewer loop removed.
14. Line 56 — reviewer conversations, `reviewRounds`, command commits-without-review, `review: false` — all removed under the new model.
15. Line 60 — container panel "review rounds" references removed `reviewRounds`.
16. Line 66 — per-node commits/PRs/reviewers removed.
17. Line 115 — "Review the per-node PRs in the node panels" — per-node PRs no longer exist.

### Exact commands to re-run each failing item

No vitest command exists for these items (the audit ran no tests). To reproduce each stale reference, inspect the quoted line in README.md:

```
cd <workspace> && sed -n '<line>_<line>p' README.md
```

(e.g. `sed -n '10,16p' README.md`, `sed -n '22,30p' README.md`, `sed -n '48,66p' README.md`, `sed -n '115p' README.md`). Cross-check against the audit's other source files, all consistent per `test-reports/docs-consistency.md`: `docs/node-kinds.md`, `app/skills/graphview-architect/SKILL.md`, `app/src/server/engine/prompt.ts`.

---

## What a fixer would need to change

A fixer (docs node) would need to:

1. **Rewrite `README.md`** to match the target model in `docs/node-kinds.md` (which is consistent with `SKILL.md` and `prompt.ts`):
   - Node kinds are now only `agent`, `condition`, `join`, `milestone` — delete every `command` reference (kinds list, Command bullet, command routing, command parent rules).
   - Remove all removed fields: `command`, `timeoutSec`, `exitCodes`, `match`, `review`, `maxAttempts`, `parallelCap`, `milestone.approve`, `milestone.scope` (and `reviewRounds`/`reviewModel` settings). Attempt limits (`maxAttempts`) and parallelism (`parallelCap`) now live only in **global Run settings**, not graph/node fields.
   - Rewrite the Condition description: a condition is an **agent** that runs a conversation and finishes with `submit_route(route, reason)`; routes come from `condition.routes` (2+ required, `default` optional); edges leaving a condition carry `"route"`.
   - Replace the JSON example with the schema's actual condition spec (`routes: [{ name, description }]`, `default`).
   - Describe the single graph PR model: milestone reviews the full `gv/<graph>/main` diff, submits `approve`/`changes` verdict via `submit_output([], summary, verdict)`; the engine opens/updates the single graph PR; merge approval lives in the global `mergeNeedsApproval` Run setting. No per-node PRs, no reviewer conversations, no review rounds.
   - Update "Containers & review" tab, container panel, and "Branches, per-node PRs and review" sections to drop review rounds/reviewer/per-node PR language; keep fork/pick-one join and milestone gating language.
   - Fix the quick-start step 5 (line 115): no per-node PRs to review; review the milestone conversation/verdict instead.
2. **Fix the verdict contradiction**: `test-reports/FINAL.md` says "ALL PASS" despite README.md being STALE. The final verdict should either acknowledge the docs staleness (e.g. "ALL PASS except docs") or, after the README fix, re-run the audit and update FINAL.md accordingly.

No code changes are needed for this failure — typecheck/build/tests all pass; the fix is documentation-only (`README.md` rewrite) plus a verdict/report update.
