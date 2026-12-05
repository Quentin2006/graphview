# FINAL Test Report — graph "whole-graph-is-done" (run 1)

Aggregated from `test-reports/docs-consistency.md`, `test-reports/typecheck-build.md`,
`test-reports/client-tests.md`, `test-reports/server-tests.md`,
`test-reports/engine-tests.md`, plus the join verification in `test-reports/merge-join.md`.
No code was edited by this aggregation node; only this file was written.

---

## docs-consistency (Docs consistency audit)

Not a test suite — an audit. Totals: N/A (no tests).

- Verdict per audited file:
  - `README.md`: **STALE** — 17 stale references found (quoted verbatim below).
  - `docs/node-kinds.md`: consistent.
  - `app/skills/graphview-architect/SKILL.md`: consistent.
  - `app/src/server/engine/prompt.ts`: consistent.
- Failures (stale README references, quoted verbatim):

1. **Line 10** — `- **Node kinds.** A graph node is an \`agent\` (default), \`command\`, \`condition\`, \`join\`, or \`milestone\`:` — lists a `command` kind; kinds are now only agent/condition/join/milestone.
2. **Line 12** — `- **Command** runs a shell command with \`bash\` in its workspace, with no LLM; it may declare no outputs, and a non-zero exit fails it (unless it feeds a condition, in which case the condition routes on the result). Optional \`timeoutSec\` (1..3600, default 600).` — the entire Command-node bullet, plus the removed `timeoutSec` field.
3. **Line 13** — `- **Condition** routes the graph on its one parent's result: a command's exit code or a regex over its stdout+stderr, or a route name chosen by an agent parent in \`submit_output\`. It runs no LLM and no shell, completes immediately, and has no conversation or outputs ...` — stale: a condition is now an **agent** that runs a conversation and calls `submit_route(route, reason)` itself.
4. **Line 15** — `- **Milestone** is the graph PR: it reviews the graph's commits and merges \`gv/<graph>/main\` into the branch HEAD pointed to at first run, only after your approval. It has no shell.` — the "only after your approval" phrasing ties to the removed `milestone.approve` field.
5. **Line 16** — `- **Auto-retry:** \`maxAttempts\` (1..5, default 5 on agent/join, 1 on command) retries a failed check ...; command nodes simply re-run. Conditions and milestones cannot set it.` — stale: `maxAttempts` is a removed field.
6. **Line 18** — `Independent nodes run in parallel, capped at 2 by default (\`parallelCap\` per graph).` — stale: `parallelCap` is a removed field.
7. **Line 20** — `- **Conditions and route edges.** A \`condition\` has exactly one parent (an \`agent\` or \`command\`) and declares at least two routes. For a **command** parent, each non-default route specifies \`exitCodes\` (e.g. \`[0]\`) and/or \`match\` (a JS regex over stdout+stderr); ... Graphs stay acyclic: **no loops through route edges**.` — several stale fragments in one line (command parents, `exitCodes`/`match`, command routing, agent route-picking, acyclic claim).
8. **Lines 22–30** — the JSON example `{ "name": "pass", "description": "tests exited 0", "exitCodes": [0] }` and the comment `// edges: { "from": "check", "to": "docs", "route": "pass" }` — stale: uses removed `exitCodes` and command-style routing.
9. **Line 34** — `- **Milestones and review.** ... The old \`scope\` option is ignored; \`approve: false\` still requires approval.` — stale fragments: per-node PR/reviewer loop, removed `milestone.scope` / `milestone.approve` fields.
10. **Line 38** — `... "attempt N of M" when configured;` — stale: attempt budgets are no longer per-node configurable.
11. **Line 39** — `... and the node's PR with review rounds. ... Conditions and skipped nodes have no conversation stream.` — stale: `reviewRounds`/reviewer removed, per-node PRs removed, conditions now **have** conversations.
12. **Line 43** — `... a **Containers & review** tab (Podman status/setup commands, PR backend, review rounds, reviewer model).` — stale: `reviewRounds` and `reviewModel` are removed settings.
13. **Line 48** — `Now every agent, command and join node runs by default in its own rootless **Podman** container ... and finishes through a commit → PR → reviewer → merge loop.` — stale: `command` node kind removed, per-node PR/reviewer loop removed.
14. **Line 56** — `**Branches, per-node PRs and review.** ... runs a reviewer: a fresh conversation in the same container that calls \`submit_review\`. Requested changes are sent back to the node agent for another round (up to \`reviewRounds\`, default 3); ... Command nodes commit and merge without review; \`review: false\` skips review on trivial agent nodes.` — all stale fragments removed under the new model.
15. **Line 60** — `... and PR details (base/head, GitHub link, state and review rounds).` — stale: "review rounds" references the removed `reviewRounds` setting.
16. **Line 66** — `By default nodes do not share a working tree: ... each node gets a commit, PR and reviewer before its changes are merged into the lane's target branch.` — stale: per-node PRs and reviewers removed.
17. **Line 115** — `5. Review the per-node PRs in the node panels, then approve the graph-PR milestone when you are ready to merge into your base branch.` — stale: per-node PRs no longer exist.

