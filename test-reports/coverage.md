# Coverage measurement

Command: `cd app && npm run test:coverage` (Vitest v5.1.2, v8 provider). The initial invocation could not start because dependencies were absent (`vitest: not found`); after `npm ci` (198 packages, audit: 0 vulnerabilities), the coverage run completed successfully.

## Suite result / baseline status

- Test files: **61 passed**.
- Tests: **864 passed, 2 skipped, 0 failed** (866 total); skips are the gated Podman integration cases.
- Duration: 36.05s.
- Baseline comparison: matches upstream `test-reports/baseline.md` (864 passed + 2 skipped, no failures). No regression indicated.

## Aggregate coverage

| Metric | Coverage |
|---|---:|
| Statements | 70.55% |
| Branches | 61.29% |
| Functions | 56.89% |
| Lines | 76.24% |

By area: client 39.37% statements / 31.78% branches / 24.96% functions / 43.51% lines; server 83.89% / 77.60% / 76.35% / 91.32%; server/engine 84.49% / 74.97% / 82.63% / 90.71%; shared 96.56% / 92.19% / 99.39% / 98.72%.

Coverage is source-only, as configured in `app/vite.config.ts`; uncovered production files with meaningful contracts are ranked in `test-reports/coverage-gaps.md`. Percentages are this run's measurement, not a comparison against an earlier coverage artifact (none supplied).
