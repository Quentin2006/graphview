# Merge integration QA (run 1)

## Changes

- Updated `app/src/qa-gap-34.test.ts` settings fixture with `modelsRefreshedAt: null`, matching the required `SettingsView` type from latest main.
- Resolved `app/src/server/index.ts` merge by keeping both GRAPHVIEW_E2E readiness with ephemeral port support and main's remote-config/startup model refresh. In E2E, startup restores cached provider catalogs offline and skips the network refresh. Remote access remains opt-in through main's configuration.
- The real-server E2E fixture starts local git repositories for its default and second project; this remedies the newly exercised project-repository precondition without bypassing assertions.

## Commands and results

- `cd app && npm ci` — PASS; 198 packages installed, audit 0 vulnerabilities.
- `cd app && npx tsc -p .` — PASS after fixture update.
- `cd app && npx vitest run` — PASS: **73 files passed; 972 passed, 2 skipped / 974 total**.
- `cd app && npm run build` — PASS (TypeScript and Vite production build; bundler emitted non-fatal size/directive warnings).
- `cd app && bash e2e/setup.sh` — PASS; dependencies/browser installed and build completed.
- `cd app && npm run e2e` — first invocation encountered Playwright importing the Vite/Vitest config and failed at test discovery. Running the intended suite explicitly with `cd app && npx playwright test --config=e2e/playwright.config.ts` executed **50 tests: 21 passed, 29 failed, 0 skipped**. No test assertions were weakened. This identified environment and harness/product test failures; notably the initial browser launch lacked system `libglib` (installed with `npx playwright install-deps chromium`), and subsequent failures included E2E fixture git initialization, unavailable Podman-dependent run cases, model catalog fixture setup, and UI/fixture assertions. The npm script's config discovery issue is outside permitted paths (package config) and remains unmodified.
- `cd app && for i in 1 2 3 4 5; do npx vitest run src/server/engine/run-loops.test.ts src/server/engine/run-resume.test.ts; done` — **5/5 passes**; each run: 2 files passed, 13 tests passed.

The requested E2E harness support adjustment (initialize fixtures as git repositories) was made, but the full E2E suite was not rerun after it. Existing failures mean this integration is **not green**. Do not treat individual successful checks as a green overall QA result. No live provider calls were made; no credentials were inherited by the test server.
