# Graphview

Graphview is a local harness for turning a goal into a graph of short-lived agent sessions. You chat with an Architect, it proposes a graph, you apply it, and the nodes run in dependency order — a few at a time. Agent sessions have **no turn limit**: they run until they finish (call `submit_output`) or you pause them. Runs, questions and held commands survive crashes and restarts.

It is standalone: it never reads `~/.pi`, and keeps its own credentials, settings and run database.

## What it does

- **Architect chat.** Its read-only tools are confined to one project. It proposes the complete graph with `propose_graph`; the app validates it (no cycles, inputs produced upstream, parallel nodes cannot share outputs, safe relative paths). Apply writes `.graph/<name>/graph.json` and, only when you attached screenshots while designing, copies of them to `.graph/<name>/refs/` (see Screenshots). Apply/Discard is your decision. Apply never commits.
- **Node kinds.** A graph node is an `agent` (default), `command`, `join`, or `milestone`:
  - **Agent** does judgment work with tools and writes declared output files.
  - **Command** runs a shell command with `bash` in its workspace, with no LLM; it may declare no outputs, and a non-zero exit fails it. Optional `timeoutSec` (1..3600, default 600).
  - **Join** brings fork branches back into their parent workspace.
  - **Milestone** commits finished work at a meaningful point; it has no shell and only uses the engine-owned `commit` tool.
  - **Auto-retry:** `maxAttempts` (1..5, default 1) on agent and join nodes retries a failed check, invalid outputs, or a session that ended without `submit_output`, with repair notes. Command nodes simply re-run. Milestones cannot set it. After the budget is exhausted, failures go to the inbox with a manual Retry button.
- **Nodes and finishing.** Each node gets its prompt, input contract and upstream summaries. Independent nodes run in parallel, capped at 2 by default (`parallelCap` per graph). A node can `ask_user` and wait for your answer. `submit_output` checks that every declared literal output exists and every declared glob matches at least one file, runs the node's check command if it has one, then records status, summary and files in one atomic write.
- **Fork edges and worktrees.** An edge with `"fork": true` starts a branch: when its source finishes, the engine creates a **detached git worktree** from a **snapshot of the source's current tree**. All fork edges from the same source form one group snapshotted once, so branches start from identical state. Worktrees live under the per-project data dir (`~/.local/share/graphview/<project id>/worktrees/`), not in your repo; `node_modules` folders are linked into them so tools and checks work without a fresh install. Forks can nest. Branches are isolated from each other and from the main tree: one branch's edits do not appear elsewhere until its join. A new node start in a workspace is frozen while a fork snapshot or join merge is pending there.
- **Joins.** Every fork group ends in exactly one join, which all its branches feed. In `merge-all` mode the engine applies every branch's changes in stable graph-edge order; a clean merge with no check (or a passing check) finishes **with no LLM conversation**. In `pick-one` mode a picker agent chooses by `criteria`, or asks you with `ask_user` (options are the branch ids) when configured with `pickBy: "user"`, then merges exactly that branch. Conflicts or a failed check start the join's resolver agent in the parent workspace to repair the result; it gets the conflict paths, failure text, branch summaries and changed files. All worktrees of a finished join's group (including nested groups) are removed after the join.
- **Milestone commits.** The **only way Graphview commits is through an approved graph, at a milestone node**: it commits only graph-produced files (the union of done nodes' declared outputs and finished joins' changed files) that actually differ from HEAD, using **your git identity**. The milestone has only read, `commit` and `submit_output` tools — no shell, no arbitrary writes. With `milestone: { "approve": true }`, each proposed commit is held in your inbox as "milestone commit" with its message and file list until you Allow (Deny returns an error to the conversation). Several commits are allowed per milestone. Graphview never commits the graph design or files outside that candidate set; ordinary nodes still leave changes in your working tree for you to review.
- **Command gate.** Git history commands (`commit`, `push`, `reset`, `checkout`, `switch`, `branch`, `merge`, `rebase`, `restore`, `clean`, `worktree`, `update-ref`) are blocked for agents and command nodes; `rm -rf`, `curl | sh` and `npm publish` need your Allow/Deny. Raw commands and the inside of `bash -c "…"`/`eval "…"` are both checked, and check commands go through the gate too. Install/test/build commands take a per-graph lock. The engine's own fork/merge/commit operations are not agent shell commands and do not go through this gate.
- **UI.** A chat-first, OpenCode-style interface:
  - **Creating a graph.** Describe the goal in the chat; the graph gets an automatic title. Pick the Architect's model in the composer, or leave it on Auto.
  - **Canvas.** Read-only, with full wrapped node names, red failed nodes and a `!` on nodes that need input. Node cards show kind glyphs (`$` command, merge, flag milestone), kind details and "attempt N of M" when configured; fork edges are accent-tinted. Contract labels stay hidden until you select a node; then they appear on that node's edges.
  - **Chat and node panels.** Markdown messages and a collapsible tool-call timeline (reasoning, shell commands, file edits with diffs, other tools). A node panel shows its live conversation and the answer/allow/deny/Retry controls, plus the workspace/worktree folder and command exit codes, merge results or milestone commit hashes as appropriate. A held milestone commit renders as a "Wants to commit" card with the message and exact file list. Both have a model picker (per Architect, per node; the Architect can also choose node models in its proposal).
  - **Steering.** A message sent while an agent is busy is queued (shown dimmed) for its next turn. The Architect and *running* nodes accept this; a node that is not running does not.
  - **Screenshots.** Paste, drag or attach images in the Architect chat (png, jpeg, webp or gif; up to 5 per message, 8 MB each) for vision models.
  - **Navigation.** Projects and graphs in a sidebar with an Activity list (failed first, then running, then a collapsed done list). Cmd/Ctrl+B collapses it to an icon rail (remembered). The right panel is resizable (drag its edge; double-click resets).
  - **Top bar and Settings.** The top bar shows only `project / graph name` and the run controls. **Settings** covers accounts, models and custom endpoints.
  - **Notifications.** Optional (bell in the sidebar footer): browser notifications and a tab-title badge when a graph needs you, fails or finishes, also from a background tab.

