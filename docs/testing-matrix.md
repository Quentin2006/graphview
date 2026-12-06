# Testing Matrix — graph "whole-graph-is-done"

Maps **existing** evidence (test files present and run at HEAD `3e3d306`, from the fresh
`npm test` run: 61 files / 864 passed + 2 skipped / 0 failed) against **planned** evidence
(the features named in this node's contract: graph lifecycle, node kinds, scheduler,
delivery, projects, settings, catalogs, chat, recovery, UI). Counts come from the branch
reports (`client-tests.md`, `server-tests.md`, `engine-tests.md`) which are consistent with
the current checkout; the baseline source is the fresh full-suite run in `baseline.md`.

---

## Matrix

| Feature | Existing evidence (test files + counts) | Planned / absent evidence | Gap notes |
|---|---|---|---|
| **Graph lifecycle** (run start/resume/reset/restart/legacy/loops/fork/join/condition/milestone/review/audit/lanes) | `src/server/engine/run.test.ts` (22), `run-restart.test.ts` (5), `run-resume.test.ts`, `run-reset.test.ts`, `run-legacy.test.ts` (3), `run-all-kinds.test.ts` (1), `run-audit.test.ts`, `run-loops.test.ts`, `run-fork.test.ts`, `run-join.test.ts`, `run-condition.test.ts`, `run-milestone.test.ts` (8), `run-review.test.ts` (7), `engine.test.ts`, `src/shared/graphdiff.test.ts` (22) | `src/shared/runstate.ts` has **no** dedicated test; model-refresh merge (`d03f41d`) affects lifecycle/milestone delivery but is absent | `runstate.ts` untested; lifecycle evidence is strong but the model-refresh lifecycle path is missing. |
| **Node kinds** (agent/condition/join/milestone) | `src/shared/validate.test.ts` (133) [shared/validate.ts], `src/client/kinds.test.ts` (18) [client/kinds.ts], `src/client/shapes.test.ts` (11) [client/shapes.ts], `run-condition.test.ts`, `run-join.test.ts`, `run-milestone.test.ts` (8), `run-all-kinds.test.ts` (1) | `src/client/shapes.ts` planned by graph `node-edge-styles` (shape geometry + SVG paths); already present + tested | Node-kind validation + shape evidence is complete; no gap. |
| **Scheduler** (parallel scheduling, lanes, containers, global settings) | `src/server/engine/run-lanes.test.ts`, `run-host-lanes.test.ts` (4), `podman.test.ts` (22 + 2 skipped), `confined.test.ts`, `finish-guard.test.ts`, `run-settings.test.ts`, `src/shared/lanes.test.ts` (12) | `src/server/engine/run.ts` scheduling core; global Run settings (`maxAttempts`/`parallelCap`) managed outside graphs | Scheduler evidence strong; 2 Podman integration cases gated (skipped), not failures. |
| **Delivery** (gitflow, github, finish-guard, diff, milestone merge, review) | `src/server/engine/gitflow.test.ts`, `github.test.ts`, `finish-guard.test.ts`, `diff.test.ts`, `run-milestone.test.ts` (8), `run-review.test.ts` (7) | `src/server/engine/milestone.ts`, `diff.ts`, `finish-guard.ts` covered by the above tests | Delivery evidence complete; no gap. |
| **Projects** | `src/server/projects.test.ts` (8), `projects-api.test.ts` (8) | `src/shared/projects.ts` has **no** dedicated shared test | Shared `projects.ts` untested; server-side evidence covers the API. |
| **Settings** | `src/server/settings-api.test.ts` (27), `src/shared/settings.test.ts` (5), `src/client/runSettings.test.ts` (3), `src/server/engine/run-settings.test.ts` | `src/client/settingsApi.ts` has **no** dedicated test (covered indirectly via `refreshModels()`/`load(true)`) | Settings evidence strong; client `settingsApi.ts` untested directly. |
| **Catalogs (models)** | `src/server/graph-models.test.ts` (30), `src/server/providers.test.ts` (23) | **ABSENT**: server `POST /api/models/refresh` + `model-refresh.ts` / `live-models.ts` / `live-models-others.ts` / `models-cache.ts` / `modelRefreshText.ts` are in `origin/main` but **not** in HEAD (`d03f41d` not an ancestor). `src/server/engine/models.ts` has **no** test file in HEAD. | **Catalog gap:** model-refresh feature absent from this checkout; only client-side cache refresh (`settingsApi.ts:102`) present. Engine `models.ts` untested. |
| **Chat** | `src/server/chat-items.test.ts` (18), `src/server/api.test.ts` (25) | `src/server/engine/items.ts` has **no** dedicated engine test | Chat evidence covers server items/API; engine `items.ts` untested directly. |
| **Recovery** (resume/reset/restart/raise) | `src/client/resume.test.ts` (5), `src/server/engine/run-resume.test.ts`, `run-reset.test.ts`, `run-restart.test.ts` (5) | `src/server/engine/raise.ts` has **no** dedicated test; recovery graph (`resilient-node-resume`) plans resume evidence | Recovery evidence strong on client/engine resume+reset+restart; engine `raise.ts` untested. |
| **UI** (client components) | `src/client/container.test.ts` (7), `draft.test.ts` (5), `layout.test.ts` (8), `markdown.test.ts` (30), `mentions.test.ts` (9), `notifications.test.ts` (25), `omarchyPalette.test.ts` (10), `panels.test.ts` (3), `proposalDiff.test.ts` (16), `sidebarOrder.test.ts` (11), `theme.test.ts` (19), `timeline.test.ts` (24); server UI-adjacent: `omarchy.test.ts` (15), `browse.test.ts` (13), `skills.test.ts` (25), `architect-guide.test.ts` (5), `architect-run-command.test.ts` (6), `architect-skills.test.ts` (4), `uploads.test.ts` (31) | `src/client/notifications.ts` planned by graph `ui-overhaul` (browser notifications + tab attention); already present + tested (25) | UI evidence is the strongest block (204 client tests + server UI-adjacent); no gap. `notifications.ts`/`shapes.ts` planned modules are present and tested. |

