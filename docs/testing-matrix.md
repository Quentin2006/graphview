# Testing Matrix — graph "whole-graph-is-done"

This matrix distinguishes older measured evidence from the latest authoritative retest. The latest fresh run in `test-reports/current.json` is **PASS** (see `test-reports/FINAL.md`, 2026-12-10 wave): typecheck and build passed, Vitest 1199 passed / 0 failed / 2 skipped of 1201 total, Playwright/Chromium 53 passed / 0 failed of 53 total, and no failure entries. Previously cited historical baseline/combined reports are not in this tree, so no totals or coverage from them are presented as evidence here.

## Feature matrix

| Feature | Existing test evidence (historical, not latest-run proof) | Remaining gaps / corrected documentation |
|---|---|---|
| Graph lifecycle and loops | Lifecycle/restart/resume/reset/legacy/all-kinds/audit/loop/fork/join/condition/milestone/review tests were listed historically; the cited baseline report is not in this tree, so no baseline totals are presented. | Graphs may contain cycles only as a condition's route back-edge to an ancestor in the same fork scope (see `docs/node-kinds.md` §3); every other cycle is rejected, and readiness ignores back edges. `runstate.ts` has no dedicated test in the historical matrix. |
| Node kinds | Validation and shape unit tests were present historically. | Only `agent`, `condition`, `join`, and `milestone` are graph node kinds. A condition is an agent conversation that selects a route with `submit_route`; it is not a no-LLM command-exit router. `command` is not a kind. See `docs/node-kinds.md`. |
| Scheduler / Run settings | Historical tests included lane, host-lane, Podman, finish-guard, and run-settings coverage. | `parallelCap` and `maxAttempts` are not per-graph/per-node configuration. Run settings belong in global Settings; do not document retired attempt budgets. Podman integration is gated and environment-dependent. |
| Delivery / PR | Historical tests covered gitflow, GitHub, finish guards, diff, milestone, review. | Do not describe per-node PR/reviewer rounds. A milestone handles graph-level merge/approval; node branches are integrated according to the current implementation. |
| Projects | Historical `projects.test.ts` and `projects-api.test.ts`. | Shared projects helpers lacked dedicated tests in the historical matrix. |
| Settings | Historical settings API/shared/client run-settings tests. | `settingsApi.ts` lacked a direct dedicated test historically. Separate client cache reload from server model-catalog refresh. |
| Model catalogs / refresh | Historical provider and graph-model tests; `model-refresh.test.ts` requests `POST /api/models/refresh` (200 diff/skipped/error/static cases, 400 on malformed JSON). | Server refresh is present: `api.post("/models/refresh", ...)` in `settings-api.ts` calls `refreshAllModels` (`engine/model-refresh.ts`, with `live-models.ts`/`live-models-others.ts` and the models cache); client `refreshModels()` in `settingsApi.ts` POSTs `/api/models/refresh`, then `load(true)` reloads the model list. No 404 in this tree; latest suite not rerun (see above). |
| Chat | Historical chat items and API tests. | Engine `items.ts` lacked a dedicated test historically. |
| Recovery | Historical client resume and engine resume/reset/restart tests. | Engine `raise.ts` lacked dedicated tests historically. |
| UI | Historical component/unit tests; `test-reports/FINAL.md` records the @visual specs within its 53 passed Chromium tests (4/4 standalone) and describes no separate visual-slot inventory. | No screenshot inventory or vision-model review is described in `FINAL.md`; do not claim a visual pass beyond the headless-Chromium @visual specs it records. |

## Exact totals and coverage status

| Evidence point | Files | Passed | Failed | Skipped | Total | Coverage |
|---|---|---:|---:|---:|---:|---|
| Latest fresh retest (`current.json`) | Not recorded | 1199 Vitest / 53 Playwright | 0 | 2 Vitest | 1201 Vitest / 53 Playwright | Not recorded in `current.json` |

Only `current.json` and `FINAL.md` are present under `test-reports/` in this tree. Historical baseline/combined totals and coverage percentages previously cited here came from reports that are not in this tree, so they are removed as unverifiable. **Coverage delta is not measurable**: no coverage percentages are recorded in the present reports.

## Known defects, blocks, and test-quality issues

No backlog report is present under `test-reports/` in this tree, so no confirmed-issue counts or stable IDs are cited here. The latest recorded run in `current.json` lists no failures. Historic intermittent visual-extra and missing/weak screenshot-state assertions remain quality risks recorded in the prior matrix, not re-verified here.

## Live and CI evidence

- Public models.dev fetch historically returned HTTP 200 with 327 providers; this is not authenticated provider execution.
- Signed-in live model smoke is blocked without explicit isolated `GV_QA_LIVE_CONFIG_DIR`; no personal credentials were used.
- A separate upstream Podman report says 22/22 passed; it was not rerun in this workspace and is not current-run evidence.
- No GitHub Actions run is recorded in this document. Workflow lint/static analysis and planned workflow checks are not actual CI-green evidence. See final report and `docs/live-testing.md`.
- Package validation in `docs/package-validation.md` describes a verified-package procedure/workflow, not deployment. No deployment or release is claimed.

## Historical inventory notes (not current verification)

Untested modules recorded historically included engine `models.ts`, `items.ts`, `raise.ts`, `search-worker.ts`, `titles.ts`, `paths.ts`, `workspaces.ts`, `directive-model.ts`, `credentials.ts`, `filelock.ts`; client `api.ts`, `containerApi.ts`, `settingsApi.ts`, `status.ts`; and shared `runstate.ts` among others.
