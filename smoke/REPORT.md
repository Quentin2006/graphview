# Live smoke report — node kinds and edge types

Evidence: contents of `smoke/*`, the upstream node summaries, and the graph definition in `.graph/node-inventory-view/graph.json`. All files were inspected directly by `smoke-report`; only `app/.gitignore` is modified outside `smoke/` and that change came from `preflight`, not from this report.

## Agent node + automatic retry — PASS
`smoke/seed.md` is exactly `SEED-OK` / `This file seeds the Graphview smoke test.`, `smoke/.retry-marker` exists (created by the check on its first, deliberately failing attempt), and smoke-seed's summary says "saw the deliberate first-attempt retry failure" and that the file stayed correct on the retry.

## Command node — PASS
`smoke/cmd.txt` contains exactly `CMD-OK`; smoke-cmd's summary reports exit 0, and the command only ran after `smoke/seed.md` was available.

## Fork edges and branch isolation (agent and command branch roots) — PASS
`smoke/merge/left.md` is `LEFT-OK` (written by the agent branch root `merge-left`) and `smoke/merge/right.txt` is `RIGHT-OK` (written by the command branch root `merge-right`). Each branch's declared check verified the sibling's file was absent (`merge-left` checked `smoke/merge/right.txt`, `merge-right` checked `smoke/merge/left.md`), and both files coexist after `merge-join`, so both branch roots were isolated worktrees and both branches merged.

## Nested fork + clean merge-all join — PASS
`smoke/nested/a.txt` is `NEST-A` (`nest-a`) and `smoke/nested/b.txt` is `NEST-B` (`nest-b`), each written by a forked command branch of `merge-left` whose check required the sibling file to be absent; both are present after the joins. The inner `nest-join` is a clean `merge-all` over two distinct files (no conflicting outputs), no repair/resolver handoff was reported for it, and its declared check (which also requires `LEFT-OK` from `merge-left`) passed. No upstream summary explicitly names `nest-join`; the evidence for "no LLM" is the absence of any resolver report for that join plus the clean, disjoint outputs and passing check.

## Merge-all join with conflict resolver — PASS
`smoke/merge/shared.md` is exactly two lines, `LEFT` then `RIGHT`, with no conflict markers; `smoke/merge/left.md`, `smoke/merge/right.txt`, `smoke/nested/a.txt` and `smoke/nested/b.txt` are all present. The merge-join summary lists the conflicted file (`smoke/merge/shared.md`), all changed files reported by the merge (`smoke/merge/left.md`, `smoke/merge/right.txt`, `smoke/merge/shared.md`, `smoke/nested/a.txt`, `smoke/nested/b.txt`), the branches merged (`merge-left`, `merge-right`), and states that nothing outside `smoke/` was touched by the merge. The only unrelated modification in the working tree, `app/.gitignore`, is the preflight workaround described below.

## Pick-one join picked by an agent — PASS
`smoke/pick-agent/choice.md` contains exactly `VARIANT X` / `CORRECT`. `pick-agent-join`'s summary states it read both branch worktrees, picked `pick-x` because it held `CORRECT` while `pick-y` held `WRONG`, and merged without conflicts; no `WRONG` or `VARIANT Y` text remains in the parent file.

## Normal edges carrying files between nodes — PASS
`smoke/cmd.txt` reached the forked branch roots via `smoke-cmd`; `smoke/merge/left.md` reached the nested branches; `smoke/nested/a.txt` and `smoke/nested/b.txt` reached `nest-join` and then `merge-join`; `smoke/merge/shared.md` reached `pick-x`/`pick-y` via fork and the chosen file reached `pick-agent-join`; `smoke/seed.md`, `smoke/cmd.txt`, the merge/nested files and the picked file reached `smoke-report` through explicit normal edges. Each downstream node's inputs were present with the expected contents, and checks (such as `merge-left` reading `smoke/cmd.txt` and `pick-x`/`pick-y` reading `smoke/merge/shared.md`) confirm the files crossed the edges.

## Coverage notes (not smoke failures)
- Pick-one picked by the user is deliberately NOT part of this live run, so the run never pauses for a human. It is covered by unit tests in the repo that the following audit nodes extend.
- The preflight node changed `app/.gitignore` from `node_modules/` to `node_modules` as a workaround (see the preflight summary: "ignore linked node_modules symlinks"). Consequently, the live run did NOT exercise the engine's own handling of linked `node_modules` symlinks in fork worktrees; the engine audit addresses that properly.

## Surprising observations
- No join that should have been clean needed an LLM: `nest-join` completed without a resolver handoff. The only resolver invocation was the intentional `smoke/merge/shared.md` conflict.
- Leftover files with special purpose: `smoke/.retry-marker` is expected (proof of the deliberate first-attempt failure), and `smoke/merge/shared.md` contains both branches' lines rather than a single choice, also expected. No stray branch outputs (e.g. `VARIANT Y` text) remain.
- `app/.gitignore` is modified in the working tree, but by preflight before the smoke files were created, not by any join or merge; it is the documented workaround above, and the milestone that follows commits smoke files separately.
- There is no separate upstream summary for `nest-join`, so its behaviour is inferred from file contents, its passing check, and the absence of a resolver report rather than from an explicit statement.

SMOKE: PASS
