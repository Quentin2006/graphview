# Graphview

Graphview is a local harness for turning a goal into a graph of short-lived agent sessions. You chat with an Architect, it proposes a graph, you apply it, and the nodes run in dependency order — a few at a time. Agent sessions have **no turn limit**: they run until they finish (call `submit_output`) or you pause them. Runs, questions and held commands survive crashes and restarts.

It is standalone: it never reads `~/.pi`, and keeps its own credentials, settings and run database.

## What it does

- **Architect chat.** Its inspection tools are confined to one project, but `run_command` runs bash on the host from the project folder with the server's permissions and environment, without a sandbox. It streams stdout and stderr and defaults to a 600-second timeout. The Architect prefers read-only commands unless you ask it to act and never writes project code itself. It proposes the complete graph with `propose_graph`; the app validates it (no cycles, inputs produced upstream, parallel nodes cannot share outputs, safe relative paths). Apply writes `.graph/<name>/graph.json` and, only when you attached screenshots while designing, copies of them to `.graph/<name>/refs/` (see Screenshots). Apply/Discard is your decision. Apply never commits.
- **Node kinds.** A graph node is an `agent` (default), `command`, `condition`, `join`, or `milestone`:
  - **Agent** does judgment work with tools and writes declared output files.
  - **Command** runs a shell command with `bash` in its workspace, with no LLM; it may declare no outputs, and a non-zero exit fails it (unless it feeds a condition, in which case the condition routes on the result). Optional `timeoutSec` (1..3600, default 600).
  - **Condition** routes the graph on its one parent's result: a command's exit code or a regex over its stdout+stderr, or a route name chosen by an agent parent in `submit_output`. It runs no LLM and no shell, completes immediately, and has no conversation or outputs (`output.files` must be `[]`). See "Conditions and route edges" below.
  - **Join** brings fork branches back into their parent workspace.
  - **Milestone** is the graph PR: it reviews the graph's commits and merges `gv/<graph>/main` into the branch HEAD pointed to at first run, only after your approval. It has no shell.
  - **Auto-retry:** `maxAttempts` (1..5, default 5 on agent/join, 1 on command) retries a failed check, invalid outputs, or a session that ended without `submit_output`, with repair notes on agents/joins; command nodes simply re-run. Conditions and milestones cannot set it. After the budget is exhausted the node is raised to the Architect, which tries to fix it first; if it can't, the failure goes to your inbox with a manual Retry button.
- **Architect run control.** After you start a run the Architect stays on as operator. When a node is raised (limits, failures, conflicts, contract violations, milestone feedback, a moved base branch) it first tries to fix the problem itself: edit the graph (never the goal), restart or message a node, release a held node, pause or resume the run. Each action appears as a card with its reasoning in the Architect panel, and a desktop notification fires. Only a problem it can't fix reaches your "needs you" list. Held nodes read "held · Architect" on the canvas.
- **Nodes and finishing.** Each node gets its prompt, input contract and upstream summaries. Independent nodes run in parallel, capped at 2 by default (`parallelCap` per graph). A node can `ask_user` and wait for your answer. `submit_output` checks that every declared literal output exists and every declared glob matches at least one file, runs the node's check command if it has one, then records status, summary and files in one atomic write.
- **Fork edges and branches.** An edge with `"fork": true` starts a git branch and its own lane. Forks are created as `gv/<graph>/f/<root>` from the source's target branch at run start; each branch gets its own clone and container. Forks can nest. Branches are isolated from each other: one branch's edits do not appear elsewhere until its join.
- **Conditions and route edges.** A `condition` has exactly one parent (an `agent` or `command`) and declares at least two routes. For a **command** parent, each non-default route specifies `exitCodes` (e.g. `[0]`) and/or `match` (a JS regex over stdout+stderr); the first route in declaration order whose criteria all match wins, then `default`, otherwise the condition fails with a readable message. A non-zero exit does not fail a command feeding a condition: it finishes `done` with its exit code recorded (its output files/check only run on exit 0). For an **agent** parent, its `submit_output` must include a `route` naming one of the routes (each with a `description` explaining when to pick it); other values are rejected back to the agent. Edges leaving a condition must carry `"route": "<name>"`; several edges can share a route and a route with no edges just ends that path. Nodes on untaken routes become `skipped` (shown faded/dashed, with a short note in their panel), dead paths propagate, and a downstream node with several parents runs as soon as any incoming edge is live — so an if/else can merge again and agents are told which inputs were skipped. Runs finish when every node is `done` or `skipped`. Graphs stay acyclic: **no loops through route edges**. Example:

  ```json
  { "id": "check", "kind": "condition", "prompt": "", "input": { "files": [] }, "output": { "files": [], "summary": true },
    "condition": { "routes": [
      { "name": "pass", "description": "tests exited 0", "exitCodes": [0] },
      { "name": "fail", "description": "tests failed" }
    ], "default": "fail" } }
  // edges: { "from": "check", "to": "docs", "route": "pass" } and
  //        { "from": "check", "to": "failure-report", "route": "fail" }
  ```

  Full examples and the validator contract are in [docs/node-kinds.md](docs/node-kinds.md).
