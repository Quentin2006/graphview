# Graphview: a harness that runs a project as a factory of agent sessions

Status: design approved, not yet implemented.

## Summary
A standalone local app (its own agent harness, built on the Pi coding agent SDK) where you chat with an Architect that designs your project as a graph. Each node is an agent with a prompt, an input contract and an output contract. Each edge is a contract: the next node takes in exactly what the previous one produced, like stations on a factory line. You see the whole graph before anything runs. Then nodes start as soon as their inputs are ready and independent nodes run in parallel, each as a Pi session the app owns. Checkpoints pause for your OK, any node can stop and ask you something, the Architect stays live so a wrong plan can be fixed mid-run, and when an upstream output changes everything built on it re-runs, like a build system.

## The model
- **Graph:** one goal in one project folder. A project can hold many graphs. Each graph gets its own git worktree (a separate folder) on its own branch `graph/<name>`, and stores `.graph/<name>/graph.json` plus its Pi session files. Graph statuses: draft → running → done, or archived. Fork copies a graph to edit and re-run. No multi-repo graphs and no subgraphs in v1.
- **Architect:** one Pi session per graph, with its own system prompt and read-only tools plus `propose_graph`. It reads the repo, talks with you, and proposes the graph. You approve it to start. It stays live during the run and can edit anything that hasn't started.
- **Node:** a name, a prompt, an input contract, an output contract, a checkpoint on/off switch, and a status. Each node is one Pi session, with the node prompt as its system prompt, the graph's worktree as its working folder, coding tools plus the app's tools, and sessions stored under the graph.
- **No subagents.** Parallel work is separate nodes, each with its own contract.
- **Contract:** file paths/globs + a written summary + an optional check command (e.g. `npm test -- auth`).
- **Edge = contract.** A node's input must match what its upstream nodes output. A node can take several inputs. Order comes from the edges alone.
- **Handoff:** a downstream node receives only its inputs' files and summaries, never upstream conversations.
- **Nodes in a graph share the graph's worktree,** and parallel nodes must not write overlapping files (shared files like package.json belong to one node). This is checked when the graph is proposed or edited.
- **Command lock:** commands that touch shared state (install, build, test, migrate, dev servers) run one at a time per graph. A `tool_call` hook queues them, and the app's own check commands go through the same queue. File edits stay parallel.
- **Only the app commits.** The hook blocks `git commit`/`git push` from nodes. When a node's output passes its check, the app commits just that node's files. Graph edits are committed separately (only `graph.json`).
- **Finishing a node:** the node calls `submit_output(files, summary)`, then the app checks the files against the contract and runs the check command. Pass → done, or `checkpoint` if flagged. Fail → failed, sent to the inbox.
- **Stale re-runs:** when a node's output changes, every node that consumed the old output becomes stale and re-runs. Checkpoint nodes ask you first.
- **Node statuses:** waiting → running → done, plus needs-you, checkpoint, failed, stale.
- **Parallel cap:** at most N nodes run at once (default 3, set per graph).

## Agent ↔ app tools (registered by the app as a Pi extension, executed inside the app)
- `propose_graph(graph)` (Architect only): validated for shape, no cycles, every input produced upstream, no overlapping files. Errors are returned to the Architect.
- `submit_output(files, summary)` (nodes): finish a node.
- `ask_user(question, options?)` (all sessions): the tool waits until you answer in the inbox or conversation panel. This replaces OpenCode's question flow.
- `flag_spec_issue(message)` (nodes): routed to the Architect and your inbox.
- **Risky-command gate:** the `tool_call` hook blocks or asks you about commands on a small list (e.g. `rm -rf` outside the worktree, network deploys). Pi has no permission prompts of its own; this hook is the permission system.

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
- A Node server that embeds the Pi SDK (`@earendil-works/pi-coding-agent`):
  - `createAgentSession({ cwd, tools, sessionManager, resourceLoader })` per Architect and per node; `session.subscribe()` streams text, tool calls and results to the UI; `prompt`, `steer`, `followUp` and `abort` cover messaging, Pause (= abort, then resume by prompting again) and send-back.
  - registers tools via `DefaultResourceLoader({ extensionFactories })` (`pi.registerTool`) and the `tool_call` hook (block or rewrite commands).
  - stores sessions under `.graph/<name>/sessions` via `SessionManager.create(cwd, dir)`, resuming with `.open()`.
  - reuses the user's existing Pi login (`~/.pi/agent/auth.json`) and model settings; the model is chosen per graph, with an optional override per node.
  - runs the scheduler (dependencies, parallel cap, command lock, stale re-runs), contract checks, git worktrees and commits.
- Fallback if in-process sessions misbehave: one `pi --mode rpc` subprocess per node, using the same extension file via `-e`.
- The app is served on 127.0.0.1 only, with no login.
- Location: this repository.

## Build phases (v1 = all five)
1. **Spike, graph view and data model.** First a ~50-line check that 3 Pi SDK sessions run at once in one process, and that a host tool can wait on an unresolved promise (for ask_user) and resume when it resolves. If either fails, switch to the RPC fallback before going further. Then graph.json, the canvas, inbox, panels and switcher with a hand-written sample.
   *Check:* the spike passes, and the sample renders like the mockup.
2. **Architect:** Pi session, `propose_graph` validation, approval, git commit per edit.
   *Check:* a real goal produces a valid graph, and overlapping files or an unproduced input is rejected.
3. **Running:** node sessions, scheduler with the cap and command lock, `submit_output` checks, `ask_user`, the command gate, app-only commits.
   *Check:* a 3-node sample graph runs end to end on a throwaway repo, with two nodes running in parallel and their test commands not overlapping.
4. **Checkpoints, spec issues, stale re-runs and live edits.**
   *Check:* sending a checkpoint back re-runs that node and its consumers.
5. **Multiple graphs:** home screen, new/fork/archive, worktree per graph, inbox across all graphs.
   *Check:* two graphs in one project run side by side.

## Out of scope for v1
Subgraphs, multi-repo graphs, importing existing sessions, OpenCode integration, cost tracking, packaging as an installed app, an app launcher entry, and the LangGraph library.

## Notes
- Two earlier reviews' findings are carried over: worktree per graph, command lock, and app-only commits. The OpenCode-specific findings no longer apply.
- Unverified until the phase-1 spike: in-process concurrency of Pi sessions, and a host tool blocking on a promise.

## Implementation notes (from plan review)
- Set each session's system prompt with `systemPromptOverride` and also set `appendSystemPromptOverride: () => []`, so a repo's own `APPEND_SYSTEM.md` doesn't leak into node prompts.
- Set `defaultProjectTrust` explicitly in the settings the app passes to Pi, so a repo's own `.pi` resources aren't silently skipped in non-interactive sessions.
- When a node finishes, diff what it actually changed against its declared output files. Changes outside its contract fail the node instead of being silently left out of the commit.
- The command-lock wait inside the `tool_call` hook must honour `ctx.signal`, so an aborted session can't hang the queue.