- Typecheck/build: N/A for this audit node (it changed no code and ran no build).

---

## typecheck-build (Typecheck & Build)

Not a test suite — a typecheck/build verification.

- Typecheck (`npm run typecheck`, `tsc -p .`): **PASSED**, exit 0, no error output. No failures to quote.
- Build (`npm run build`, `tsc -p . && vite build`): **PASSED**, exit 0, vite v8.3.8 built 88 modules.
  - `dist/index.html` — 2.86 kB (gzip 1.07 kB)
  - `dist/assets/index-c1n_Q8SN.css` — 89.61 kB (gzip 15.69 kB)
  - `dist/assets/index-BSNREVdQ.js` — 719.58 kB (gzip 229.89 kB)
- Non-blocking warnings (chunk >500 kB; `use no memo` directive note from `react-compiler-runtime`) — no failures.
- Last line of build output, verbatim:

```
✓ built in 218ms
```

- Typecheck/build succeeded: YES (both exit 0).

---

## client-tests (Client & Shared Unit Tests)

Command: `cd app && npx vitest run src/client src/shared` (Vitest v5.1.2; `npm install` first, no code changes).

- Test files: 20 passed (20 total) — src/client (16 files), src/shared (4 files)
- Tests: 376 passed, 0 failed, 0 skipped
- Failed tests: none — nothing to quote.
- Duration: 709ms

---

## server-tests (Server Tests)

Command: `cd app && npx vitest run src/server --exclude 'src/server/engine/**'` (exit 0; engine tests excluded, none appeared).

- Test files: 14 passed (14 total)
- Tests: 238 passed, 0 failed, 0 skipped
- Failed tests: none — nothing to quote.
- Duration: 6.84s
- Informational (not failures), verbatim stderr from intentional negative-case tests:
  `run view failed for graph "add-dark-mode": Cannot read properties of undefined (reading 'runView')`,
  `run view failed for graph "recipe-app-v1": ...`, plus settings/skill validation warnings and `ExperimentalWarning: SQLite` (informational only).

---

## engine-tests (Engine Tests)

Command: `cd app && npx vitest run src/server/engine` (Vitest; `npm install` first, no code changes).

- Test files: 27 passed (27 total) — all 26 required + 1 extra (`architect-control.test.ts`)
- Tests: 252 total — 250 passed, 0 failed, 2 skipped
- Failed tests: none — nothing to quote.
- Duration: 36.23s
- Skipped tests (exact names, verbatim): both in `podman.test.ts` (gated integration suite, `describe.skip` when `GV_PODMAN_TESTS=1` unset or Podman unavailable):
  1. "two lane containers serve port 3000 simultaneously and are reachable through fresh host ports"
  2. "background processes are gone after the container is removed"
- `run-all-kinds.test.ts` completed normally (3266 ms) — no timeout, no retry needed.

---

## Full suite (join verification, from test-reports/merge-join.md)

- Command: `cd app && npm test` (vitest run) — exit 0.
- Test files: 61 passed (61 total)
- Tests: 866 total — 864 passed, 2 skipped (the gated Podman integration cases), 0 failed
- Duration: 37.71s
- Consistent with branch sums: 376 + 238 + 252 = 866.

---

## Typecheck/Build status (whole graph)

Typecheck: PASSED (exit 0). Build: PASSED (exit 0). No code changes were made at any node.

---

## Verdict

All suites: 0 failed. Client 376/376 passed, Server 238/238 passed, Engine 250/252 passed with 2 intentional skips, typecheck and build both succeeded.

ALL PASS