> Superseded by FINAL.md (2026-12-06); historical record only.

# Next repair: HARN-TYPECHECK-QA-LIVE-TS2322

- **Stable ID:** `HARN-TYPECHECK-QA-LIVE-TS2322`
- **Classification:** Harness (QA/live-check script type error), confirmed actionable.
- **Tries:** No `repair-log.md` is present, so this issue has fewer than two recorded tries.

## Evidence and reproduction

`test-reports/current.json` records the official `cd app && QA_OUTPUT_DIR=/tmp/qa-all bash scripts/qa-run.sh all` run failing typecheck and build with `scripts/qa-live.ts(94,21): error TS2322: Type '4' is not assignable to type '5'.` The build runs `tsc -p . && vite build`; therefore the type error prevents `vite build` and leaves `app/dist` absent. The same report says the 10/50 official Chromium run was performed without `dist`; separately building the UI improved the result to 21–22/50 but still failed, so the type error is a distinct blocker, not an explanation for every browser failure.

Backlog reproduction command: `cd app && npm run typecheck`. I attempted it in this workspace, but it exited 127 (`tsc: not found`); dependencies are unavailable here. Thus the exact diagnostic is reproduced by the supplied current-run evidence, while a fresh local reproduction is blocked by this environment.

## Minimal fix

Inspect the type at `scripts/qa-live.ts:94` and align the numeric value `4` with the declared literal type `5` (or correct the declaration if `4` is the intended value). Keep the fix scoped to the QA script; do not change the type merely to silence checking without confirming intended behavior.

## Check

With app dependencies installed, run `cd app && npm run typecheck`, then `cd app && npm run build`. Both should pass and the build should produce `app/dist`. Run the documented QA suite afterward; this fix only removes the typecheck/build blocker and does not address the other independently confirmed failures.