- **Joins.** Every fork group ends in exactly one join, which all its branches feed. The engine merges the fork branches on the host into the parent target; a clean merge with no check (or a passing check) finishes **with no LLM conversation**. In `pick-one` mode a picker agent chooses by `criteria`, or asks you with `ask_user` (options are the branch ids) when configured with `pickBy: "user"`, then merges exactly that branch. Conflicts or a failed check start the join's resolver agent, in its own container and clone, with the conflict paths, failure text, branch summaries and changed files.
- **Milestones and review.** Graphview commits per node with your git identity, opens a PR, runs a reviewer and merges into the lane's target branch. A milestone that asks for changes is raised to the Architect, which tries to resolve the feedback. A milestone represents the whole graph PR from `gv/<graph>/main` into the base branch; the final merge is held in your inbox until you Allow (Deny leaves the PR open). The old `scope` option is ignored; `approve: false` still requires approval.
- **Command gate.** With the default container isolation, agents may use git freely inside their lane clone (the host repo is invisible and pushing is disabled); there is no command classification or per-graph lock: lanes have their own clone, dependencies and ports. Host-isolation nodes (`isolation: "host"`) keep the original gate: git history commands are blocked, dangerous commands need your Allow/Deny, and install/test/build commands take a per-graph lock. Engine-owned git operations never go through the gate.
- **UI.** A chat-first, OpenCode-style interface:
  - **Creating a graph.** Describe the goal in the chat; the graph gets an automatic title. Pick the Architect's model in the composer, or leave it on Auto.
  - **Canvas.** Read-only, with full wrapped node names, red failed nodes and a `!` on nodes that need input. Node cards show kind glyphs, a Host/Container isolation badge, PR state and "attempt N of M" when configured; fork edges are accent-tinted, route edges show their route name and are highlighted when chosen, and skipped nodes are faded.
  - **Chat and node panels.** Markdown messages and a collapsible tool-call timeline (reasoning, shell commands, file edits with diffs, other tools). A node panel shows its live conversation, answer/allow/deny/Retry controls, isolation/PR chips, the container panel (processes, listeners, mounts, iframe browser) and the node's PR with review rounds. A held graph-PR merge renders as an approval card. Conditions and skipped nodes have no conversation stream. Both the Architect and nodes with models have a model picker.
  - **Steering.** A message sent while an agent is busy is queued (shown dimmed) for its next turn. The Architect and *running* nodes accept this; a node that is not running does not.
  - **Screenshots.** Paste, drag or attach images in the Architect chat (png, jpeg, webp or gif; up to 5 per message, 8 MB each) for vision models.
  - **Navigation.** Projects and graphs in a sidebar with an Activity list (failed first, then running, then a collapsed done list). Finished graphs sort to the very bottom with struck-through titles and offer Finish/Reopen actions. Cmd/Ctrl+B collapses the sidebar. The right panel is resizable.
  - **Top bar and Settings.** The top bar shows `project / graph name` and run controls. **Settings** covers accounts, models, custom endpoints, appearance and a **Containers & review** tab (Podman status/setup commands, PR backend, review rounds, reviewer model).
  - **Notifications.** Optional (bell in the sidebar footer): browser notifications and a tab-title badge when a graph needs you, fails or finishes, also from a background tab.

## Containers, branches and review

**What changed and why.** Previously nodes edited your project folder directly (or a detached worktree for a fork) and a milestone was the only commit point. Now every agent, command and join node runs by default in its own rootless **Podman** container with its own git clone, and finishes through a commit → PR → reviewer → merge loop. This removes cross-node file corruption, gives each change a reviewable PR, and leaves your checkout untouched while keeping the commits in your repository. Conditions and milestones run no shell. A node may opt out with `isolation: "host"` when the task genuinely needs the real machine (desktop/Hyprland, `~/.config`, hardware); host nodes keep the old command gate and lock.

