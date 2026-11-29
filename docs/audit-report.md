# Node kinds and fork edges — final audit report

Verification date: final verification run of graph `node-inventory-view`.

## Verification commands and results

`cd app && npm test && npm run typecheck && npm run build` was executed **twice**,
unattended, with the same result both times:

| Run | Tests | Typecheck | Build |
| --- | --- | --- | --- |
| 1 | 29 files, 475 tests passed (33.4 s) | pass | pass (only Vite chunk-size / `"use no memo"` warnings) |
| 2 | 29 files, 475 tests passed (39.5 s) | pass | pass |

No test was skipped, focused or given a raised timeout. No test requires a
human: user-pick questions are answered by directive test models or the engine
API, and approval is answered through the harness. No flaky test was observed
between runs; the engine's delayed wake/poke is used to remove a scheduler race
rather than by extending timeouts.

## Live smoke results (`smoke/REPORT.md`)

The live report ends with `SMOKE: PASS`. Per feature:

| Feature | Smoke result |
| --- | --- |
| Agent node + automatic retry | PASS — `seed.md` correct after a deliberately failing first check; `.retry-marker` proves the retry; summary reports it. |
| Command node | PASS — `cmd.txt` is `CMD-OK`, exit 0, ran after its input was available. |
| Fork edges, agent and command roots | PASS — `left.md`/`right.txt` produced in isolated worktrees; each root's check confirmed the sibling file absent; both coexist after the join. |
| Nested fork + clean merge-all join | PASS — `nested/a.txt`, `nested/b.txt` produced in isolated nested worktrees; `nest-join` passed its check with no resolver handoff (inferred from file contents and absence of resolver report, not an explicit upstream summary). |
| Merge-all join with conflict resolver | PASS — `merge/shared.md` resolved to `LEFT` then `RIGHT` with no markers; all branch outputs present; summary lists the conflict, changed files and branches. |
| Pick-one picked by an agent | PASS — `pick-agent/choice.md` is `VARIANT X` / `CORRECT`; picker chose `pick-x`, no losing variant remains. |
| Normal file edges | PASS — inputs tracked across agent, command, fork, nested join, pick-one and the final reporting node, confirmed by contents and checks. |

Coverage limits in the live run: **pick-one by user was not smoke-tested** (the
run must not pause for a human; it is exercised by unit tests), and the linked
`node_modules` symlink case was not smoke-tested because `preflight` changed
`app/.gitignore` from `node_modules/` to `node_modules` as a workaround. The
engine fix is covered by unit tests with the original `node_modules/` rule.

## Unit test coverage by node kind and edge type

### Node kinds

- **Agent**: `src/server/engine/run.test.ts` (lifecycle, retry, ask_user,
  restart/SIGKILL, pause, check locking), `run-resume.test.ts` (conversation
  continuation, fresh retry, transient model resumes), `run-legacy.test.ts`
  (old graphs default to agent), `run-audit.test.ts` (attempts, uncommitted /
  binary / unicode inputs, failure isolation, source edge cases), and
  `run-all-kinds.test.ts` (agent in the mixed graph).
- **Command**: `run-fork.test.ts` and `run-audit.test.ts` (exit code, output tail,
  held command via Deny, `timeoutSec` kills the process group, command as fork
  root, no LLM), `run-all-kinds.test.ts`. Validator coverage in
  `src/shared/validate.test.ts` (required/forbidden fields, defaults).
- **Join**: `run-join.test.ts` (merge-all conflicts/resolver, pick-one agent and
  **user** choices, invalid/unknown answers, second pick, restart with a pending
  question), `run-fork.test.ts` (nested joins, worktree cleanup),
  `run-audit.test.ts` (check failure to resolver, user-edit conflict),
  `run-all-kinds.test.ts` (clean nested join, conflicting join, both picks),
  `worktree.test.ts` (mode-aware merge, file↔directory replacement, symlink
  exclusion). Validator coverage for group shape and nesting.
- **Milestone**: `run-milestone.test.ts`, `run-join.test.ts`, and
  `run-audit.test.ts` (held approval Allow/Deny, graph vs working-tree scope,
  nothing to commit, gitignored files, missing git identity, commit replay),
  `run-all-kinds.test.ts` (approved and unapproved milestones, user edits left
  uncommitted under graph scope). Validator coverage of forbidden outputs/check/
  `maxAttempts`.
- **Pick-one by user**: **unit tests only** — `run-join.test.ts` tests the exact
  options array, choosing the other branch, rejecting an out-of-options answer,
  rejecting an unknown `pick_branch` id, double-pick safety and restart with a
  pending question; `run-all-kinds.test.ts` tests a full graph with a user pick;
  `src/client/kinds.test.ts` and `kinds.ts` cover the selectable options UI
  including old-run fallbacks. No smoke/live evidence exists for this path.

### Edge types

- **Normal edges**: `run.test.ts` (input handoff and checks), `run-all-kinds.test.ts`
  (files cross every kind), validator coverage of input coverage and overlap.
