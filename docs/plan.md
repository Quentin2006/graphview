# Graphview MVP plan

Status: implemented. The previous, larger v1 lives in the git tag `v1-full`.

## Goal

Shrink Graphview to the smallest useful thing: chat with the Architect, propose a graph, apply it, run the nodes (dependency order, a few at a time), and let nodes ask the user questions. Nodes edit the project folder directly; the user reviews with `git diff` and commits. Then use Graphview on its own repo to add back only what proves necessary.

## Kept

- Architect chat per graph: read-only confined tools, `propose_graph`, validation. Apply writes `.graph/<name>/graph.json`; no git commit. Discard stays available.
- Validator: no cycles, inputs produced upstream, parallel nodes cannot share outputs, safe relative paths and ids.
- Run: one durable Pi Durable task per graph, dependency scheduler with parallel cap (default 2), survives restart.
- Node: prompt + input contract + upstream summaries; tools are the coding tools, `ask_user` and `submit_output`. Node cwd is the project folder.
- `submit_output`: every literal output exists, every glob matches a safe file, optional check command; status + summary + recorded files commit atomically. A replay of an already-done node returns its recorded result without re-running the check. Retry clears failure/submission state, marks the node waiting and tells its next first message to inspect and repair the files already on disk.
- Command gate: block git history/branch/worktree commands; hold `rm -rf`, `curl | sh`, `npm publish`; check both the raw command and the unwrapped `bash -c`/`eval` string; check commands go through the gate (blocked fails the node, held needs Allow).
- Command lock for install/test/build and for submit checks: one at a time per graph.
- Own credentials and settings (`~/.config/graphview`), database under `~/.local/share/graphview`, 127.0.0.1 with Host/Origin checks, `npm run login -- anthropic` inside `app/`.
- UI: read-only canvas with status colors, Architect chat with Apply/Discard, node panel (live conversation, answer/allow/deny, Retry), Run/Pause, small "needs you" list, simple graph switcher.

## Removed

- Git workflow: worktrees, graph/node branches, app commits of graph.json or node output, cherry-pick/apply/revert, trailers, git-intent recovery, repository git lock, pruning.
- Checkpoints, stale re-runs and stale computation for live edits, `flag_spec_issue`.
- Multi-project: registry, home screen, fork, archive, cross-graph inbox, `/api/poll`. One project per server (`PROJECT_DIR`, default `process.cwd()`), several graphs per project as a list.
- UI: proposal diff preview overlay, edge panel, model picker, contract/prompt editing, fixture views.
- `spike/`, fixture runstate and conversation views, `docs/mockup.html`, duplicated test harnesses.

## Trade-off

Nodes share the folder, so the app cannot prove a node only touched its own files, and one node's half-written file can break another's check. Kept mitigations: non-overlapping outputs, command lock, and the user's `git diff` review. The app never commits.

## Bootstrap

1. Run Graphview with `PROJECT_DIR` set to this repo.
2. Create a graph with one small goal.
3. Apply the Architect's proposal.
4. Run it, answer the "needs you" items, retry failures.
5. Review `git diff` and commit the result yourself.

## Verification

`cd app && npm test && npm run typecheck && npm run build` must pass. Tests use a faux model in a plain temp folder (not necessarily a git repo): propose → apply writes graph.json without a commit; a three-node graph with cap 2 runs B and C in parallel with serialized checks; SIGKILL just before and just after the completion commit; `ask_user` across restart; failed check → Retry keeps edits; gate blocks git commit/reset/clean/worktree/update-ref including `git -C`, `GIT_DIR=` and `bash -c`, and holds wrapped risky commands; a blocked check command fails the node.

## Done criteria

Tests, typecheck and build pass; the MVP flow works on a throwaway repo and on Graphview's own repo; `run.ts` is well under the old size with no worktree/branch/revert code; no commit on main carries a real email address.
