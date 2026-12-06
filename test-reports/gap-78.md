# Coverage gaps 7 and 8

Added focused tests in `app/src/qa-gap-78.test.ts`, exercising the documented `acquireFileLock`/`LockHeldError` interface (normal acquisition and release, live contention, bounded wait, dead-owner recovery/temp cleanup, and ownership-safe release) plus `normalizeNodeRec` and `classifyModelFailure` from `run.ts`. Fixtures use fresh temporary directories and deterministic dead-PID tokens; no product files were changed and no tests were skipped.

## Focused commands

- `cd app && npx vitest run src/qa-gap-78.test.ts` — **passed**, 1 file / 7 tests.
- `cd app && npx vitest run src/qa-gap-78.test.ts --coverage` — **passed**, 1 file / 7 tests. Focused run shows `filelock.ts` at 75.34% statements / 72.09% branches / 50% functions / 88.46% lines; `run.ts` at 1.50% / 3.95% / 0.87% / 1.79% because this is not the full existing run-test suite. This command's aggregate is not the project baseline.

## Per-file before / after

| Source file | Before (upstream baseline) | After (focused coverage run) |
|---|---|---|
| `src/server/engine/filelock.ts` | 30.13% statements / 16.27% branches / 25% functions / 38.46% lines | 75.34% / 72.09% / 50% / 88.46% |
| `src/server/engine/run.ts` | 84.40% statements / 75.57% branches / 79.25% functions / 90.87% lines | 1.50% / 3.95% / 0.87% / 1.79%* |

*The post figures for `run.ts` are from the isolated new test file, which imports and executes only its selected exports; they are not comparable to a full-suite coverage run. Existing run tests were not rerun here. No claim of a decrease in full-suite coverage is intended.
