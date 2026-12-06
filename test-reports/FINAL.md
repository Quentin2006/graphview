# Final QA report — whole-graph-is-done (run 1)

## Current local QA — run 13

The required command `cd app && npx tsc -p . && npx vitest run && npm run e2e` exited 0. TypeScript passed; Vitest passed **973 tests across 73 files** with **2 existing skips**; the full Chromium suite passed **50/50, 0 failed, 0 skipped, 0 retries**. Submission checks exposed two browser synchronization issues (48/50) and then a scheduler lost wake (49/50). All were repaired and the required command was rerun. A targeted scheduler regression now passes, and the parallel browser test passed **12/12** independent executions after the fix. The E2E command builds the client and selects the Playwright config explicitly. Diagnosis and run-by-run totals are in [e2e-green.md](e2e-green.md).

This verifies the deterministic local suite, not a live provider, real Podman or GitHub integration, hosted CI run, manual visual sign-off, or deployment. The prior report below is preserved as historical evidence, not as the status of run 13.

## Historical QA — run 1

## Verdict: BLOCKED / FAIL — not ready

For that historical retest, the authoritative run was `test-reports/current.json` from `qa-retest`, not the older combined run or baseline. It ran `cd app && bash scripts/qa-run.sh all` at 2026-12-06 03:26:20Z and exited **1**. Do not describe this checkout as green. The workspace lacks required local dependencies; no installation or repairs were performed. The reporter also rejected fallback reports.

### Latest run: exact results

| Suite | Status | Evidence / totals |
|---|---|---|
| Typecheck | FAIL (could not execute) | `tsc: not found` |
| Coverage / Vitest | Harness error | Vitest could not load `vitest/config` and `@vitejs/plugin-react`; **no test results or coverage totals** |
| Build | FAIL (could not execute) | `tsc: not found` |
| Chromium | Harness error | `@playwright/test` missing; **0 E2E results** |
| Reporting | FAIL | Empty fallback reports rejected: Vitest summary and Playwright stats missing |
| Overall | FAIL | 5 reported failure records; exit 1; `confirmedIssuesRemain: true`; `backlogChanges: []` |

This run establishes no current pass count and no current coverage percentage. Treating missing tests as zero failures or a pass would be misleading.

## Historical evidence (not current green evidence)

The earlier `qa-combined` run is useful diagnostic evidence, but it is from a different checkout/environment and cannot override the failed fresh run. It reported official `qa-run.sh all`: **10/50 Chromium passed, 40 failed, 0 skipped**, typecheck/build failed on `scripts/qa-live.ts(94,21)` TS2322 (`4` not assignable to `5`), and the QA report could not parse Vitest JSON. Direct Vitest separately passed **885, 0 failed, 2 skipped / 887 total across 65 files**; coverage was statements **72.23%**, branches **63.54%**, functions **60.27%**, lines **77.99%**. These are historical diagnostics, not results of the latest run.

With a Vite-only UI build, three diagnostic Chromium runs passed 22, 21, and 21 of 50 (failed 28, 29, 29); one visual-extra test was intermittent. Those runs do not repair the official result. The older baseline (`baseline.md`) reported 61 files, **864 passed + 2 skipped / 866 total**, with typecheck/build passing. That baseline is stale relative to the subsequent combined run and latest dependency-blocked retest. No comparable baseline coverage percentages were supplied, so a coverage delta cannot honestly be calculated. **Coverage delta: not measurable from current run** (current coverage never executed); historical percentages above are reported without claiming improvement/regression.

## Bug and backlog status

No fixes were made or verified in the latest run. The supplied backlog has **25 confirmed issues** and **3 separately classified blocked items**; its retest record says FAIL and `verifiedChanges: []`. The backlog itself records the older combined-tree findings, not proof each is reproduced in this fresh workspace. Important still-open documented issues include:

- `APP-MODELS-REFRESH-ENDPOINT-MISSING`: server `POST /api/models/refresh` absent (404); client-side `refreshModels()` cache reload is not a server refresh feature.
- `HARN-TYPECHECK-QA-LIVE-TS2322`, `HARN-QA-REPORT-VITEST-SCHEMA`, `HARN-QA-RUN-VITEST-OUTPUT-PATH`, `HARN-QA-REPORT-GATED-SKIPS-FAIL`, and `HARN-E2E-RUN-E2E-WITHOUT-BUILD` (see exact backlog IDs; no changes verified).
- E2E fixture model unavailable, fixture not a git repository, test flags ignored in production, seed layout/title, catalog route interference, proposal seed path, stale canvas/chat selectors; plus nightly workflow action SHAs/config/smoke/Podman flag and package workflow lint/pinning issues.
- `FLAKY-VISUAL-EXTRA-ROUTE-LABELS`, `VIS-GRAPH-08-14-NOT-CAPTURED`, and `VIS-APP-02-07-NEAR-DUPLICATES` remain visual/flakiness concerns in the combined evidence.