---

## Untested / absent areas (preserved, not failures)

These are coverage gaps, recorded for completeness — none are test failures:

- **Engine modules without dedicated tests:** `models.ts` (catalog), `items.ts` (chat),
  `raise.ts` (recovery), `search-worker.ts`, `titles.ts`, `paths.ts`, `workspaces.ts`,
  `directive-model.ts`, `credentials.ts`, `filelock.ts`.
- **Server modules without dedicated tests:** `skills-api.ts`, `fsutil.ts`, `index.ts`.
- **Client modules without dedicated tests:** `api.ts`, `containerApi.ts`, `settingsApi.ts`,
  `status.ts` (covered indirectly by other suites).
- **Shared modules without dedicated tests:** `arch.ts`, `browse.ts`, `graphTitle.ts`,
  `omarchy.ts`, `runstate.ts`, `types.ts` (server-side counterparts `browse.test.ts` /
  `omarchy.test.ts` cover the server versions).
- **Model-refresh feature absent:** server refresh endpoint + `model-refresh.ts` /
  `live-models.ts` / `models-cache.ts` / `modelRefreshText.ts` exist in `origin/main` but
  not in HEAD; `d03f41d` is not an ancestor of this checkout.

---

## Planned evidence (from `.graph/` prompts)

- `ui-overhaul` graph: plans `src/client/notifications.ts` + `notifications.test.ts`
  (browser notifications, tab attention) — **present and tested** (25 tests).
- `node-edge-styles` graph: plans `src/client/shapes.ts` + `shapes.test.ts` (node-kind shape
  geometry, SVG paths) — **present and tested** (11 tests).
- `is-there-way-you` graph (model-refresh): plans server `POST /api/models/refresh`,
  `model-refresh.ts`, `live-models.ts`, `models-cache.ts`, `modelRefreshText.ts` —
  **ABSENT from this checkout** (merge `d03f41d` not in ancestry).
- `resilient-node-resume` graph: plans resume/recovery evidence — covered by
  `resume.test.ts` (5), `run-resume.test.ts`, `run-reset.test.ts`, `run-restart.test.ts` (5).

---

## Totals (consistent with baseline.md)

- Client & shared: 20 files, **376 passed, 0 failed** (client 204 + shared 172).
- Server (engine excluded): 14 files, **238 passed, 0 failed**.
- Engine: 27 files, **250 passed + 2 skipped** (252 total).
- Full suite (`npm test`): 61 files, **864 passed + 2 skipped (866)** — **0 failed**.

All features above have existing evidence except the catalog/model-refresh gap and the
untested engine/shared modules noted; no failing tests anywhere.

**Verdict: approve** — matrix mapped; gaps preserved as coverage notes, not failures.