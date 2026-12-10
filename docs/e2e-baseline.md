# E2E baseline — every user flow (real app, real browser)

Date: 2026-12-10. Baseline only: no bugs were fixed while measuring. Every FAIL
below has a bug-queue ticket in `/tmp/graphview-bugqueue/` (filenames listed at
the end).

## Setup (exact)

```sh
cd app && npm ci && npm run build          # clean build, 0 vulnerabilities
# throwaway git project at /tmp/gv-baseline-proj (seed commit only)
# isolated config copy (credentials/settings/models-cache only; NO projects.json,
# so only the throwaway project exists) at /tmp/gv-config-baseline
PORT=4417 GRAPHVIEW_DATA_DIR=/tmp/gv-data-baseline \
GRAPHVIEW_CONFIG_DIR=/tmp/gv-config-baseline \
PROJECT_DIR=/tmp/gv-baseline-proj npm start
```

- Server answered on `http://127.0.0.1:4417/` (HTTP 200); `GET /api/projects`
  returned exactly one project (the throwaway). `GET /api/models` returned 600
  models. Architect and node model both resolved to `opencode-go/muse-ember-1.1-free`
  ("Muse Ember 1.1 Free" in both pickers).
- Driven with Playwright (Chromium, headed off) via throwaway scripts in `/tmp`
  (`baseline.mjs` … `baseline7.mjs`), never in the repo. 64 screenshots in
  `/tmp/e2e-baseline/NN-*.png`, per-flow results in `/tmp/e2e-baseline/results.json`.
- Supplementary deterministic evidence: the repo's own suite
  `npx playwright test --config=e2e/playwright.config.ts --workers=5`
  → **53 passed, 0 failed (28.8s)** (`/tmp/e2e-baseline/existing-e2e.log`).
  Flows BLOCKED on the live-model path cite the covering spec from that run.
- Podman present on this host: `podman version 6.2.1`; Settings → Runtime & Git
  shows "Podman Available · v6.2.1" with a Re-check button.
- Server stopped (`fuser -k 4417/tcp`) at the end; throwaway project/data/config
  left under `/tmp` only.

## Flow inventory

Derived from `docs/testing-matrix.md`, `README.md`, `app/src/client/`
(App, Panels, Sidebar, SettingsDialog, ContainerView) and `app/e2e/*.spec.ts`.
Final status = best result across passes; first-attempt failures are kept in
the notes where they matter.

