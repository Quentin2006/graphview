# Final QA report — whole-graph-is-done

## Reproducible tree verification

`cd app && bash scripts/qa-run.sh all` completed with verdict **PASS**. Its suite results are recorded in [current.json](current.json):

| Suite | Status | Counts |
|---|---|---|
| Typecheck | PASS | passed |
| Build | PASS | passed |
| Vitest | PASS | 973 passed, 0 failed, 2 skipped / 975 total |
| Chromium | PASS | 50 passed, 0 failed, 0 skipped / 50 total |
| Visual | PASS | 11 passed, 0 failed, 0 skipped / 11 total |

The Vitest skips are the environment-gated Podman tests. This report records test-run outcomes only; the visual-suite count is not an image quality assessment.

## Not verified

- Hosted GitHub CI has not run.
- The signed-in live smoke is **BLOCKED** (no isolated account).
- The 22 screenshots are captured CI artifacts with no vision-model review.
