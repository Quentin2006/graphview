> Superseded by FINAL.md (2026-12-06); historical record only.

# Combined QA run — qa-combined, run 1

**Verdict: FAIL** (`current.json` verdict `FAIL`, with a top-level `failures` array). The official `bash scripts/qa-run.sh all` run exited **1**. Typecheck and build fail. The harness cannot parse the Vitest result. In the official run, 40 of 50 Chromium tests fail. When the UI is built with `vite build` only, 28–29 of 50 fail. Nothing below counts as a pass unless this run measured it as one. No source, spec, script, or workflow was patched.

- Tree: commit `11e67286740eebf66d8c21d764c27fbfbb9976a6` on branch `gv/whole-graph-is-done/l/qa-combined`. The working tree was clean before the run.
- Environment: Node v22.20.0, npm 10.9.3, Playwright 1.58.2, Vitest 5.1.2, Chrome Headless Shell 145.0.7632.6, git 2.47.3, 12 CPUs. **Podman is not installed** here, and `GV_QA_LIVE_CONFIG_DIR` is unset.
- Machine-readable results are in `test-reports/current.json`. The issue list is `test-reports/backlog.json`, which has 25 issues and 3 separately listed blocked items.

## 1. Setup (clean)

| Step | Command (from `app/`) | Exit | Wall |
|---|---|---:|---:|
| Clean install | `npm ci` (no prior `node_modules`) | 0 | 2.8 s — 198 packages, 0 vulnerabilities |
| Chromium | `npx playwright install --with-deps chromium` | 0 | 50.6 s |

## 2. Official run: `QA_OUTPUT_DIR=/tmp/qa-all bash scripts/qa-run.sh all`

The run started at 03:10:18Z and finished at 03:11:44Z. Wall time was **86.4 s**. **Exit 1.**

| Suite | Result | Approx. time | Detail |
|---|---|---:|---|
| typecheck | **FAIL** | ~1 s | `scripts/qa-live.ts(94,21): error TS2322: Type '4' is not assignable to type '5'.` |
| coverage (Vitest) | **harness error** | ~36 s | All tests passed: 887 total, 885 passed, 0 failed, 2 skipped, 65 files, `success:true`. The harness still could not use the result. `VITEST_JSON_OUTPUT_FILE` was ignored, so the report went to `app/.vitest/json/output.json` and `vitest.json` was the `{}` fallback. `qa-report.ts` then failed with "Vitest report missing summary". |
| build | **FAIL** | ~0.7 s | The `tsc` step fails with the same TS2322 error, so `vite build` never ran and `app/dist` was absent. |
| chromium | **FAIL** | 47.1 s | 10 passed, 40 failed, 0 skipped, 0 flaky, 50 total. The suite ran **without a built UI**, so most UI tests could not load. |

The harness wrote this `current.json` itself:

```json
{"verdict":"fail","counts":{"playwright.passed":10,"playwright.failed":40,"playwright.skipped":0,"playwright.total":50},
 "failures":[{"id":"vitest.report","message":"Error: Vitest report missing summary"},
             {"id":"playwright.exit","message":"Playwright exited 1"},
             {"id":"playwright.failed","message":"40 unexpected/flaky tests"}]}
```

## 3. Extra diagnostic runs (these do not change the verdict)

To separate real failures from the missing UI build, I ran `npx vite build` (exit 0, 0.5 s). It skips `tsc` and changes no source. I then ran the harness again against that build:

| Run | Command | Exit | Passed | Failed | Total | Duration |
|---|---|---:|---:|---:|---:|---:|
| chromium #1 | `qa-run.sh chromium` | 1 | 22 | 28 | 50 | 40.5 s |
| chromium #2 | `qa-run.sh chromium` | 1 | 21 | 29 | 50 | 40.3 s |
| chromium #3 | `qa-run.sh chromium` | 1 | 21 | 29 | 50 | 40.5 s |
| visual #1–#4 | `qa-run.sh visual` (`--grep @visual`) | 1 each | 3 | 1 | 4 | 7.0–7.1 s each |
| Vitest direct | `npx vitest run --coverage --reporter=json --outputFile=…` | **0** | 885 | 0 | 887 (2 skipped) | 36 s |