**Installing Podman.** Linux: `sudo pacman -S podman` (Arch), `sudo apt install podman` (Debian/Ubuntu), or `sudo dnf install podman` (Fedora). macOS: `brew install podman && podman machine init && podman machine start`. For rootless containers your user must be listed in `/etc/subuid` and `/etc/subgid` (run `podman system migrate` after changing them). Graphview caches `podman version` at startup; Settings → Containers & review shows the version or per-platform commands, with copy buttons and a **Re-check** button (`/api/podman/status?refresh=1`). If Podman is missing, container runs are blocked with setup instructions; host-only graphs still run. There is no Docker support.

**Image: `.graph/Dockerfile` and `.graph/container.env`.** A project's `.graph/Dockerfile`, when present, replaces the bundled `app/docker/Dockerfile` (Debian stable-slim with git, curl, build tools, Python, Node LTS, ripgrep, jq, iproute2 and procps). Images are tagged by a hash of the Dockerfile text and built lazily. A node that needs a tool may add it to `.graph/Dockerfile`; the engine rebuilds and recreates the container at the next node, keeping the clone but losing running processes. An early environment node can write the Dockerfile for a new project. Never put secrets in it: put them in `.graph/container.env`, which is passed with `--env-file` when present; the engine adds `container.env` to `.graph/.gitignore`. Otherwise no host environment variables reach the container. Each container installs its own dependencies in its clone; host `node_modules` is not shared.

**Isolation host and mounts.** One container per lane (a maximal chain of nodes; divergences and forks start new lanes), named `gv-<short-project-hash>-<graph>-<lane>` and labelled with project/graph/lane/server. The lane clone lives under `~/.local/share/graphview/<project hash>/lanes/<graph>/<lane>` and is bind-mounted read-write at the *same absolute path* inside the container, which runs with a rootless user namespace (root inside maps to your host user, so files stay yours). The container never sees the host repository; agents may use git freely but cannot push. Nodes can declare `mounts: [{ path, mode: "ro"|"rw", why }]` (max 10) for other host paths, mounted at the same absolute path, read-only unless `rw` is required. Home/system directories and their parents are rejected. The `why` sentence is shown in the Architect proposal diff, where new mounts, `rw` modes and `isolation: "host"` are highlighted. File tools can read the clone plus all mounts, and write only the clone plus `rw` mounts. No command gate or per-graph lock applies inside containers.

**Branches, per-node PRs and review.** On first run the engine creates `gv/<graph>/main` from HEAD (without touching uncommitted changes) and records the base branch; forks create `gv/<graph>/f/<root>`. Sequential nodes in a lane share the clone but each starts a fresh `gv/<graph>/n/<node>` branch from the up-to-date target. After `submit_output` and its check pass, the engine commits with your git identity, opens a PR into the target branch, and runs a reviewer: a fresh conversation in the same container that calls `submit_review`. Requested changes are sent back to the node agent for another round (up to `reviewRounds`, default 3); approval merges with fast-forward when possible or a merge commit otherwise. Conflicts go back to the node agent to resolve. Command nodes commit and merge without review; `review: false` skips review on trivial agent nodes. PR records (state, rounds, comments, diff stats) are kept in run state. The PR backend is decided once per run: `auto` uses GitHub when the origin is a GitHub remote and `gh auth status` succeeds, otherwise local PR records; `github` requires both and pushes `gv/*` branches to origin; `local` never uses GitHub. Forks join by merging their branches on the host into the parent target (pick-one merges only the chosen branch), with conflicts handled by a resolver agent in its own lane.

**Finish and Reopen.** Finish (in the graph menu) pauses a running graph if needed, stops/removes all labelled containers, deletes lane clones and **deletes the graph's `gv/*` branches**, then marks the graph `finished`. Your commits remain in the host repo's history; other branches are never touched. Finished graphs sort to the bottom of the sidebar with struck-through titles. Reopen returns the graph to its previous status and recreates lanes on the next run. Containers otherwise survive pauses, failures and completed runs.

