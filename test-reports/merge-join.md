# Merge Join — test reports (node: merge-reports)

Branch reports present in the merged tree's `test-reports/`:

- `client-tests.md` — client & shared: 376 tests, 376 passed, 0 failed (16 client files + 4 shared files)
- `server-tests.md` — server: 238 tests, 238 passed, 0 failed (14 files, engine tests excluded)
- `engine-tests.md` — engine: 252 tests, 250 passed, 2 skipped (gated Podman integration cases)

All three branch test reports are present. No merge conflicts.

## Join verification

The fork check failure (`cd app && npm test`, exit 127: `vitest: not found`) was caused by missing `node_modules` in the parent workspace. Fix: ran `npm install` in `app/` (no code changes).

Full suite re-run in the parent workspace: `cd app && npm test` (vitest run) — exit 0.

- Test files: 61 passed (61)
- Tests: 864 passed, 2 skipped, 0 failed (866 total) — consistent with the three branch totals (376 + 238 + 252)
- Duration: 37.71s

Verdict: approve.