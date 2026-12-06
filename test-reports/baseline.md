# QA Baseline — graph "whole-graph-is-done" (run 11, recovery/repair)

Generated from the current checkout only. No code was changed by this node; no `npm install`
fallback was used (`npm ci` was run instead), and no stale branch reports were relied on — every
number below comes from a fresh run in this clone's `app/` at the commit below.

---

## Checkout / ancestry

| Fact | Value |
|---|---|
| Branch | `gv/whole-graph-is-done/l/qa-baseline` |
| HEAD | `3e3d30638a9da2979d0a58c829daa60c416b432c` ("Graphview: whole-graph-is-done/triage") |
| HEAD tree | `923c124b7b05a3fb90bd884efbc7f2db0981fd78` |
| Merge-base with `origin/main` | `ef941f6799fe8d8e8f03942f6e3390f24753e4a0` |

### Ancestors of HEAD (verified with `git merge-base --is-ancestor`)

Ancestors present in this checkout's history: `b4584ca`, `8711a0d`, `bcd1a01`, `5649767`,
`5c87474`, `6583138`, `fd62ed1`.

Not ancestors of HEAD: `d03f41d`, `32283be`, `375732d`, `a0a2b4d`, `60b6c66`, `c06d3fe`,
`57fbdbf`, `b3689db`, `d61e66d`, `b61b850`.

### Model-refresh merge — NOT in this ancestry

The model-refresh merge is `d03f41d` ("Merge pull request #22 from
Quentin2006/gv/waht-nodes-do-have/main" — *"Refresh models: live model lists + image
auto-detection (graph is-there-way-you)"*). `git merge-base --is-ancestor d03f41d HEAD`
returned **exit 1** — it is **not** an ancestor of HEAD. The only refresh-related merge that
IS an ancestor is `fd62ed1` ("Merge GitHub main into the graph branch", exit 0), but its
refresh content is a join-lane refresh, not a model refresh.

**Coverage gap recorded:** the server-side model-refresh feature is absent from this
checkout. `origin/main`'s engine tree contains `model-refresh.ts`, `live-models.ts`,
`live-models-others.ts`, `models-cache.ts`, `models-cache.test.ts`, and `origin/main`'s
client tree contains `modelRefreshText.ts` / `modelRefreshText.test.ts` — but HEAD's trees
contain none of them. HEAD has no `POST /api/models/refresh` endpoint (grep over
`app/src/server/settings-api.ts` and `app/src/server/app.ts` finds no refresh route; the only
refresh route is the Podman status re-check at `app.ts:840`, `detectPodman(undefined,
c.req.query("refresh") === "1")`). HEAD does carry a client-side cache refresh only:
`app/src/client/settingsApi.ts:102` `export function refreshModels(): Promise<void> { return
load(true); }`, consumed by `SettingsDialog.tsx` (import line 9, call line 182).

---

## Environment

- Node: **v22.20.0** (repo requires >= 22.19 — satisfied).
- Dependencies installed via `npm ci` (clean install, not `npm install`): **added 183
  packages, audited 184 packages in 2s**, 28 packages looking for funding, **found 0
  vulnerabilities**.

---

## Check results (all run in `app/` at HEAD `3e3d306`)

### Typecheck — `npm run typecheck` (`tsc -p .`)

- **PASSED** — exit 0, no error output. No errors to quote.

### Build — `npm run build` (`tsc -p . && vite build`)

- **PASSED** — exit 0. vite v8.3.8, **88 modules transformed**, **✓ built in 229ms**.
- Output sizes: `dist/index.html` 2.86 kB (gzip 1.07 kB); `dist/assets/index-c1n_Q8SN.css`
  89.61 kB (gzip 15.69 kB); `dist/assets/index-BSNREVdQ.js` **719.58 kB** (gzip 229.89 kB).
- Non-blocking warnings present (did not fail the build), quoted verbatim:
  1. Chunk-size warning: `(!) Some chunks are larger than 500 kB after minification. Consider:
     - Using dynamic import() to code-split the application
     - Use build.rolldownOptions.output.codeSplitting to improve chunking:
     https://rolldown.rs/reference/OutputOptions.codeSplitting
     - Adjust chunk size limit for this warning via build.chunkSizeWarningLimit.`
  2. Module-level directive warning: `[MODULE_LEVEL_DIRECTIVE] The semantics of the module
     level directive "use no memo" in "node_modules/react-compiler-runtime/dist/index.js" may
     not be preserved when bundling.` at `node_modules/react-compiler-runtime/dist/index.js:14:1`
     (`14 │ "use no memo";`).

### Tests — `npm test` (`vitest run`)

- **Test Files:** 61 passed (61)
- **Tests:** **864 passed | 2 skipped (866)** — **0 failed**
- **Duration:** 35.29s (tests 88%, transform 5%, import 5%, setup 2%)
- Start at 23:50:22.

#### Exact failures: NONE

There are **0 failing tests**. No failing test names to quote — the suite is fully green.

#### The 2 skipped tests (gated, not failures)

Both skipped tests live in `src/server/engine/podman.test.ts` and are gated by
`GV_PODMAN_TESTS=1` + Podman availability (`const integration = process.env.GV_PODMAN_TESTS
=== "1" && await podmanAvailable() ? describe : describe.skip;`). Verbatim names:

1. `"two lane containers serve port 3000 simultaneously and are reachable through fresh host ports"`
2. `"background processes are gone after the container is removed"`

These are intentional gated integration cases, not failures — no fix needed.

#### Informational stderr (not failures, quoted verbatim)

Deliberate negative-case stderr from passing tests, plus runtime warnings:

- `run view failed for graph "add-dark-mode": Cannot read properties of undefined (reading 'runView')` (from `src/server/api.test.ts` > API > "removes the new graph folder and meta.json when the Architect cannot start")
- `run view failed for graph "recipe-app-v1": Cannot read properties of undefined (reading 'runView')` (same test)
- `(node:…) ExperimentalWarning: SQLite is an experimental feature and might change at any time` (repeated across workers)
- settings/skill validation warnings from `src/server/providers.test.ts` ("settings file" > "an explicit architectModel wins over the legacy default; garbage is dropped") and `src/server/settings-api.test.ts` ("isolation settings and Podman status" > "persists only non-default run settings and ignores reviewRounds/reviewModel and bad values in an old settings.json").

These are expected stderr from passing tests, not failures.

---

## Consistency with branch reports (not stale)

The existing branch test reports (`test-reports/client-tests.md`,
`test-reports/server-tests.md`, `test-reports/engine-tests.md`,
`test-reports/typecheck-build.md`, `test-reports/docs-consistency.md`,
`test-reports/triage.md`, `test-reports/merge-join.md`, `test-reports/FINAL.md`) are
consistent with this checkout's totals and were **not** used as the baseline source — the
baseline is the fresh full-suite run above. Their totals (376 + 238 + 252 = 866) match the
current 866-total run (864 passed + 2 skipped).

### Verdict

**approve** — typecheck, build, and test all pass; 0 failing tests; the only anomalies are
the 2 gated Podman skips and informational stderr, both preserved above.