- **Passed in all 3 Chromium runs (21 tests):**
  - appearance ×3
  - canvas:24
  - chat:51
  - events:42
  - http ×6
  - projects:7
  - refresh-ui ×2 (these only exercise a route mock; see `HARN-E2E-REFRESH-UI-MOCK-ONLY`)
  - settings:5
  - skills ×2
  - smoke:7
  - visual-app ×2
- **Failed in all 3 runs:** 28 tests.
- **Intermittent:** 1 test, `visual-extra.spec.ts:6`. It passed in Chromium run 1 and failed in runs 2 and 3. It passed in all 4 standalone visual runs.
- **Vitest coverage across all files:** statements 72.23 %, branches 63.54 %, functions 60.27 %, lines 77.99 %. The four `qa-gap-*` test files pass (5, 4, 5 and 7 tests). `run-all-kinds.test.ts` passed in both full runs (3.16 s). The timeout described in `flakes.md` did not happen again.
- **The 2 skipped Vitest tests** need Podman: they are the `GV_PODMAN_TESTS=1` live tests in `podman.test.ts`.

## 4. Why each failing test fails (built-UI runs)

| Root cause (backlog ID) | Category | Failing tests |
|---|---|---|
| `HARN-E2E-FIXTURE-MODEL-UNAVAILABLE` — the production server has no `fixture/directive` model. `/api/models` returns `[]`, the Architect is disabled, and nodes fail with "model … not available". | harness | architect-wake:25, approval-retry:24, restart:16, restart:55, create:5, create:45, visual-graph:6 |
| `HARN-E2E-PROJECT-NOT-GIT` — the fixture project is not a git repository, so run start returns 409. | harness | delete:11, architect-control:14, node-panel:5, notifications:41, notifications:70, sidebar-actions:10/27/55, delivery:5/17/29 |
| `HARN-E2E-TEST-FLAGS-IGNORED-IN-PRODUCTION` — `GV_TEST_*` flags only work when NODE_ENV is `test`. After `git init`, run start returns 409 "Podman is not installed". | harness | delivery ×3, parallel:36 (which is also environment-blocked) |
| `HARN-E2E-SEED-LAYOUT` / `HARN-E2E-CREATEGRAPH-TITLE-IS-ID` — seeded graphs are written where the app never reads them, and the stored title is the graph ID. | harness | sidebar:5, sidebar:27 |
| `HARN-E2E-CATALOG-ROUTE-BLOCKS-APP` — the catalog mock aborts every app API call except `GET /api/models`. Settings shows "Failed to fetch". | harness | models-ui:4 |
| `HARN-E2E-PROPOSAL-SEED-PATH` — the proposal is seeded at `data/graphs/<name>`, not `data/<projectId>/graphs/<name>`. | harness | proposal-diff:6 |
| `HARN-E2E-CANVAS-SELECTORS` — the spec looks for "Node details" copy that does not exist, a 'Converged' text match, and a non-unique 'Legacy command' locator. | harness | canvas:10, canvas:44, canvas:59 |
| `HARN-E2E-CHAT-SHIFT-ENTER` — the spec contradicts the documented "Shift+Enter for newline" behavior. | harness | chat:14 |
| `APP-MODELS-REFRESH-ENDPOINT-MISSING` — `POST /api/models/refresh` returns 404. The feature is absent from the combined tree (see `docs/testing-matrix.md`). | **app** | refresh-api:16 |
| `FLAKY-VISUAL-EXTRA-ROUTE-LABELS` — the 'approved' route label is missing under load. | flaky | visual-extra:6 (failed 2 of 3 full runs, 0 of 4 standalone) |

Even after `HARN-E2E-PROJECT-NOT-GIT` is fixed, the git-blocked specs will still hit the Podman/test-flag problem and the missing fixture model. The probe shows the same graph moving from the git 409 straight to the Podman 409.

## 5. Visual captures

Captures 01–07 are produced on every passing visual-app run at 1440×1000. Captures 15–22 are produced whenever visual-extra passes, at 1280×720. On disk, 15–16 come from Chromium run 3, which failed later at capture 17. Captures 17–22 come from visual run #4.

Captures 08–14 are **never produced**: visual-graph fails 7 of 7 times when it tries to Send to the Architect (`VIS-GRAPH-08-14-NOT-CAPTURED`). I could not view the images by eye because image reading is unavailable here, so this report makes no claims about how they look. I compared them by pixel instead:
- **02-finished ≈ 01-home:** 425 differing pixels inside a 94×12 box.
- **07-refresh-results ≈ 04-accounts:** 267 differing pixels inside a 259×33 box.