**Container panel and browser.** Select a container-backed node to see its name, image, status, current node, `podman top` processes, listening ports with process names and reachability, mounts with `ro`/`rw` badges and reasons, isolation badge, and PR details (base/head, GitHub link, state and review rounds). The panel polls inspection every 2 seconds while visible. An embedded browser iframe opens `http://127.0.0.1:<host port>/` with no proxy: choose a reachable port or enter a path, reload, open in a new tab, or expand to full screen. Host ports are **assigned fresh by the kernel** with `-p 127.0.0.1::<container port>` and are never stored anywhere — inspection re-reads `podman port` on every request, and the iframe re-points if a mapping changes. If a container cannot start because a remembered host port was taken, the engine removes and recreates it from the same image and clone (up to twice), records a note in the run and retries; the browser simply uses the new port.

Details and verified implementation deviations (including the `gv/<graph>/main` graph branch) are in [docs/container-isolation.md](docs/container-isolation.md).

## Phone access over Tailscale

Graphview can be opened from your phone through `tailscale serve`. It is off by default; nothing changes unless you start it with the tailnet script.

```sh
make run    # from the repo root
```

`make run` builds the app, makes sure `tailscale serve` proxies to it, prints the phone URL (`https://<machine>.<tailnet>.ts.net/`), and starts the server in tailnet mode in the foreground. Stop it with Ctrl+C. Open that URL on the phone while Tailscale is connected.

If `tailscale` is not on PATH, `make run` starts the app local-only and says so. If a different `tailscale serve` config already exists, it is left untouched and a warning is printed. `make serve-off` removes the phone proxy, and `make run-local` starts without touching serve at all.

- The server still listens on `127.0.0.1` only. `tailscale serve` terminates HTTPS and proxies to it.
- Being on the tailnet is not enough: a device can be shared in from another account. Every remote request must carry the `Tailscale-User-Login` header that `tailscale serve` adds, and it must be on the allowed list. Otherwise the request gets a 403.
- Allowed users and the host are detected from `tailscale status --json` (your own login and the Self DNS name). Override or extend them with `GRAPHVIEW_ALLOWED_USERS` (comma list of Tailscale logins) and `GRAPHVIEW_ALLOWED_HOSTS`. If no user is allowed, all remote requests are refused and the reason is logged.
- The env var `GRAPHVIEW_TAILSCALE=1` turns it on (set by `start:tailnet`).
- To turn it off: `tailscale serve reset`. Restarting without `GRAPHVIEW_TAILSCALE` leaves the server local-only.
- The container panel's embedded browser uses `127.0.0.1` ports on the desktop, so it will not work from the phone.

## The trade-off

By default nodes do not share a working tree: each lane has its own clone and container, and each node gets a commit, PR and reviewer before its changes are merged into the lane's target branch. Your checkout is never modified by a node; the only changes Graphview makes to your git history are engine-owned `gv/*` branches, fetches from lane clones and approved merges. Host-isolation nodes still share the project folder and keep the older gate/lock mitigations. Non-overlapping output contracts remain useful because they prevent merge conflicts between lanes.

The old v1 — with per-node worktrees, the app's own git workflow, checkpoints, and stale re-runs — is preserved as the git tag **`v1-full`**.

## Requirements