- **Fork edges**: `run-fork.test.ts`, `run-audit.test.ts`, `worktree.test.ts`
  (snapshots, isolated worktrees including nested groups, uncommitted/binary/
  unicode paths, linked `node_modules`, Pause/Run worktree reuse, branch
  deletion/rename), `run-all-kinds.test.ts`; validator coverage in
  `src/shared/validate.test.ts` (1/2/3 branches, second parent, workspace
  conflicts, sibling/cousin overlap, dangling nodes, outside consumers).
- **Join edges into a join** are validated and exercised by the same join tests,
  including the join's parent-workspace check after merge.

Other shared/UI coverage: `validate.test.ts` has 94 tests (graph shape, fork
groups, joins, overlap, kind fields, paths, duplicate edges, empty graph);
`src/client` has 79 tests (`kinds.test.ts`, `layout.test.ts`, `Canvas`, panels,
timeline, markdown, resume, notifications).

## Bugs found and fixed (one line each)

| # | File | Fix |
| --- | --- | --- |
| 1 | `app/src/shared/runstate.ts` | Added `options?: string[]` to `LiveInboxItem` so the engine's `ask_user` options are typed for UI/consumers, and removed the now-unneeded cast in `app/src/client/Panels.tsx`. |
| 2 | `app/src/server/engine/worktree.ts` | Engine-linked dependency symlinks (remembered by `linkDeps` or discovered by scanning for links outside the worktree, restart-safe) are excluded from snapshots, `changedFiles`, `diffStat`, and merge changed/conflict lists, so `node_modules/` gitignore does not merge them back as files. |
| 3 | `app/src/server/engine/worktree.ts` | `mergeInto` now applies blob modes from `ls-files -s` (executable bits and symlinks) and clears file/directory ancestors on file↔directory replacement. |
| 4 | `app/src/server/engine/run.ts` | `answerQuestion` rejects an answer outside a constrained question's `ask_user` options and leaves the question pending; `InboxRec.options` exposes those options in the run view. |
| 5 | `app/src/server/engine/run.ts` | Scheduler wake after `submit_output` plus a delayed repeat poke closes the race where a fast completion during a committing scheduler pass missed the numbered poke and left downstream nodes waiting. |
| 6 | `app/src/shared/validate.ts` | Duplicate edges (same `from`/`to`, regardless of `fork`) are now validation errors naming both nodes. |
| 7 | `app/src/client/*` (`Canvas.tsx`, `layout.ts`, `Panels.tsx`, `Sidebar.tsx`, `kinds.ts`) | UI now shows live attempt counts, branch workspaces, join merged/conflict/pick state, zero-commit and approval/scope for milestones, bounded command output tails, selectable pick options, and correctly parses held milestone commits instead of mislabelling them as held commands. |
| 8 | `app/src/server/engine/prompt.ts`, `join.ts` | Architect/join prompts now accurately describe check-failure resolvers, clean joins without an LLM, and user picks via `ask_user` options with invalid answers rejected. |

## Spec changes (`docs/node-kinds.md`)

1. Documented that an empty graph is valid; the validator and UI already treat
   it that way (the spec was silent, so the spec — not the code — was changed).
2. Documented that duplicate edges are rejected regardless of `fork` (the task
   requires it; the spec was silent).
3. Clarified that `timeoutSec` is a finite number (fractional values are valid),
   matching the existing validator, while `maxAttempts` remains an integer.
4. Documented that linked `node_modules` symlinks are excluded from snapshots,
   changes and merges even when `.gitignore` only ignores directories, so they
   never land in parent workspaces or merges.
5. Documented mode-preserving merges (`100755`/`120000`) and file↔directory
   replacement, as implemented.
6. Documented `LiveInboxItem.options` and the UI fallback behaviour, and that
   out-of-options answers are rejected.

`app/src/shared/types.ts` needed no changes: all kind fields were already
declared. `docs/node-kinds.md` remains the contract; the normal+fork pair
between one source and one target is invalid both via duplicate edges and via
the fork-root incoming-edge rule, which is consistent with the spec's workspace
rules.

## Still NOT covered / open issues

- No **live smoke** of pick-one by user (would require a human), of linked
  `node_modules` with the original `node_modules/` gitignore rule, or of a
  held command requiring Allow in a real interactive session; these rest on
  unit tests.
- No test proves 100% correctness. Model-driven behaviour depends on a model
  following its prompt; tests use directive/faux models. Simultaneous user
  edits to a parent workspace during a join are explicitly outside Graphview's
  control. A SIGKILL between applying a branch and durably recording the merge
  can re-apply that branch after restart (documented crash window).
- The smoke inference that `nest-join` used no resolver is based on file
  contents and absence of a resolver report, not an explicit upstream summary.
- The Vite build emits chunk-size and `"use no memo"` directive warnings; the
  build succeeds and these are not correctness failures.
- `app/.gitignore` remains changed to `node_modules` (preflight workaround),
  ignoring both directory and symlink forms. The engine fix makes this
  workaround unnecessary for forks; changing it back was left to the user
  because preflight owns that file.
- The upstream typo in `GraphNode.model`'s doc comment ("Allowed on agent,
  command (forbidden) and join") is harmless but uncorrected: shared types are
  otherwise unchanged and the validator/spec are explicit about the rule.
