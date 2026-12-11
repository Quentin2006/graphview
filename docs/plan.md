# Graphview MVP plan

Status: implemented. The previous, larger v1 lives in the git tag `v1-full`. `docs/node-kinds.md` is the contract for the added node kinds and fork edges.

## Goal

Shrink Graphview to the smallest useful thing: chat with the Architect, propose a graph, apply it, run the nodes (dependency order, a few at a time), and let nodes ask the user questions. Then add back only what proves necessary: deterministic command nodes, isolated alternatives via forks, joins that bring them back, and milestone commits.

## Kept

- Architect chat per graph: read-only confined tools, `propose_graph`, validation. Apply writes `.graph/<name>/graph.json`; no git commit. Discard stays available.
- Validator: no cycles except a condition's route back-edge to an ancestor in the same fork scope (every other cycle is rejected), inputs produced upstream, parallel nodes cannot share outputs, safe relative paths and ids. Knows the four node kinds (`agent`, `command`, `join`, `milestone`), fork groups, workspace placement and the branch overlap exception.
- Run: one durable Pi Durable task per graph, dependency scheduler with parallel cap (default 2), survives restart. Agent and join conversations have **no `maxTurns`**: they run until they finish or are paused.
- Node: prompt + input contract + upstream summaries; tools are the coding tools, `ask_user` and `submit_output`. Command nodes run a bash command with no LLM; `maxAttempts` defaults to 5 for agent/join nodes (automatic repair retries) and 1 for command nodes (plain re-runs only when explicitly configured); milestones never accept it.
- `submit_output`: every literal output exists, every glob matches a safe file, optional check command; status + summary + recorded files commit atomically. A replay of an already-done node returns its recorded result without re-running the check. Retry clears failure/submission state, marks the node waiting and tells its next first message to inspect and repair the files already on disk.
- Command gate: block git history/branch/worktree commands; hold recursive-force `rm` however its flags are split, ordered or spelled (`rm -rf`, `rm -r -f`, `rm -Rf`, `rm --recursive --force`), `curl | sh`, `npm publish`; check both the raw command and the unwrapped `bash -c`/`eval` string; check commands go through the gate (blocked fails the node, held needs Allow).
- Command lock for install/test/build and for submit checks: one at a time per graph.
- Own credentials and settings (`~/.config/graphview`), database, uploads and fork worktrees under `~/.local/share/graphview/<project id>/`, 127.0.0.1 with Host/Origin checks, `npm run login -- anthropic` inside `app/`.
- UI: read-only canvas with status colors, kind glyphs/details, fork-edge styling and attempt labels; Architect chat with Apply/Discard; node panel (live conversation, answer/allow/deny, Retry, workspace folder, command exits, merges and commit hashes), Run/Pause, "needs you" list, graph switcher.

## Added back

- **Engine-owned fork worktrees** (different from the old v1's per-node worktrees): a fork edge starts branches in detached worktrees created from one snapshot of the source's current tree, stored in the per-project data dir with `node_modules` linked. Branches are isolated; joins merge them back (merge-all in edge order, or pick-one by agent/user), route conflicts and failed checks to a resolver agent, and remove the group's worktrees when done. Forks and milestones require a git repo with git >= 2.40; the engine freezes its own scheduling during a pending fork/join, but other actors' edits to the main tree cannot be controlled.
- **Milestone commits**: the only way Graphview commits is through an approved graph at a milestone node. With only read/`commit`/`submit_output` tools it commits graph-produced files (done nodes' outputs plus finished joins' changed files) that differ from HEAD, under the user's git identity; `approve: true` holds each proposal in the inbox for Allow/Deny. Durable records and HEAD matching make commits replay-safe.
- **Removed turn limit**: agent and join sessions are unlimited; they run to completion or until the user pauses them. `maxAttempts` now controls automatic retries (default 5 for agent/join, 1 for command), not conversation length.

## Removed

- Git workflow of v1: graph/node branches owned by the app (forks are detached worktrees, not branches the user sees), app commits of graph.json or arbitrary node output, cherry-pick/apply/revert, trailers, git-intent recovery, repository git lock, pruning of user branches. The user's git history stays theirs; only approved milestone commits are created.
- Checkpoints, stale re-runs and stale computation for live edits, `flag_spec_issue`.
- Multi-project home screen, fork/archive of graphs, cross-graph inbox, `/api/poll`. One server can still manage several graphs per project as a list.
- UI: proposal diff preview overlay, edge panel, contract/prompt editing, fixture views.
- `spike/`, fixture runstate and conversation views, `docs/mockup.html`, duplicated test harnesses.

## Trade-off

Nodes normally share the folder, so the app cannot prove a node only touched its own files, and one node's half-written file can break another's check. Kept mitigations: non-overlapping outputs, command lock, and the user's `git diff` review. Fork branches are isolated in worktrees (and may overlap on outputs), but the main tree is still shared; joins and milestones are the gateways back. Graphview commits only through approved milestones, restricted to graph-produced files.

## Bootstrap

1. Run Graphview with `PROJECT_DIR` set to this repo.
2. Create a graph with one small goal.
3. Apply the Architect's proposal.
4. Run it, answer the "needs you" items, retry failures, allow milestone commits.
5. Review `git diff` and commit anything outside the graph yourself.

## Verification

`cd app && npm test && npm run typecheck && npm run build` must pass. Tests use a faux model in a plain temp folder (not necessarily a git repo): propose → apply writes graph.json without a commit; a three-node graph with cap 2 runs B and C in parallel with serialized checks; SIGKILL just before and just after the completion commit; `ask_user` across restart; failed check → Retry keeps edits; gate blocks git commit/reset/clean/worktree/update-ref including `git -C`, `GIT_DIR=` and `bash -c`, and holds wrapped risky commands; a blocked check command fails the node. Fork/join tests cover snapshot visibility and branch isolation, restart reuse and worktree cleanup, clean merge without conversation, resolver on conflicts, pick-one by agent and by user, and restart mid-join without double merge. Milestone tests cover approval, commit isolation from unrelated edits, rejection of non-candidate files, and replay without a second commit. `grep -rn maxTurns app/src` finds only comments saying the limit is unset/unlimited.

## Done criteria

Tests, typecheck and build pass; the MVP flow works on a throwaway repo and on Graphview's own repo; forks, joins and milestone commits work as documented in `docs/node-kinds.md`; no finite agent turn limit remains; no commit outside an approved milestone carries a real email address from the app.