- Node >= 22.19
- A git repository to work in. Every graph needs one because each lane is a clone; a non-git project is blocked at run start with instructions to run `git init`. Your uncommitted changes are left out of the graph branch and never touched.
- Podman (rootless) for container-isolated nodes; see [Containers, branches and review](#containers-branches-and-review). Host-only graphs can run without it.

## Setup

```sh
cd app && npm install && npm run build && npm start
```

Then open http://127.0.0.1:4317 and sign in under **Settings -> Accounts** (Anthropic or OpenAI subscription, an OpenAI API key, one of the built-in OpenCode Go or OpenCode Zen cards, or a custom endpoint). OpenCode Go and Zen are API-key only: paste the key from opencode.ai on its card, or set `OPENCODE_API_KEY` in the environment when you start Graphview. You can also sign in from the terminal: `npm run login -- <provider>`, where `<provider>` is `anthropic`, `openai-codex` (the OpenAI subscription), `openai`, `opencode-go` or `opencode` (an API key).

The server listens on `127.0.0.1:4317` (`PORT` changes the port). The default project is `PROJECT_DIR` (an absolute path) or the directory you start it in; more projects can be added from the sidebar.

### Refreshing models

Use **Settings → Models → Refresh models** to check for catalog changes and see the results. Graphview also refreshes automatically on start (at most once every six hours) and after signing in. Catalogs are cached in `~/.config/graphview/models-cache.json`; OpenCode models removed by the provider are hidden from the picker. Image support is detected from provider metadata first, with models.dev as a fallback; when support is unknown the model is treated as text-only. For custom endpoints, fetched image support is pre-filled when detected and can be changed before saving.

### Color schemes

Settings -> Appearance offers four schemes: **System** follows your OS light/dark setting, **Light** and **Dark** are Graphview's built-in palettes, and **Omarchy** maps your active Omarchy desktop theme onto Graphview's colours (it falls back to System when no theme is available). The server reads the active theme from Omarchy's XDG state dir (`~/.local/state/omarchy/current/theme`, with `~/.config/omarchy/current/theme` as a legacy fallback) — `colors.toml`, `alacritty.toml`, `ghostty.conf` or `kitty.conf`, with the `light.mode` marker — and the client refreshes it while the page is visible. For a non-standard theme location, set `OMARCHY_THEME_DIR` before starting the server to point at the active theme directory. Omarchy is optional: on machines without it the other three schemes work as usual.

### Files Graphview keeps

- `~/.config/graphview/credentials.json` (mode `0600`): the **only** place API keys and OAuth tokens are stored. An OpenCode key may also be taken from the `OPENCODE_API_KEY` environment variable at startup.
- `~/.config/graphview/settings.json`: no secrets. Fields:
  - `architectModel`: the Architect's model, as `provider/modelId`.
  - `defaultNodeModel`: the model nodes use unless a graph or node picks another.
  - `titleModel`: the model that names new graphs (falls back to `defaultNodeModel`, then `architectModel`).
  - `customEndpoints`: custom endpoints (`id`, `name`, `baseUrl`, `api`, `keyless`, and `models[]` with an optional `images` flag).

  The Settings dialog edits all of these. A model you did not set falls back to the newest Claude Sonnet when Anthropic is signed in, otherwise to the first available model. An old `{"defaultModel": …}` file is migrated on load.
- `~/.config/graphview/projects.json`: the extra projects you added.
- `~/.local/share/graphview/<project id>/`: the run database, screenshot uploads, and per-lane git clones (`lanes/`), outside the repo and synced folders — copying a live SQLite file can corrupt it. Lane clones and labelled containers are removed when you Finish a graph or forget it.

### Screenshots

Uploads are stored in the per-project data dir (`~/.local/share/graphview/<project id>/uploads/`), never in your repo. The Architect and the node agents can open image files in the project with their read tool, **when the model supports images** (for a custom endpoint, tick "images" on the model). Screenshots attached while designing are copied to `.graph/<name>/refs/shot-<n>.<ext>` when you Apply, so nodes can look at them; this is the one thing Apply writes besides `graph.json`. A model without vision gets only the written description.

## Bootstrap: use Graphview on Graphview

This is how the MVP earns its keep: have it change its own repo.

1. `cd /path/to/graphview && PROJECT_DIR="$PWD" npm --prefix app start` (or `cd app && PROJECT_DIR=.. npm start`).
2. Open http://127.0.0.1:4317, create a graph and give it one small, concrete goal, e.g. *"Add a `--dry-run` flag to scripts/screenshot.ts and write a test for it"*.
3. Talk to the Architect until its proposal looks right; click **Apply**.
4. Click **Run graph**. Answer questions in the "needs you" list, review PR feedback, approve the graph-PR merge at the milestone, and retry failed nodes after fixing the cause.
5. Review the per-node PRs in the node panels, then approve the graph-PR milestone when you are ready to merge into your base branch.

Start on a throwaway repo first. Containers are the isolation boundary for default nodes; host-isolation nodes use a best-effort command gate, not an OS sandbox.

Check commands run in their own process groups. Pause, timeout and normal server shutdown terminate the whole group (SIGTERM, then SIGKILL). If a check cannot be stopped, Graphview reports it and releases its command lock, but you may need to kill it manually. A hard server crash can also leave a check process running; inspect and stop any leftover process before restarting Graphview.

## Layout

- `app/` — the application (`scripts/login.ts` is the login helper)
- `docs/node-kinds.md` — the contract for graph authors: node kinds, conditions and route edges, fork edges, workspace rules and examples
- `docs/container-isolation.md` — the container/branch/PR specification, including verified implementation deviations
- `docs/skills.md` — reusable instructions: SKILL.md format, global/project skills, read-only `.agents/skills`, defaults, per-node skills and proposal diffs
- `docs/plan.md` — the current MVP plan and the original design notes
- `v1-full` — git tag with the old, full v1

## License

MIT
