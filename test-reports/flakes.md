# run-all-kinds timeout recheck

## Environment and commands

- Checkout HEAD: `744a908a42eabeb0fd6bdeadfb8a1a9fcc6e8df6`; Node `v22.20.0`, npm `10.9.3`; Vitest `5.1.2`.
- Dependencies installed with `cd app && npm ci` (183 packages added; audit 0 vulnerabilities).
- No test files or timeout settings were modified. The target is `app/src/server/engine/run-all-kinds.test.ts`.
- Target command: `cd app && npx vitest run src/server/engine/run-all-kinds.test.ts --reporter=dot`.
- Concurrent-load procedure: for each of five repetitions, started `npx vitest run --reporter=dot` as a separate Vitest full-suite load process concurrently with the target command above. Target was measured separately. Load process was waited/reaped; its cap was 120s, then TERM/KILL escalation. No process remained.
- Full-suite command: `cd app && npm test -- --reporter=dot`.

## Results

Target run alone, five repetitions (wall elapsed; exit; Vitest test duration):

| # | elapsed | exit | test duration | result |
|---|---:|---:|---:|---|
| 1 | 2.682s | 0 | 2.31s | 1 passed |
| 2 | 2.669s | 0 | 2.31s | 1 passed |
| 3 | 2.583s | 0 | 2.23s | 1 passed |
| 4 | 2.649s | 0 | 2.29s | 1 passed |
| 5 | 2.631s | 0 | 2.26s | 1 passed |

Target with concurrent Vitest full-suite load, five repetitions:

| # | target elapsed | target exit/result | Vitest duration | load exit |
|---|---:|---|---:|---:|
| 1 | 3.816s | 0; 1 passed | 3.42s | 1 |
| 2 | 3.797s | 0; 1 passed | 3.42s | 0 |
| 3 | 4.059s | 0; 1 passed | 3.68s | 0 |
| 4 | 3.773s | 0; 1 passed | 3.41s | 0 |
| 5 | 3.896s | 0; 1 passed | 3.53s | 0 |

Load run #1 exited 1 while target passed. Exact failure could not be captured: load process stdout/stderr were intentionally redirected to `/dev/null` by the bounded load harness. This is an ancillary concurrent-load failure, not a target test failure; remaining four load runs exited 0. There was no timeout in any run.

Full suite, three repetitions (`npm test -- --reporter=dot`):

| # | elapsed | exit | result | Vitest duration |
|---|---:|---:|---|---:|
| 1 | 34.601s | 0 | 61 files passed; 864 passed, 2 skipped | 34.33s |
| 2 | 34.846s | 0 | 61 files passed; 864 passed, 2 skipped | 34.56s |
| 3 | 35.192s | 0 | 61 files passed; 864 passed, 2 skipped | 34.91s |

The two skipped tests are the existing gated Podman integration cases. Each full-suite run emitted the same informational stderr lines: `run view failed for graph "add-dark-mode": Cannot read properties of undefined (reading 'runView')` and the analogous `recipe-app-v1` line. They did not fail tests or change exit status. No exact test failures occurred in target or full-suite runs.

## Conclusion / reproducibility

The intermittent timeout was not reproduced: 5/5 isolated target executions and 5/5 target executions under competing Vitest load passed, with target wall times 2.583–2.682s isolated and 3.773–4.059s under load. All three full suites passed. The one concurrent full-suite load process exited 1, but its diagnostics were not retained, so its cause is undetermined and should not be represented as a test failure. Repeat from `app/` using the commands and paired-load procedure above; the test timeout was not changed.