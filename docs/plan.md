# Graphview: a harness that runs a project as a factory of agent sessions

Status: design approved, not yet implemented.

## Summary
A standalone local app (its own agent harness, built on Pi Durable, so runs survive crashes and reboots) where you chat with an Architect that designs your project as a graph. Each node is an agent with a prompt, an input contract and an output contract. Each edge is a contract: the next node takes in exactly what the previous one produced, like stations on a factory line. You see the whole graph before anything runs. Then nodes start as soon as their inputs are ready and independent nodes run in parallel, each as a Pi session the app owns. Checkpoints pause for your OK, any node can stop and ask you something, the Architect stays live so a wrong plan can be fixed mid-run, and when an upstream output changes everything built on it re-runs, like a build system.

## The model
- **Graph:** one goal in one project folder. A project can hold many graphs. Each graph has its own branch `graph/<name>` and stores `.graph/<name>/graph.json` in git; run state lives in the local Pi Durable database. The project working copy itself is never written by nodes. Graph statuses: draft → running → done, or archived. Fork copies a graph to edit and re-run. No multi-repo graphs and no subgraphs in v1.
- **Architect:** one Pi Durable conversation per graph, with its own system prompt and read-only tools plus `propose_graph`. It reads the repo, talks with you, and proposes the graph. You approve it to start. It stays live during the run and can edit anything that hasn't started.
- **Node:** a name, a prompt, an input contract, an output contract, a checkpoint on/off switch, and a status. Each node is one Pi Durable conversation, with the node prompt as its system prompt, its own git worktree (created from the current tip of `graph/<name>`) as its working folder, coding tools plus the app's tools, and sessions stored under the graph.
- **No subagents.** Parallel work is separate nodes, each with its own contract.
- **Contract:** file paths/globs + a written summary + an optional check command (e.g. `npm test -- auth`).
- **Edge = contract.** A node's input must match what its upstream nodes output. A node can take several inputs. Order comes from the edges alone.
- **Handoff:** a downstream node receives only its inputs' files and summaries, never upstream conversations.
- **Each node runs in its own git worktree,** created from the current tip of the graph branch (all finished upstream commits are already there). When the node's output passes, the app commits only its contract files on the node branch and applies that commit to `graph/<name>` — clean because outputs are disjoint; on a conflict the node fails and the graph branch is untouched. The project directory itself is never touched by nodes. Parallel nodes still must not declare overlapping files (shared files like package.json belong to one node); this is checked when the graph is proposed or edited.
- **Command lock:** commands that touch shared state (install, build, test, migrate, dev servers) run one at a time per graph. A `beforeTool` hook parks them on a durable signal until the lock is free (so queued commands survive a restart), and the app's own check commands go through the same queue. File edits stay parallel.
- **Only the app commits.** The hook blocks `git commit`/`git push` from nodes. When a node's output passes its check, the app commits just that node's files. Graph edits are committed separately (only `graph.json`).
- **Finishing a node:** the node calls `submit_output(files, summary)`, then the app checks the files against the contract and runs the check command. Pass → done, or `checkpoint` if flagged. Fail → failed, sent to the inbox.
- **Stale re-runs:** when a node's output changes, every node that consumed the old output becomes stale and re-runs. Checkpoint nodes ask you first.
- **Node statuses:** waiting → running → done, plus needs-you, checkpoint, failed, stale.
- **Parallel cap:** at most N nodes run at once (default 3, set per graph).

## Agent ↔ app tools (registered by the app as a Pi Durable extension, executed inside the app)
- `propose_graph(graph)` (Architect only): validated for shape, no cycles, every input produced upstream, no overlapping files. Errors are returned to the Architect.
- `submit_output(files, summary)` (nodes): finish a node.
- `ask_user(question, options?)` (all sessions): the tool parks on a durable signal until you answer in the inbox or conversation panel, and is declared `replay: "safe"` so a crash just before parking re-asks cleanly.
- `flag_spec_issue(message)` (nodes): routed to the Architect and your inbox.
- **Risky-command gate:** a `beforeTool` hook blocks or asks you about commands on a small list (e.g. `rm -rf` outside the worktree, network deploys). Pi has no permission prompts of its own; this hook is the permission system.

## Keeping a wrong graph from getting stuck
1. The Architect stays live, and you or it can edit, replace or rewire any node that hasn't started.
2. Nodes call `flag_spec_issue` instead of guessing.
3. Checkpoints let you approve an output, or send it back with notes, before it flows on.
4. Check commands prove the work is done.
5. Stale re-runs keep downstream consistent after a fix.
6. Every graph edit is a git commit, so you can roll back.

## UI (as in mockup v3)
- **Header:** project ▸ graph switcher, branch, running slots, items waiting in other graphs, Pause all, the Architect button, and model/provider status (replaces "OpenCode :4096").
- **Left: inbox** (this graph / all graphs): ask_user questions, gated commands, spec issues, checkpoints, failed nodes, Architect proposals, recently finished.
- **Center: the graph,** with contract-labelled edges (dashed until delivered), status colors and ⛳ checkpoints.
- **Right panel:** the Architect chat by default. With a node selected: contracts, check command, prompt, live conversation, and state-specific buttons. With an edge selected: the upstream output next to the downstream expectation. There's no "open in OpenCode"; the app's conversation view is the only view.
- **Home screen:** projects with their graph cards.