There are **0 repaired bugs verified in this node**. Do not infer a newly verified issue-fix delta from an empty `backlogChanges` array; it means no changes were verified.

## Visual review evidence: 22 requested screens

The supplied visual reports cover all 22 screen slots, but do **not** constitute a completed visual inspection:

- **01–07 (app):** historical capture run says 2 visual tests passed and seven PNGs were generated. Images could not be viewed; DOM assertions only. 02 is not an independently activated Finished state; 07 does not assert refreshed model result content. Pixel diagnostics in the older combined report found near-duplicates (01/02: 425 differing pixels in a 94×12 region; 04/07: 267 in 259×33). These are evidence of capture-state weakness, not human visual approval.
- **08–14 (graph):** scenario stalled with Architect Send disabled; no target captures produced. All seven are **unviewed / not captured**.
- **15–22 (extra):** scenario failed loading its seeded graph (404) before screenshots; no target captures produced. All eight are **unviewed / not captured**.

Thus **0/22 screens received a full image-by-eye visual review**; seven historical images were generated but not visually inspected, and fifteen were not produced in the visual-review workspace. No claim of visual readiness is warranted.

## Live checks and environment limits

- Public models.dev catalog: historical `live-models.md` reports HTTP 200 and 327 providers. This is a public catalog fetch only, not a provider-authenticated model call.
- Signed-in provider flow: **BLOCKED / NOT RUN**: `GV_QA_LIVE_CONFIG_DIR` absent. No personal credentials were used. No create/run/edit/delete live graph action was exercised. The documented isolated-config preconditions are in `docs/live-testing.md`.
- Podman: current QA workspace latest run says dependencies absent and cannot attest Podman. Historical `live-podman.md` from a separate upstream container reports rootless Podman **22/22 passed**, including two gated integration cases; it was not re-verified here. Combined run environment lacked Podman; do not attribute that separate result to this workspace.
- Node 24 matrix leg: not executed locally in the historical combined environment (Node 22 only). No actual GitHub Actions run is evidenced.

## Commands and CI state

Latest command: `cd app && bash scripts/qa-run.sh all` — **exit 1**; dependencies missing and reporter schema validation failed. The earlier combined diagnostics included `npm ci`, `npx playwright install --with-deps chromium`, `npx vitest run --coverage --reporter=json --outputFile=…`, `npx vite build`, `QA_OUTPUT_DIR=/tmp/qa-all bash scripts/qa-run.sh all`, and `qa-run.sh chromium`/`visual`; see `combined.md` for their exact historical outcomes. They must be rerun on a provisioned clean checkout after fixes.

Workflow status is **planned/static analysis only, not CI-green**. Historical actionlint/shellcheck was clean for `ci.yml` and `nightly.yml` (package workflow had SC2034), but the documented local checks predict blockers: compile/build, coverage reporter and gated skips, Chromium build/setup and E2E failures; nightly invalid action SHAs, missing Playwright config, zero `@smoke` matches and unused Podman flag; package workflow build and unpinned action refs. No push or GitHub Actions execution took place. A lint-clean workflow is not a passing workflow.

## Verified package is not deployment

`docs/package-validation.md` describes a **planned/reusable package-verification workflow** that builds and smoke-tests a staged tarball, uploads a workflow artifact, and explains local validation. This report has no evidence that this workflow ran or that an artifact was produced. Even a successful package smoke would prove only that the packaged process starts and serves its root URL; it is **not a deployment, release, production rollout, provider integration, or end-to-end operational approval**. No deployment occurred or is claimed.

## Readiness decision

Not ready. Required next evidence: provision dependencies with the documented clean install; repair and rerun the deterministic QA/report pipeline until typecheck, build, unit/coverage, and E2E gates are genuinely green; resolve or explicitly scope known issues; capture and inspect all 22 requested screens; run isolated live checks only when their prerequisites are provided; and obtain an actual green CI run. Preserve credentials and generated artifacts outside the report; none are included here.

## Merged latest main — integration retest

Latest main was merged into this checkout. The `SettingsView` test fixture now provides `modelsRefreshedAt: null`; typecheck passes. Fresh validation: **972 passed, 2 skipped / 974 total across 73 Vitest files**; TypeScript and production build pass. The focused run-loops/run-resume suites passed **5/5 consecutive runs** (13 tests each).

E2E remains **FAIL / not green**: explicit `npx playwright test --config=e2e/playwright.config.ts` ran 50 tests with **21 passed, 29 failed, 0 skipped** before the final fixture git-initialization adjustment; there was no post-adjustment full rerun. Failure causes include unavailable Podman for container-dependent cases and E2E fixture/catalog/UI mismatches. `npm run e2e` also has config autodiscovery interference from the colocated Vitest/Vite config. Build emitted nonfatal bundle-size and module-directive warnings. Exact commands and limitations are recorded in `test-reports/integrate.md`.
