# Browser QA — run 13

The required check passed on the final checkout:

```sh
cd app && npx tsc -p . && npx vitest run && npm run e2e
```

- TypeScript: passed.
- Vitest: **73 files passed; 973 tests passed, 2 pre-existing skips** (975 total).
- Chromium Playwright: **50 passed, 0 failed, 0 skipped, 0 retries** in 18.1 seconds. `npm run e2e` builds the client and uses `e2e/playwright.config.ts` explicitly.

## Diagnosis and fixes

- Before the full rerun, an isolated API probe started `qa-handoff`, read `/api/graphs/debug`, and read the seed transcript from `/api/graphs/debug/nodes/seed/stream`. The transcript showed a successful `write seed.md` containing only `# Seed`, no `submit_output`, and ten exhausted attempts. The directive parser reads a single line: literal newlines split the fixture plan before `SUBMIT`. Fixture plans now keep directives on one line and the test model decodes escaped newlines in writes. The repeated probe showed accepted `submit_output` and a completed run. Added the explicit milestone, route, and join decisions required by the respective fixtures.
- The same API probe showed `propose_graph` rejecting `e2e-graph` because the actual Architect prompt says `graph named "…"`. The responder now uses that name, handles real proposal/control tools, and ends tool turns. Fixture settings use the registered model ref. Tests create real Architect conversations and persist titles in `meta.json`; browser and API setup no longer rely on invented run-state files or endpoints.
- A registered offline catalog provider exercises real refresh summaries, model listing and persistence; the browser never intercepts `/api/*` for catalogs. Run tests use isolated git lanes, local graph-level delivery, fake Podman, durable questions and real approval/answer/pause/restart APIs. Browser assertions follow current UI labels and active graphs, including newline insertion before sending, current Copilot status, and the mobile sidebar drawer.
- After the first submission check, scoped deletion assertions to the sidebar so an automatically opened graph cannot match twice. The folder-picker trace showed the initial Home browse overwriting typed input, so the test now waits for the initial listing and the intended folder before selecting the project. It then opens the second project’s graph and verifies the scoped goal in the header.
- **Product regression fixed:** React Flow 13 drops measured handle bounds if a controlled node is replaced without its measured dimensions. Traces showed edges present initially, then all gone while the nodes remained mounted after a rerender. `Canvas.tsx` now feeds dimension changes back into its controlled nodes. Browser assertions check edge counts, proposed edges, and live chosen/untaken routes. Also removed the obsolete E2E mode from the production server entry; deterministic wiring lives under `app/e2e/support`.

- **Product scheduler race fixed:** the second submission check stalled after two nodes completed because both wake pokes could arrive before the scheduler installed its sleep on a newer key. Reproduced by holding the third lane clone until the second worker completed and the old 100 ms timer elapsed. The scheduler now waits on the generation it read at the start of the pass; a wake signals that generation and advances it in one durable transaction. The new regression fails on the old implementation and passes with the fix. The E2E concurrency test was unchanged.

## Execution history

| Command or phase | Passed | Failed | Notes |
|---|---:|---:|---|
| Inherited explicit Playwright integration run | 21 | 29 | `integrate.md`; before final fixture initialization |
| Prior attempt: `npm run e2e` | 18 | 32 | Inherited `e2e-green.md` result |
| Prior attempt: Playwright `--grep 'New graph form'` | 0 | 1 | Proposal absent |
| Run 13 incoming output check: `npm run e2e` | 20 | 30 | Developer/user handoff |
| `npm run e2e -- --workers=4` | 24 | 26 | Core node/Architect fixes; fixture and UI failures remained |
| `npm run e2e -- --workers=5` | 37 | 13 | Live state, sidebar and fixture repairs |
| `npm run build` and `npm run e2e -- --workers=5` | 43 | 7 | Build passed; remaining UI assertions and edge regression |
| Playwright `approval-retry notifications proposal-diff sidebar.spec visual-extra visual-graph` | 6 | 2 | Deny selector and disappearing edges |
| Playwright `approval-retry visual-extra` | 0 | 2 | Wrong active graph for Retry; disappearing edges |
| Playwright `approval-retry visual-extra` after selector changes | 0 | 2 | Deny selection race; disappearing edges |
| TypeScript check during Canvas fix | — | — | Initial callback type was wrong for React Flow 13; corrected to `NodeChangeset` |
| `npx tsc -p .`, `npx vite build`, then Playwright `approval-retry visual-extra canvas` | 6 | 0 | Typecheck/build passed; controlled node dimensions fix verified |
| `npm run e2e` | 49 | 1 | Legacy banner selector matched twice |
| `npm run e2e` | 50 | 0 | All browser tests passed |
| First local required chain | 50 | 0 | Typecheck and full Vitest also passed |
| First submission check | 48 | 2 | Typecheck and full Vitest passed; duplicate delete locator and folder picker initialization race |
| Playwright `delete.spec projects.spec --repeat-each=5` | 10 | 0 | Both repaired specs, five independent executions each |
| Required chain after sidebar and picker repairs | 50 | 0 | Typecheck and Vitest (972 passed, 2 skipped) |
| Playwright `--repeat-each=3` | 150 | 0 | Three independent executions of every browser test, no retries |
| Second submission check | 49 | 1 | Typecheck and Vitest passed; exposed scheduler wake race in parallel-cap test |
| Vitest `run-lanes.test.ts -t 'refills both slots'` before fix | 0 | 1 | Deterministic reproduction; 10 tests filtered out |
| TypeScript check during scheduler regression setup | — | — | Adjusted test helper for ES2023 and bounded wait signature |
| Same focused Vitest after fix | 1 | 0 | 10 tests filtered out |
| Final required chain above | 50 | 0 | TypeScript and Vitest (973 passed, 2 skipped) also passed |
| Playwright `parallel.spec --repeat-each=12` | 12 | 0 | Independent executions; no retries |

All Playwright commands used `e2e/playwright.config.ts`; no browser tests were disabled or given retries. These results do not certify real Podman, authenticated provider calls, hosted GitHub PRs, visual inspection, packaging or CI execution.
