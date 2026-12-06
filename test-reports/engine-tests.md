# Engine tests report — graph "whole-graph-is-done", run 1

## Command

```
cd app && npx vitest run src/server/engine
```

Note: `node_modules` was absent at start (same as the typecheck node), so `npm install` was run first, then the vitest command. No code was changed.

## Result

The directory filter ran **all 27 test files** in `src/server/engine/` in a single run; no individual-file reruns were needed. `run-all-kinds.test.ts` completed normally (3266 ms) — no timeout, so the documented retry was not required.

Final summary line:

```
Test Files  27 passed (27)
Tests       250 passed | 2 skipped (252)
Duration    36.23s
```

## Counts

| Metric | Value |
|---|---|
| Total tests | 252 |
| Passed | 250 |
| Failed | 0 |
| Skipped | 2 |

## Test files confirmed run (all 26 required + 1 extra)

- engine.test.ts ✓
- confined.test.ts ✓
- diff.test.ts ✓
- finish-guard.test.ts ✓
- gitflow.test.ts ✓
- github.test.ts ✓
- inspect.test.ts ✓
- podman.test.ts ✓ (22 tests, 2 skipped)
- run-all-kinds.test.ts ✓ (1 test, completed in 3266 ms)
- run-audit.test.ts ✓
- run-condition.test.ts ✓
- run-fork.test.ts ✓
- run-host-lanes.test.ts ✓
- run-join.test.ts ✓
- run-lanes.test.ts ✓
- run-legacy.test.ts ✓
- run-loops.test.ts ✓
- run-milestone.test.ts ✓
- run-reset.test.ts ✓
- run-restart.test.ts ✓
- run-resume.test.ts ✓
- run-review.test.ts ✓
- run-settings.test.ts ✓
- run.test.ts ✓ (22 tests)
- skills-engine.test.ts ✓
- worktree.test.ts ✓
- architect-control.test.ts ✓ (bonus, not in required list)

## Failed tests

None. No failing test names to quote.

## Skipped tests (exact names)

Both skipped tests live in the gated integration suite in `podman.test.ts` ("podman integration (GV_PODMAN_TESTS=1)", via `describe.skip` when `GV_PODMAN_TESTS=1` is unset or Podman is unavailable):

1. "two lane containers serve port 3000 simultaneously and are reachable through fresh host ports"
2. "background processes are gone after the container is removed"

## Notes

- ExperimentalWarning about SQLite appeared repeatedly (Node 22 experimental feature); non-blocking, warnings only.
- Verdict: approve — engine unit suite fully green; downstream nodes can rely on it.