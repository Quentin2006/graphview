# Testing Matrix — graph "whole-graph-is-done"

This matrix distinguishes older measured evidence from the latest authoritative retest. The latest fresh run (`test-reports/current.json`, node `qa-retest`, run 1) is **FAIL/BLOCKED**, command `cd app && bash scripts/qa-run.sh all`, exit 1. Dependencies `tsc`, Vitest/Vite plugin packages, and `@playwright/test` were missing; reporter validation also failed. There are no test totals or coverage measurements from that run. It is not acceptable to infer green from an older baseline.

## Feature matrix

| Feature | Existing test evidence (historical, not latest-run proof) | Remaining gaps / corrected documentation |
|---|---|---|
| Graph lifecycle and loops | Baseline listed lifecycle/restart/resume/reset/legacy/all-kinds/audit/loop/fork/join/condition/milestone/review tests. Historical baseline: 61 files, 864 passed, 2 gated skips, 0 failed. | No current execution due missing dependencies. Graphs may contain cycles only as a condition's route back-edge to an ancestor in the same fork scope (see `docs/node-kinds.md` §3); every other cycle is rejected, and readiness ignores back edges. `runstate.ts` has no dedicated test in the historical matrix. |
| Node kinds | Validation and shape unit tests were present historically. | Only `agent`, `condition`, `join`, and `milestone` are graph node kinds. A condition is an agent conversation that selects a route with `submit_route`; it is not a no-LLM command-exit router. `command` is not a kind. See `docs/node-kinds.md`. |
| Scheduler / Run settings | Historical tests included lane, host-lane, Podman, finish-guard, and run-settings coverage. | `parallelCap` and `maxAttempts` are not per-graph/per-node configuration. Run settings belong in global Settings; do not document retired attempt budgets. Podman integration is gated and environment-dependent. |
| Delivery / PR | Historical tests covered gitflow, GitHub, finish guards, diff, milestone, review. | Do not describe per-node PR/reviewer rounds. A milestone handles graph-level merge/approval; node branches are integrated according to the current implementation. |
| Projects | Historical `projects.test.ts` and `projects-api.test.ts`. | Shared projects helpers lacked dedicated tests in the historical matrix. Latest suite not run. |
| Settings | Historical settings API/shared/client run-settings tests. | `settingsApi.ts` lacked a direct dedicated test historically. Separate client cache reload from server model-catalog refresh. |
| Model catalogs / refresh | Historical provider and graph-model tests; `model-refresh.test.ts` requests `POST /api/models/refresh` (200 diff/skipped/error/static cases, 400 on malformed JSON). | Server refresh is present: `api.post("/models/refresh", ...)` in `settings-api.ts` calls `refreshAllModels` (`engine/model-refresh.ts`, with `live-models.ts`/`live-models-others.ts` and the models cache); client `refreshModels()` in `settingsApi.ts` POSTs `/api/models/refresh`, then `load(true)` reloads the model list. No 404 in this tree; latest suite not rerun (see above). |
| Chat | Historical chat items and API tests. | Engine `items.ts` lacked a dedicated test historically. |
| Recovery | Historical client resume and engine resume/reset/restart tests. | Engine `raise.ts` lacked dedicated tests historically. |
| UI | Historical component/unit tests; 22 visual screen slots are described in `test-reports/FINAL.md`. | Visual inspection is incomplete: 01–07 generated historically but not viewed; 08–14 and 15–22 not produced in the supplied visual review. No visual pass. |

## Exact totals and coverage status

| Evidence point | Files | Passed | Failed | Skipped | Total | Coverage |
|---|---:|---:|---:|---:|---:|---|
| Historical baseline (`baseline.md`) | 61 | 864 | 0 | 2 | 866 | Not supplied |
| Historical combined direct Vitest (`combined.md`) | 65 | 885 | 0 | 2 | 887 | Statements 72.23%; branches 63.54%; functions 60.27%; lines 77.99% |
| Latest fresh retest (`current.json`) | Not obtained | Not obtained | Not obtained | Not obtained | Not obtained | Not obtained: Vitest dependencies unavailable |

The baseline and combined counts differ because they are distinct checkouts/runs; do not merge or present them as one run. **Coverage delta is not measurable**: no comparable coverage baseline percentage and no coverage result from the latest retest. Latest overall result is 5 recorded failure entries including unavailable-suite/harness failures, not a five-test failure count.

## Known defects, blocks, and test-quality issues

No backlog changes or repairs were verified in the latest run (`backlogChanges: []`, `confirmedIssuesRemain: true`). Refer to `test-reports/backlog.json` for stable IDs (25 confirmed issues; 3 separately blocked items). Priority open findings include compile type error in historical combined run, QA Vitest report schema/output-path defects, fail-closed handling of Podman skips, Chromium without fresh build, and E2E fixture/model/git/test-flag issues. Historic intermittent visual-extra and missing/weak screenshot-state assertions remain quality risks.

Latest run was blocked by absent local dependencies: `tsc`; Vitest plus `vitest/config` and `@vitejs/plugin-react`; and `@playwright/test`. `qa-report` rejected missing Vitest summary/Playwright stats. Command: `cd app && bash scripts/qa-run.sh all` (exit 1). No dependency install or fix was attempted.

## Live and CI evidence

- Public models.dev fetch historically returned HTTP 200 with 327 providers; this is not authenticated provider execution.
- Signed-in live model smoke is blocked without explicit isolated `GV_QA_LIVE_CONFIG_DIR`; no personal credentials were used.
- A separate upstream Podman report says 22/22 passed; it was not rerun in this workspace and is not current-run evidence.
- No GitHub Actions run occurred. Workflow lint/static analysis and planned workflow checks are not actual CI-green evidence. See final report and `docs/live-testing.md`.
- Package validation in `docs/package-validation.md` describes a verified-package procedure/workflow, not deployment. No deployment or release is claimed.

## Historical inventory notes (not current verification)

The former matrix's file-level inventory included client/shared 20 files / 376 tests, server excluding engine 14 / 238, engine 27 / 250 passed + 2 skipped. These sum to the historical 61-file baseline (864 passed + 2 skipped). They are useful inventory only; the latest dependency-blocked run did not rerun them. Untested modules recorded historically included engine `models.ts`, `items.ts`, `raise.ts`, `search-worker.ts`, `titles.ts`, `paths.ts`, `workspaces.ts`, `directive-model.ts`, `credentials.ts`, `filelock.ts`; client `api.ts`, `containerApi.ts`, `settingsApi.ts`, `status.ts`; and shared `runstate.ts` among others.