So the "Finished" and "refresh results" states are not actually shown, even though the test passes (`VIS-APP-02-07-NEAR-DUPLICATES`). 20-dark has a mean luminance of about 37 against about 250 for the light captures, so dark mode did apply.

## 6. CI workflow checks

I used actionlint 1.7.7 with shellcheck 0.10.0. I also checked the pinned SHAs through the GitHub API and reran the workflow commands locally. No GitHub Actions run took place because nothing can be pushed.

| Workflow | Lint | Would pass today? | Blocking findings |
|---|---|---|---|
| `ci.yml` | clean | **No** | <ul><li>checks: typecheck/build fail.</li><li>coverage: qa-report schema problem, ignored output path, and the 2 Podman-gated skips fail the gate (`HARN-QA-REPORT-GATED-SKIPS-FAIL`).</li><li>chromium: no build step (`HARN-QA-RUN-E2E-WITHOUT-BUILD`) and 28–29/50 failures.</li><li>visual: build fails.</li></ul> |
| `nightly.yml` | clean | **No** | <ul><li>`setup-node@49933ea5…caeba…` and `upload-artifact@ea8d6ced…` do not exist (HTTP 422), so every job fails at setup.</li><li>`--config` is missing: running `--project=chromium` gives "Project(s) "chromium" not found".</li><li>`@smoke` matches 0 tests.</li><li>Nothing reads `GRAPHVIEW_E2E_PODMAN`.</li><li>The build fails.</li></ul> |
| `package.yml` | SC2034 warning (line 51, `attempt` unused) | **No** | The build fails. The actions are referenced by tag instead of pinned to a SHA. |

The SHAs pinned in `ci.yml` exist: checkout v4.2.2 `11bd7190…`, setup-node v4.4.0 `49933ea5…caeca…`, upload-artifact v4.6.2 `ea165f8d…`. The workflows only ran on Node v22.20.0 here, so the Node 24 matrix leg was not executed.

## 7. Blocked items (not defects, kept separate from the issues)

- **`BLOCKED-LIVE-SIGNED-IN-CREDENTIALS`:** `GV_QA_LIVE_CONFIG_DIR` is unset, and I did not fall back to personal credentials, so the signed-in smoke test was not run. The public models.dev catalog check **passed** when rerun here: HTTP 200 in 129 ms with 327 providers.
- **`BLOCKED-PODMAN-UNAVAILABLE-HERE`:** Podman is not installed in this container, so parallel:36 and the 2 gated Vitest tests could not run. `live-podman.md` reports 22/22 passing in the upstream container; I did not re-verify that here.
- **`BLOCKED-NODE24-MATRIX-LOCAL`:** only Node 22 is available here.
- **Outages:** none observed. npm, the Playwright CDN, GitHub and models.dev were all reachable.

## 8. How upstream reports hold up in this combined tree

- **qa-projects, qa-settings, qa-theme, qa-skills, qa-http, qa-events:** their specs pass 3 of 3 times here.
- **qa-refresh-ui:** passes, but its tests only check the route mock and never exercise the app.
- **visual-graph.md and visual-extra.md:** both reported failures. Here, visual-graph still fails, while visual-extra now passes intermittently. It no longer hits the 404 that visual-extra.md reported.
- **gap-12, gap-34, gap-56, gap-78:** their tests are included in the full Vitest run and pass.
- **flakes.md:** the target timeout did not happen again.

## 9. Housekeeping

- **Raw evidence** is in `/tmp/qa-all`, `/tmp/qa-built-chromium{,-2,-3}`, `/tmp/qa-built-visual{,-2,-3,-4}` and `/tmp/vitest-direct.json`. These are container-local and are summarized in `current.json`.
- **Stray output removed:** the harness wrote an untracked `app/.vitest/` directory, which I deleted after copying it.
- **Build artifacts removed:** I deleted `app/dist`, `app/coverage` and the Playwright output after the run. Leaving the vite-only `dist` in place would let a later stale-UI run report a false pass.
- **Tracked file not refreshed:** `app/qa-output/` is checked into git and still holds an old `current.json` from an earlier node. It was **not** updated by this run and should not be read as current evidence.