| # | Flow | Result | Evidence (screenshot / note) |
|---|---|---|---|
| 1 | Home / empty state (no graphs) | PASS | `01-home-empty.png` — "Start your first graph", New graph + sample buttons |
| 2 | Create graph via Architect (send goal) | PASS (retry) | `11-new-graph-form.png`, `25-architect-retry-sent.png`. First attempt BLOCKED: 4× `Model error: Request timed out.: Connect Timeout Error (attempted address: opencode.ai:443, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)`, then `Run stopped: model_error …` (`12-architect-proposal.png`). Retry with the same goal produced the proposal. See ticket 2. |
| 3 | Architect proposal appears | PASS (retry) | `26-architect-retry-result.png` — Apply button visible |
| 4 | Apply proposal | PASS | `27-proposal-applied.png`; `.graph/<name>/graph.json` written (1 host node, `output.files=["hello.txt"]`) |
| 5 | Run graph | PASS | `28-run-started.png`; run finished, node submitted with summary. Output `hello.txt` (`baseline-ok`) found in the lane clone under the data dir, not merged into the project root (no join/milestone node in this graph) |
| 6 | Pause run | BLOCKED | Run finished before the pause attempt (~11s live-model run); Pause button not rendered. Deterministic coverage PASS: `architect-control.spec.ts`, `restart.spec.ts` (paused-across-restart) in the 53-pass run |
| 7 | Resume run | BLOCKED | Same as #6 (no pause occurred). Deterministic coverage PASS: `architect-control.spec.ts`, `restart.spec.ts` |
| 8 | Stop run (two-click arm) | BLOCKED (UI uncovered) | Stop button not rendered because run had already finished. No e2e spec exercises stop (`grep -in stop app/e2e/*.spec.ts` returns nothing; `http.spec.ts` never calls `/run/stop`). The endpoint is covered only by unit test `app/src/server/api.test.ts:205` (`POST /run/stop`); the two-click arm UI (`app/src/client/App.tsx:1376`) is covered nowhere |
| 9 | Node panel opens, shows conversation | PASS | `37-node-panel-finished.png` — input/output contract, thinking + `write`, `submit_output` tool timeline, done summary |
| 10 | Node panel actions present on done node | PASS (inventory) | `37-node-panel-finished.png` — Edit, Run from here, Duplicate node, Delete node present; Retry/Rewind/answer/allow/deny correctly absent for a done node |
| 11 | Answer node question (`ask_user`) | BLOCKED | No question was raised by this run. Deterministic coverage PASS: `node-panel.spec.ts:5` (real UI question/answer lifecycle) in the 53-pass run, plus API answer in `parallel.spec.ts`, `delivery.spec.ts`, `restart.spec.ts`. (`chat.spec.ts` never touches questions; `approval-retry.spec.ts` covers Allow/Deny and Retry only; `sidebar-actions.spec.ts` only parks a question) |
| 12 | Held command Allow/Deny | BLOCKED | No held command (host node finished cleanly). Deterministic coverage PASS: `approval-retry.spec.ts` in the 53-pass run |
| 13 | Node Retry | BLOCKED | No Retry control on a done node (Retry is for failed nodes). Deterministic coverage PASS: `approval-retry.spec.ts` in the 53-pass run |
| 14 | Node Rewind to checkpoint | BLOCKED (UI uncovered) | Not offered on a done node in this state. No e2e spec exercises rewind (`grep -rn rewind app/e2e` returns nothing; `restart.spec.ts` is crash/pause recovery, `approval-retry.spec.ts` has no rewind). Real deterministic coverage is unit-level only: `app/src/server/engine/run-lanes.test.ts:368` (rewind then retry), `:419` (refuses a done node), `:437` (rewind race). The UI flow is uncovered |
| 15 | Node Stop / Skip | BLOCKED | No stop/skip control present for this node state (checked panel body text) |
| 16 | Library dialog (templates/parts) | PASS | `10-library.png` — built-in "Fork and join" template listed with preview |
| 17 | Settings → Models (providers + model pickers) | PASS | `02-settings-models.png`, `02b-settings-models.png` — providers Configured, Muse Ember selectable |
| 18 | Settings → Runtime & Git (Podman status) | PASS | `02b-settings-runtime-git.png` — "Podman Available · v6.2.1", Re-check |
| 19 | Settings → Automations | PASS | `02b-settings-automations.png` — empty state + create form |
| 20 | Settings → Appearance | PASS | `02b-settings-appearance.png` — System/Light/Dark/Omarchy |
| 21 | Settings → Skills | PASS | `02b-settings-skills.png` |
| 22 | Settings → Run limits | PASS | `02b-settings-run-limits.png` — host gate review etc. |
| 23 | Notifications bell | PASS | `06-notifications-bell.png` — headless Chromium permission denied → "Notifications are blocked: allow them in the browser's site settings." shown; bell toggles state. Deterministic grant-path coverage PASS: `notifications.spec.ts` |
| 24 | Keyboard shortcuts dialog (`?`) | PASS | `07-shortcuts-dialog.png` — full Global/Lists/Canvas/Editing list |
| 25 | Command palette (Ctrl+K) | PASS | `08b-command-palette.png` — GRAPHS + ACTIONS sections |
| 26 | Sidebar toggle (Ctrl+B) | PASS | `09-sidebar-toggle-ctrl-b.png` |
| 27 | Duplicate graph (sidebar menu) | PASS | `45-duplicated.png` — "Duplicated … as … copy", third row appeared |
| 28 | Delete graph + Undo restore | PASS | `60-deleted.png`, `61-restored.png` — confirm popover → delete → Undo toast → graph back. (Confirm popover rendering is FAIL #33.) |
| 29 | Finish graph | PASS (via Force) | `57-after-finish.png` — API `status=finished`. Needed the popover's Force button because the branch has unmerged work; plain Finish path hit a `409 Conflict` console error (see #33) |
| 30 | Reopen graph | PASS | `63-after-reopen-attempt.png` — API `status=done` again. Finished row sits in the collapsed Finished shelf; must expand shelf first (`62-finished-shelf.png`) |
| 31 | Export bundle (palette) | PASS | `34-export-bundle.png` — downloaded `create-graph-exactly-one-export.json` |
| 32 | Import graph bundle (Library) | PASS | `36-import-bundle.png` — imported copy opened as a new graph row ("…2", 1 node) |
| 33 | Finish/Delete confirmation popover rendering | **FAIL** | `46-finished.png`, `54-deleted.png` — popover squeezed into a ~30px column inside the sidebar; body text wraps one character per line. Buttons remain clickable but the unmerged-work explanation is unreadable. → ticket 1 |
| 34 | Export HTML (palette) | BLOCKED (uncovered) | Not separately driven live; same palette path as Export bundle (#31 PASS). No deterministic coverage either: `grep -in "export\|download\|bundle" app/e2e/*.spec.ts` returns nothing. Export HTML exists only in `app/src/client/App.tsx` (`exportHtml`, palette action "Export HTML") with no test |
| 35 | Container panel (processes/ports/mounts/browser) | BLOCKED (uncovered) | Live graph used a host-isolation node (no container tab, correctly absent). Podman itself verified PASS (#18). Uncovered live and deterministically: neither `visual-graph.spec.ts` nor `visual-extra.spec.ts` touches containers; the only container capture, `visual-app.spec.ts:45` ("06-containers"), is the Settings → Runtime & Git tab, not the processes/ports/mounts/browser panel. Only helper unit tests exist (`app/src/client/container.test.ts`) |
| 36 | Phone-width layout (390×844) | PASS | `24-phone-layout.png` — no horizontal overflow (`scrollWidth == clientWidth`), landing graph opens Canvas/Architect on phone |
| 37 | Console/page errors | PASS with notes | No page errors in any pass. Console errors seen: one `409 (Conflict)` during the finish attempts (pass 6), and model-refresh failures at server start for anthropic/opencode-go/opencode/freellmapi/strata (server log) — see ticket 2 |

## Exact errors worth knowing

1. Live-model connect timeouts (first Architect attempt):
   `Model error: Request timed out.: Connect Timeout Error (attempted address: opencode.ai:443, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)` ×4, then
   `Run stopped: model_error (Request timed out.: … UND_ERR_CONNECT_TIMEOUT)`.
   The identical retry minutes later succeeded. From the same shell,
   `curl https://opencode.ai/` and a raw Node `fetch` both returned 200 — the
   failure was specific to the server process at that moment. → ticket 2.
2. Server log at boot: `[graphview] model refresh failed for anthropic /
   opencode-go / opencode / freellmapi / strata` (same timeout family), while
   the cached catalog still served 600 models.
3. Finish flow: `Failed to load resource: … 409 (Conflict)` in the browser
   console during popover-driven finish attempts; finishing only completed via
   the popover's Force button, and the popover text was unreadable (#33). → ticket 1.
4. No other console/page errors in passes 1–7.

## Bug-queue tickets filed

- `20261210-091500-ember-finish-delete-confirm-popover-squeezed.md` (ui, high) — #33
- `20261210-091600-ember-model-connect-timeout-10s.md` (integrations, medium) — error 1/2 above

## What was NOT covered live

- Pause/resume *during* a run, `ask_user` answer, held Allow/Deny, and
  failed-node Retry need a slower/failing live run; each is covered by the
  deterministic 53-pass suite cited per-row (`architect-control.spec.ts` /
  `restart.spec.ts` for pause/resume, `node-panel.spec.ts:5` plus
  `parallel.spec.ts` / `delivery.spec.ts` / `restart.spec.ts` for answering,
  `approval-retry.spec.ts` for Allow/Deny and Retry). Stop (#8) is covered
  only at unit level for the endpoint (`api.test.ts:205`); its two-click arm
  UI is uncovered. Rewind (#14) is covered only at unit level
  (`run-lanes.test.ts:368`, `:419`, `:437`); its UI flow is uncovered. The
  container panel and Export HTML (#34, #35) are covered by neither a live
  pass nor the deterministic suite and remain uncovered. A follow-up live
  pass with a deliberately long-running container node would close these
  directly.
