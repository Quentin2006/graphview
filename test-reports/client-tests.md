# Client & Shared Unit Test Report

Node: client-tests ("whole-graph-is-done", run 1)

## Command
```
cd app && npx vitest run src/client src/shared
```

Note: `node_modules` was absent in this clone, so `npm install` was run first
(no code changes). Vitest v5.1.2 was used.

## Result

All 20 expected test files ran in a single directory-filter invocation — no
individual file fallback runs were needed.

- **Test files:** 20 passed (20 total) — src/client (16 files), src/shared (4 files)
- **Tests:** 376 passed, 0 failed, 0 skipped
- **Failing test names:** none
- Duration: 709ms

## Per-file counts

### src/client (16 files, 204 tests)
| File | Tests |
|---|---|
| container.test.ts | 7 |
| draft.test.ts | 5 |
| kinds.test.ts | 18 |
| layout.test.ts | 8 |
| markdown.test.ts | 30 |
| mentions.test.ts | 9 |
| notifications.test.ts | 25 |
| omarchyPalette.test.ts | 10 |
| panels.test.ts | 3 |
| proposalDiff.test.ts | 16 |
| resume.test.ts | 5 |
| runSettings.test.ts | 3 |
| shapes.test.ts | 11 |
| sidebarOrder.test.ts | 11 |
| theme.test.ts | 19 |
| timeline.test.ts | 24 |

### src/shared (4 files, 172 tests)
| File | Tests |
|---|---|
| graphdiff.test.ts | 22 |
| lanes.test.ts | 12 |
| settings.test.ts | 5 |
| validate.test.ts | 133 |

## Conclusion

All tests pass. No code was changed. Verdict: approve.