## The trade-off

Nodes normally share your project folder, and Graphview cannot prove a node touched only its own files; one node's half-written file can break another's check. The mitigations are non-overlapping output contracts, the command lock, and **your review** of `git diff`. Fork branches are isolated in detached worktrees and may write the same files without colliding, but the main tree is still shared: branches are only brought back by a join, and a milestone's commits are restricted to graph-produced files. Committing yourself is still an option for work outside an approved graph; Graphview's own commits happen only at approved milestones.

The old v1 — with per-node worktrees, the app's own git workflow, checkpoints, and stale re-runs — is preserved as the git tag **`v1-full`**.

## Requirements

- Node >= 22.19
- A git repository to work in: git **2.40 or newer** is required for graphs with fork edges or milestones (the engine uses detached worktrees and `git merge-tree`; these graphs fail at run start with a readable error if the project is not a repo). For graphs without forks or milestones, a folder is enough, though git is recommended so you can review with `git diff`.

## Setup

```sh
cd app && npm install && npm run build && npm start
```

Then open http://127.0.0.1:4317 and sign in under **Settings -> Accounts** (Anthropic or OpenAI subscription, an OpenAI API key, one of the built-in OpenCode Go or OpenCode Zen cards, or a custom endpoint). OpenCode Go and Zen are API-key only: paste the key from opencode.ai on its card, or set `OPENCODE_API_KEY` in the environment when you start Graphview. You can also sign in from the terminal: `npm run login -- <provider>`, where `<provider>` is `anthropic`, `openai-codex` (the OpenAI subscription), `openai`, `opencode-go` or `opencode` (an API key).

The server listens on `127.0.0.1:4317` (`PORT` changes the port). The default project is `PROJECT_DIR` (an absolute path) or the directory you start it in; more projects can be added from the sidebar.

### Files Graphview keeps

- `~/.config/graphview/credentials.json` (mode `0600`): the **only** place API keys and OAuth tokens are stored. An OpenCode key may also be taken from the `OPENCODE_API_KEY` environment variable at startup.
- `~/.config/graphview/settings.json`: no secrets. Fields:
  - `architectModel`: the Architect's model, as `provider/modelId`.
  - `defaultNodeModel`: the model nodes use unless a graph or node picks another.
  - `titleModel`: the model that names new graphs (falls back to `defaultNodeModel`, then `architectModel`).
  - `customEndpoints`: custom endpoints (`id`, `name`, `baseUrl`, `api`, `keyless`, and `models[]` with an optional `images` flag).

  The Settings dialog edits all of these. A model you did not set falls back to the newest Claude Sonnet when Anthropic is signed in, otherwise to the first available model. An old `{"defaultModel": …}` file is migrated on load.
- `~/.config/graphview/projects.json`: the extra projects you added.
- `~/.local/share/graphview/<project id>/`: the run database, screenshot uploads, and detached fork worktrees (`worktrees/`), outside the repo and synced folders — copying a live SQLite file can corrupt it. A fork's worktrees are removed when its join finishes, and all of a graph's worktrees are removed when the graph is forgotten.

### Screenshots

Uploads are stored in the per-project data dir (`~/.local/share/graphview/<project id>/uploads/`), never in your repo. The Architect and the node agents can open image files in the project with their read tool, **when the model supports images** (for a custom endpoint, tick "images" on the model). Screenshots attached while designing are copied to `.graph/<name>/refs/shot-<n>.<ext>` when you Apply, so nodes can look at them; this is the one thing Apply writes besides `graph.json`. A model without vision gets only the written description.

## Bootstrap: use Graphview on Graphview

This is how the MVP earns its keep: have it change its own repo.

1. `cd /path/to/graphview && PROJECT_DIR="$PWD" npm --prefix app start` (or `cd app && PROJECT_DIR=.. npm start`).
2. Open http://127.0.0.1:4317, create a graph and give it one small, concrete goal, e.g. *"Add a `--dry-run` flag to scripts/screenshot.ts and write a test for it"*.
3. Talk to the Architect until its proposal looks right; click **Apply**.
4. Click **Run graph**. Answer questions in the "needs you" list, allow or deny held commands and milestone commits, and retry failed nodes after fixing the cause.
5. Inspect `git diff` in the repo. Commit what you want to keep yourself, or add a milestone node to the graph so Graphview commits the approved, graph-produced files under your identity.

Start on a throwaway repo first. The gate is best effort, not an OS sandbox: a node can still run git through a script it writes, `node -e` or npm lifecycle scripts.

Check commands run in their own process groups. Pause, timeout and normal server shutdown terminate the whole group (SIGTERM, then SIGKILL). If a check cannot be stopped, Graphview reports it and releases its command lock, but you may need to kill it manually. A hard server crash can also leave a check process running; inspect and stop any leftover process before restarting Graphview.

## Layout

- `app/` — the application (`scripts/login.ts` is the login helper)
- `docs/node-kinds.md` — the contract for graph authors: node kinds, fork edges, workspace rules and examples
- `docs/plan.md` — the current MVP plan and the original design notes
- `v1-full` — git tag with the old, full v1

## License

MIT
