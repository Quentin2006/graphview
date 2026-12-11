# Testing Matrix — graph "whole-graph-is-done"

This matrix distinguishes older measured evidence from the latest authoritative retest. The latest fresh run (`test-reports/current.json`, 2026-12-10) is **PASS**: typecheck and build passed, Vitest 1199 passed / 0 failed / 2 skipped of 1201 total, Playwright 53 passed / 0 failed of 53 total, and no failure entries. Reproduce with `cd app && QA_SKIP_BROWSER_INSTALL=1 bash scripts/qa-run.sh all` (details in `test-reports/FINAL.md`). The 2 Vitest skips are the environment-gated Podman tests. Older evidence below is kept for comparison only; do not infer current status from it.

## Feature matrix

| Feature | Existing test evidence (historical, not latest-run proof) | Remaining gaps / corrected documentation |
|---|---|---|
| Graph lifecycle and loops | Baseline listed lifecycle/restart/resume/reset/legacy/all-kinds/audit/loop/fork/join/condition/milestone/review tests. Historical baseline: 61 files, 864 passed, 2 gated skips, 0 failed. | Graphs may contain cycles only as a condition's route back-edge to an ancestor in the same fork scope (see `docs/node-kinds.md` §3); every other cycle is rejected, and readiness ignores back edges. `runstate.ts` has no dedicated test in the historical matrix. |
| Node kinds | Validation and shape unit tests were present historically. | Only `agent`, `condition`, `join`, and `milestone` are graph node kinds. A condition is an agent conversation that selects a route with `submit_route`; it is not a no-LLM command-exit router. `command` is not a kind. See `docs/node-kinds.md`. |
| Scheduler / Run settings | Historical tests included lane, host-lane, Podman, finish-guard, and run-settings coverage. | `parallelCap` and `maxAttempts` are not per-graph/per-node configuration. Run settings belong in global Settings; do not document retired attempt budgets. Podman integration is gated and environment-dependent. |
| Delivery / PR | Historical tests covered gitflow, GitHub, finish guards, diff, milestone, review. | Do not describe per-node PR/reviewer rounds. A milestone handles graph-level merge/approval; node branches are integrated according to the current implementation. |
| Projects | Historical `projects.test.ts` and `projects-api.test.ts`. | Shared projects helpers lacked dedicated tests in the historical matrix. |
| Settings | Historical settings API/shared/client run-settings tests. | `settingsApi.ts` lacked a direct dedicated test historically. Separate client cache reload from server model-catalog refresh. |
| Model catalogs / refresh | Historical provider and graph-model tests. | `POST /api/models/refresh` and the model-refresh/live-models/cache feature are absent from the reviewed combined tree; backlog `APP-MODELS-REFRESH-ENDPOINT-MISSING` reports 404. Client-side `refreshModels()`/`load(true)` is only a local cache reload and does not establish server refresh. Verify ancestry/source before claiming server refresh support. |
| Chat | Historical chat items and API tests. | Engine `items.ts` lacked a dedicated test historically. |
| Recovery | Historical client resume and engine resume/reset/restart tests. | Engine `raise.ts` lacked dedicated tests historically. |
| UI | Historical component/unit tests; 22 visual screen slots are described in `test-reports/FINAL.md`. | Visual inspection is incomplete: 01–07 generated historically but not viewed; 08–14 and 15–22 not produced in the supplied visual review. No visual pass. |

## Exact totals and coverage status

| Evidence point | Files | Passed | Failed | Skipped | Total | Coverage |
|---|---:|---:|---:|---:|---:|---|
| Historical baseline (`baseline.md`) | 61 | 864 | 0 | 2 | 866 | Not supplied |
| Historical combined direct Vitest (`combined.md`) | 65 | 885 | 0 | 2 | 887 | Statements 72.23%; branches 63.54%; functions 60.27%; lines 77.99% |
| Latest fresh retest (`current.json`) | Not recorded | 1199 Vitest / 53 Playwright | 0 | 2 Vitest | 1201 Vitest passed | Coverage gate passed (thresholds in `app/vite.config.ts`); percentages not recorded in the report |

The latest row has no file count because the report records counts, not files. Its Vitest total is passed + skipped; Playwright's 53 are all passed (53 total).

The baseline and combined counts differ because they are distinct checkouts/runs; do not merge or present them as one run. **Coverage delta is not measurable** against the historical combined percentage, but the latest run recorded 0 failure entries.

## Superseded retest (historical)

An earlier retest was **FAIL/BLOCKED**: command `cd app && bash scripts/qa-run.sh all`, exit 1, with `tsc`, Vitest/Vite plugin packages and `@playwright/test` missing, and reporter validation failing. It produced no test totals or coverage. It is superseded by the PASS run above and kept only so the record is not lost; it does not describe the current state.

## Known defects, blocks, and test-quality issues

No backlog changes or repairs were verified in the latest run (`backlogChanges: []`, `confirmedIssuesRemain: true`). Refer to `test-reports/backlog.json` for stable IDs (25 confirmed issues; 3 separately blocked items). Priority open findings include compile type error in historical combined run, QA Vitest report schema/output-path defects, fail-closed handling of Podman skips, Chromium without fresh build, and E2E fixture/model/git/test-flag issues. Historic intermittent visual-extra and missing/weak screenshot-state assertions remain quality risks.

Open findings are not coverage gaps in the latest run: it passed with no recorded failures. The unresolved issues above need their own fixes and tests, and a passing suite does not close them.

## Live and CI evidence

- Public models.dev fetch historically returned HTTP 200 with 327 providers; this is not authenticated provider execution.
- Signed-in live model smoke is blocked without explicit isolated `GV_QA_LIVE_CONFIG_DIR`; no personal credentials were used.
- A separate upstream Podman report says 22/22 passed; it was not rerun in this workspace and is not current-run evidence.
- No GitHub Actions run is recorded in this document. Workflow lint/static analysis and planned workflow checks are not actual CI-green evidence. See final report and `docs/live-testing.md`.
- Package validation in `docs/package-validation.md` describes a verified-package procedure/workflow, not deployment. No deployment or release is claimed.

## Historical inventory notes (not current verification)

The former matrix's file-level inventory included client/shared 20 files / 376 tests, server excluding engine 14 / 238, engine 27 / 250 passed + 2 skipped. These sum to the historical 61-file baseline (864 passed + 2 skipped). They are useful inventory only; they are not part of the latest run's 1201 Vitest tests. Untested modules recorded historically included engine `models.ts`, `items.ts`, `raise.ts`, `search-worker.ts`, `titles.ts`, `paths.ts`, `workspaces.ts`, `directive-model.ts`, `credentials.ts`, `filelock.ts`; client `api.ts`, `containerApi.ts`, `settingsApi.ts`, `status.ts`; and shared `runstate.ts` among others.
