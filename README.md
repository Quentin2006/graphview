# Graphview

Graphview is a local harness for turning a goal into a graph of short-lived agent sessions. You chat with an Architect, it proposes a graph, you apply it, and the nodes run in dependency order — a few at a time — directly in your project folder. Runs, questions and held commands survive crashes and restarts.

It is standalone: it never reads `~/.pi`, and keeps its own credentials, settings and run database.

## What it does

- **Architect chat.** Its read-only tools are confined to one project. It proposes the complete graph with `propose_graph`; the app validates it (no cycles, inputs produced upstream, parallel nodes cannot share outputs, safe relative paths). Apply writes `.graph/<name>/graph.json` only — no git commit. Apply/Discard is your decision.
- **Nodes.** Each node gets its prompt, input contract and upstream summaries. Independent nodes run in parallel, capped at 2 by default (`parallelCap` per graph). A node can `ask_user` and wait for your answer.
- **Finishing.** `submit_output` checks that every declared literal output exists and every declared glob matches at least one file, runs the node's check command if it has one, then records status, summary and files in one atomic write. Failures go to the inbox with a Retry button; a retry keeps the files already on disk and tells the node to inspect and repair its previous attempt.
- **Command gate.** Git history commands (`commit`, `push`, `reset`, `checkout`, `switch`, `branch`, `merge`, `rebase`, `restore`, `clean`, `worktree`, `update-ref`) are blocked; `rm -rf`, `curl | sh` and `npm publish` need your Allow/Deny. Raw commands and the inside of `bash -c "…"`/`eval "…"` are both checked, and check commands go through the gate too. Install/test/build commands take a per-graph lock.
- **UI.** A read-only canvas with status colors, Architect chat, a node panel with the live conversation and answer/allow/deny/Retry controls, Run/Pause, and a small "needs you" list. Several graphs in one project appear in a simple switcher.

## The trade-off

**Nodes share your project folder.** There are no worktrees, graph branches or app commits: a node's edits land straight in your working tree. Graphview cannot prove a node touched only its own files, and one node's half-written file can break another's check. The mitigations are non-overlapping output contracts, the command lock, and **your review**: look at `git diff`, then commit (or discard) yourself. Graphview only writes the graph design under `.graph/<name>/`; it never commits it.

The old v1 — with per-node worktrees, the app's own git workflow, checkpoints, stale re-runs and multi-project support — is preserved as the git tag **`v1-full`**.

## Requirements

- Node >= 22.19
- A folder to work in (git optional, but recommended so you can review with `git diff`)

## Setup

```sh
cd app && npm install && npm run login -- anthropic && npm run build && npm start
```

`npm run login -- anthropic` uses subscription OAuth and writes `~/.config/graphview/credentials.json` with mode `0600`. The server listens on `127.0.0.1:4317` (`PORT` changes the port). It serves one project: set `PROJECT_DIR` to its absolute path, or start it in that directory.

Other app files: `~/.config/graphview/settings.json` (`defaultModel`, created on first run) and `~/.local/share/graphview/` (the run database, outside synced folders — copying a live SQLite file can corrupt it).

## Bootstrap: use Graphview on Graphview

This is how the MVP earns its keep: have it change its own repo.

1. `cd /path/to/graphview && PROJECT_DIR="$PWD" npm --prefix app start` (or `cd app && PROJECT_DIR=.. npm start`).
2. Open http://127.0.0.1:4317, create a graph and give it one small, concrete goal, e.g. *"Add a `--dry-run` flag to scripts/screenshot.ts and write a test for it"*.
3. Talk to the Architect until its proposal looks right; click **Apply**.
4. Click **Run graph**. Answer questions in the "needs you" list, allow or deny held commands, and retry failed nodes after fixing the cause.
5. Inspect `git diff` in the repo. Commit what you want to keep yourself; Graphview does not commit.

Start on a throwaway repo first. The gate is best effort, not an OS sandbox: a node can still run git through a script it writes, `node -e` or npm lifecycle scripts.

Check commands run in their own process groups. Pause, timeout and normal server shutdown terminate the whole group (SIGTERM, then SIGKILL). If a check cannot be stopped, Graphview reports it and releases its command lock, but you may need to kill it manually. A hard server crash can also leave a check process running; inspect and stop any leftover process before restarting Graphview.

## Layout

- `app/` — the application (`scripts/login.ts` is the login helper)
- `docs/plan.md` — the current MVP plan and the original design notes
- `v1-full` — git tag with the old, full v1

## License

MIT
