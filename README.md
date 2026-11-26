# Graphview

Graphview is a local harness that runs a software project as a graph of agent sessions. It is built on Pi Durable (`@earendil-works/pi-durable` 1.6.1), so runs, questions and queued commands survive crashes and restarts. It is fully separate from any Pi install: it never reads `~/.pi` and keeps its own credentials and settings.

![Graphview home screen](docs/screenshot.png)

## How it works

### Design

For each graph you chat with an Architect whose read-only tools are confined to the project. It designs the graph and proposes it with `propose_graph`. The app validates the proposal:

- no cycles;
- every input produced by an upstream node;
- parallel nodes never share output files;
- safe, relative paths.

Approving a proposal commits only `.graph/<name>/graph.json`. You see the whole graph before anything runs.

### Running

- Each node runs in its own git worktree off the `graph/<name>` branch. Independent nodes run in parallel, up to a per-graph cap.
- A node starts with its input contract plus the written summaries of its upstream nodes; it never sees their conversations.
- On `submit_output`, the app checks that the node changed only its contract files, runs its check command, commits on the node branch and applies that commit to `graph/<name>`.

### Staying in the loop

- A command gate blocks git history commands and holds `rm -rf`, `curl | sh` and `npm publish` for Allow/Deny.
- A command lock makes install, test and build commands take turns per graph.
- Nodes can call `ask_user` and `flag_spec_issue`; both surface in the inbox.
- Checkpoints let you approve a node's result or send it back with notes.
- When an upstream output changes, downstream nodes revert and re-run. Stale checkpoints ask first.

### More than one graph

Multiple projects, a home screen, fork/archive, and an inbox spanning every graph of every open project. Runs, questions and queued commands are durable across restarts.

Your project directory itself is never modified by nodes: work lands on `graph/<name>` for you to review and merge.

## Requirements

- Node >= 22.19
- git

## Setup

There is no login or Settings screen in the app yet (planned). Create credentials with the helper in `spike`:

```sh
cd spike && npm install && npm run login -- anthropic
```

`anthropic` is the only provider the helper supports (subscription OAuth). It writes `~/.config/graphview/credentials.json` with mode `0600` — the same file the app reads.

- `~/.config/graphview/settings.json` — `defaultModel`, created on first run.
- `~/.config/graphview/projects.json` — the project registry.
- `~/.local/share/graphview/` — run databases and per-node worktrees.

Keep the data directory out of synced folders: copying a live database can corrupt it.

## Run

```sh
cd app && npm install && npm run build && npm start
```

Open http://127.0.0.1:4317 . Set `PORT` to change the port, or `PROJECT_DIR` to open a project on startup.

- Development: `npm run dev`
- Tests: `npm test`

## Safety notes

The app is served on `127.0.0.1` only, with Host and Origin checks on writes, and has no login. Do not expose it to the network. The command gate is best effort, not an OS sandbox: a node can still run git through a script it writes, `node -e` or npm scripts. Only the app commits to `graph/<name>`. Try Graphview on a throwaway repository first.

## Status

v1 is implemented (phases 1–5 of the design plan) and experimental. Pi Durable is pinned to an exact version because its API is experimental.

## Layout

- `app/` — the application
- `spike/` — the Pi Durable feasibility spike and the login helper
- `docs/` — the design plan and the clickable mockup

## Links

- [Design plan](docs/plan.md)
- [Clickable mockup](https://quentin2006.github.io/graphview/mockup.html)

## License

MIT