## Tech
- Vite + React + TypeScript, React Flow plus auto-layout.
- A Node server whose engine is **Pi Durable** (`@earendil-works/pi-durable`, pinned to an exact version because it is marked experimental), so everything survives crashes and reboots:
  - **Storage:** one local SQLite file per project (`openNodeSqliteStorage`), kept outside any synced folder (e.g. Syncthing or Dropbox), at `~/.local/share/graphview/`. It is never synced, since a live database copied by Syncthing can corrupt. On startup the app reopens it and calls `harness.resume()`, so unfinished runs continue where they stopped. A lock file makes sure only one app instance opens a project's database (Pi Durable has no cross-process locking). SQLite runs in WAL mode: commits survive crashes; the very latest may be lost on a power cut, which is fine for v1.
  - **Sessions:** the Architect and each node are a Pi Durable conversation, configured with their own model, instructions (system prompt), tools and `cwd` (the node's worktree under the app data dir). `submit`, `steer`, `abort` and `watch` cover messaging, pause, send-back and live streaming to the UI.
  - **Tools** are a Pi Durable extension (`defineTool`). `ask_user` is a tool that parks on a durable signal: the question survives reboots with nothing running, and answering in the inbox calls `harness.signal(...)`. `submit_output`, `flag_spec_issue` and `propose_graph` are normal tools, limited per conversation.
  - **Command gate and lock:** `beforeTool` hooks. The gate blocks or holds risky commands and `git commit`/`push`. The lock parks shared-state commands with `{ sleep: { signals } }`: the app keeps the queue and signals the next waiter (a fresh key per acquire) when the lock is released. Parked calls hold no process and survive restarts. (A `wrapTool` wrapper can't park, so it isn't used.) The lock key is derived inside the hook from the command's arguments, so a gate that re-parks after a restart lands on the same key; on `resume()` the app rebuilds its queue and key→task map from `watchTaskGraph()`.
  - **Graph runs are durable tasks** (`defineTask`): scheduling state (which nodes are done, running or stale) is checkpointed in the same SQLite file, so a reboot mid-graph resumes the schedule too. `graph.json` (the design) stays in git.
  - **Fully separate from any Pi install:** Graphview never reads `~/.pi` (no shared login, settings, extensions, skills or sessions). It has its own file-backed credential store at `~/.config/graphview/credentials.json` (permissions 0600), passed to `createModels({ credentials })`, and its own settings in `~/.config/graphview/`. A Settings screen adds providers by API key, or by subscription login where pi-ai supports it. The model is chosen per graph, with an optional override per node.
  - Pi Durable sits behind a small Graphview-owned interface (start run, resume, signal, watch), so an API change touches one module.
- Fallback if Pi Durable doesn't work out in the spike: the plain Pi SDK (`@earendil-works/pi-coding-agent`) sessions plus a small SQLite journal of our own.
- **Not in v1:** NAS hosting, syncing or backing up the run database (e.g. Litestream), and a Postgres backend.
- The app is served on 127.0.0.1 only, with no login.
- Location: this repository.

## Build phases (v1 = all five)
1. **Spike, graph view and data model.** First a small Pi Durable check on SQLite: 3 conversations run at once; `ask_user` parks on a signal, the process is killed, and after restart answering the signal resumes it; a run killed mid-tool resumes after `harness.resume()`; the command-lock gate makes a second `npm test` wait for the first, and a command still queued when the app is killed runs after restart; a model call works using only Graphview's own credential store, with `~/.pi` untouched. If any fails, switch to the fallback before going further. Then graph.json, the canvas, inbox, panels and switcher with a hand-written sample.
   *Check:* the spike passes, including the kill-and-restart steps, and the sample renders like the mockup.
2. **Architect:** Pi Durable conversation, `propose_graph` validation, approval, git commit per edit.
   *Check:* a real goal produces a valid graph, and overlapping files or an unproduced input is rejected.
3. **Running:** node sessions, scheduler with the cap and command lock, `submit_output` checks, `ask_user`, the command gate, app-only commits.
   *Check:* a 3-node sample graph runs end to end on a throwaway repo, with two nodes running in parallel and their test commands not overlapping; stopping the app mid-run and starting it again finishes the graph without redoing completed nodes.
4. **Checkpoints, spec issues, stale re-runs and live edits.**
   *Check:* sending a checkpoint back re-runs that node and its consumers.
5. **Multiple graphs and projects:** node worktrees were already per node in phase 3 (each created from the current tip of the graph branch), so this phase adds the projects registry (`~/.config/graphview/projects.json`, several projects open at once with one engine/DB lock each), the home screen of projects and graph cards, graph fork/archive (reversible, outside the repo), and the inbox across all graphs of all open projects.
   *Check:* two graphs in one project run side by side; two projects open at once with separate databases.

## Out of scope for v1
Subgraphs, multi-repo graphs, importing existing sessions, OpenCode integration, cost tracking, packaging as an installed app, an app launcher entry, and the LangGraph library.

## Notes
- Two earlier reviews' findings are carried over: worktree per node, command lock, and app-only commits. The OpenCode-specific findings no longer apply.
- Unverified until the phase-1 spike: Pi Durable's behaviour with 3 parallel conversations, signal-parked `ask_user` across a restart, the parked `beforeTool` command lock, and Graphview's own credential store (and which providers support subscription login through pi-ai).

## Implementation notes (from plan review)
- Set each session's system prompt with `systemPromptOverride` and also set `appendSystemPromptOverride: () => []`, so a repo's own `APPEND_SYSTEM.md` doesn't leak into node prompts.
- Set `defaultProjectTrust` explicitly in the settings the app passes to Pi, so a repo's own `.pi` resources aren't silently skipped in non-interactive sessions.
- When a node finishes, diff what it actually changed against its declared output files. Changes outside its contract fail the node instead of being silently left out of the commit.
- The command-lock wait inside the `tool_call` hook must honour `ctx.signal`, so an aborted session can't hang the queue.
