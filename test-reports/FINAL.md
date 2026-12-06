# Final QA report — whole-graph-is-done (run 1)

## Current verified results

The upstream final checkout verification in [e2e-green.md](e2e-green.md) passed the required browser chain: `cd app && npx tsc -p . && npx vitest run && npm run e2e`.

- TypeScript: passed.
- Vitest: **73 files passed; 973 passed, 2 skipped / 975 total**. The two skips are exactly the GV_PODMAN_TESTS-gated Podman integration cases.
- Chromium Playwright: **50 passed, 0 failed, 0 skipped, 0 retries**.
- This node freshly verified `bash app/scripts/qa-run.sh coverage`: **PASS**, real Vitest JSON output, 973 passed / 0 failed / 2 permitted gated skips / 975 total. Coverage: statements 72.54%, branches 64.39%, functions 61.11%, lines 78.17%. Fresh verdict is in [current.json](current.json).
- Nightly Firefox smoke selection was verified with Playwright `--list`: **2 tests in 2 files**, both tagged `@smoke`.
- actionlint passed all three workflow files (`ci.yml`, `nightly.yml`, `package.yml`) with no diagnostics.

## Not verified

- Hosted GitHub CI has not run yet.
- Signed-in live smoke was **BLOCKED** (no isolated account).
- Visual screenshots were captured, but the image review was not done by a vision model (nor should image capture be treated as visual approval).
- Real Podman integration was not run in this environment; those two tests are explicitly gated and are the only permitted skips.

## History

Older blocked/failed reports and diagnostic attempts are historical only, not current status: the earlier `FINAL.md` described missing dependencies, broken Vitest reporting, and failed browser suites; `e2e-green.md` records intermediate failures before repairs. The final upstream run and fresh QA coverage run above supersede those historical outcomes. See `e2e-green.md` for detailed diagnosis and run history.
