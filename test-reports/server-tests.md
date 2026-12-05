# Server tests report — node "server-tests" (graph "whole-graph-is-done", run 1)

## Command run

Dependencies were absent in this clone (`node_modules` was missing), so I ran `npm install` in `app/` first, then:

```
cd app && npx vitest run src/server --exclude 'src/server/engine/**'
```

Exit code: **0**. The `--exclude` flag worked without error and no engine tests ran (confirmed: none of the `src/server/engine/*.test.ts` files appeared in the output).

## Result summary

- **Test files:** 14 passed (14 total)
- **Tests:** 238 passed, **0 failed**, **0 skipped**
- Duration: 6.84s

## Files that ran (all required files confirmed)

| File | Tests | Status |
|---|---|---|
| src/server/api.test.ts | 25 | ✓ passed |
| src/server/architect-guide.test.ts | 5 | ✓ passed |
| src/server/architect-run-command.test.ts | 6 | ✓ passed |
| src/server/architect-skills.test.ts | 4 | ✓ passed |
| src/server/browse.test.ts | 13 | ✓ passed |
| src/server/chat-items.test.ts | 18 | ✓ passed |
| src/server/graph-models.test.ts | 30 | ✓ passed |
| src/server/omarchy.test.ts | 15 | ✓ passed |
| src/server/projects-api.test.ts | 8 | ✓ passed |
| src/server/projects.test.ts | 8 | ✓ passed |
| src/server/providers.test.ts | 23 | ✓ passed |
| src/server/settings-api.test.ts | 27 | ✓ passed |
| src/server/skills.test.ts | 25 | ✓ passed |
| src/server/uploads.test.ts | 31 | ✓ passed |

All 14 required test files ran; the totals sum to 238.

## Failing tests

**None.** No failing test names to quote — the run was fully green.

## Notes (informational, not failures)

- stderr output during the run included deliberate negative-case stderr lines that tests intentionally trigger (e.g. `run view failed for graph "add-dark-mode": Cannot read properties of undefined (reading 'runView')`, `run view failed for graph "recipe-app-v1": ...`, and settings/skill validation warnings). These are expected stderr from passing tests, not failures.
- Node emitted `ExperimentalWarning: SQLite` warnings — informational only.

## Code changes

None. No code was changed; only `npm install` was performed to make the runner available.