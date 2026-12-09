# Final QA report — flawless-hardening (2026-12-09)

Reproducible tree verification: `cd app && QA_SKIP_BROWSER_INSTALL=1 bash scripts/qa-run.sh all` completed with verdict **PASS** ([current.json](current.json)):

| Suite | Status | Counts |
|---|---|---|
| Typecheck | PASS | passed |
| Build | PASS | passed |
| Vitest (coverage run) | PASS | 1171 passed, 0 failed, 2 skipped / 1173 total (70.11% statements) |
| Chromium (Playwright) | PASS | 53 passed, 0 failed / 53 total (includes the @visual specs; the visual-grep subset also passes 4/4 standalone) |

Additional gates run separately on this tree:

- Podman-gated integration (`GV_PODMAN_TESTS=1 npx vitest run src/server/engine/podman.test.ts`): **36 passed**.
- Live smoke with `opencode-go/muse-ember-1.1-free`: real Architect proposed a 1-node graph via tool calls, proposal approved, node ran in its lane container to `done`, output file verified (`smoke.txt` = "ok"), token usage mirrored (5161 tokens). This caught and fixed a real bug: pi-ai sent `reasoning_effort: "none"` for this model, which the endpoint rejects (400) — sanitized to omit the parameter.

The 2 Vitest skips are the environment-gated Podman tests (green when `GV_PODMAN_TESTS=1`).

Not verified by these suites: hosted GitHub CI (runs on this PR — see the PR checks), and browser-compatibility beyond headless Chromium (the local Playwright browser was symlinked from another installed Chromium build due to a broken local download cache; CI installs its own).
