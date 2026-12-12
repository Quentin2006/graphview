# Graphview

[![Run this graph](https://img.shields.io/badge/Run%20this%20graph-see%20quickstart-blue)](https://github.com/Quentin2006/graphview#setup) — there is no hosted one-click runner; the badge links to the install/quickstart below.

Graphview is a local harness for turning a goal into a graph of short-lived agent sessions. You chat with an Architect, it proposes a graph, you apply it, and the nodes run in dependency order — a few at a time. Agent sessions have **no turn limit**: they run until they finish (call `submit_output`) or you pause them. Runs, questions and held commands survive crashes and restarts.

It is standalone: it never reads `~/.pi`, and keeps its own credentials, settings and run database.

## What it does

- **Architect chat.** Its inspection tools are confined to one project, but `run_command` runs bash on the host from the project folder with the server's permissions and environment, without a sandbox. It streams stdout and stderr and defaults to a 600-second timeout. The Architect prefers read-only commands unless you ask it to act and never writes project code itself. It proposes the complete graph with `propose_graph`; the app validates it (no cycles except a condition's route back-edge to an ancestor in the same fork scope, inputs produced upstream, parallel nodes cannot share outputs, safe relative paths). Apply writes `.graph/<name>/graph.json` and, only when you attached screenshots while designing, copies of them to `.graph/<name>/refs/` (see Screenshots). Apply/Discard is your decision. Apply never commits. When the goal is ambiguous, the Architect can ask its clarifying questions as a structured form (one field per question, with choices where offered and free text otherwise); your answers go back as a single message, and questions asked in plain chat still work as before. Every proposal is kept in the graph's **Proposal history** (last 50, including applied and discarded ones): tick any two to compare them.
- **Node kinds.** A graph node is an `agent` (default), `condition`, `join`, or `milestone`:
  - **Agent** does judgment work with tools and writes declared output files.
  - **Condition** is an agent conversation that chooses a declared route via `submit_route(route, reason)`. It has no shell command mode; see "Conditions and route edges" below.
  - **Join** brings fork branches back into their parent workspace.
  - **Milestone** handles the graph-level merge/approval workflow.
  - Failed nodes can be retried manually from the inbox after the cause is addressed. Automatic retries are bounded by the global Run limit "Max attempts per node" (default 10); a node at the cap is held for manual retry from the inbox.
- **Architect run control.** After you start a run the Architect stays on as operator. When a node is raised (limits, failures, conflicts, contract violations, milestone feedback, a moved base branch) it first tries to fix the problem itself: edit the graph (never the goal), restart or message a node, release a held node, pause or resume the run. Each action appears as a card with its reasoning in the Architect panel, and a desktop notification fires. Only a problem it can't fix reaches your "needs you" list. Held nodes read "held · Architect" on the canvas. The **Needs you** button in the header (with a count badge) opens the fleet inbox: everything waiting on you across **all** projects — node questions, held-command approvals, failed nodes, and pending Architect/skill proposals — with inline answer/allow/deny/retry/approve actions and an attention-tour mode (step with `j`/`k` or the arrow keys, `Enter` to act, `n/N` counter). Backed by `GET /api/inbox`.
- **Nodes and finishing.** Each node gets its prompt, input contract and upstream summaries. Independent nodes can run in parallel; concurrency is controlled by global Run settings, not a per-graph `parallelCap`. A node can `ask_user` and wait for your answer. `submit_output` checks that every declared literal output exists and every declared glob matches at least one file, runs the node's check command if it has one, then records status, summary and files in one atomic write.
- **Fork edges and branches.** An edge with `"fork": true` starts a git branch and its own lane. Forks are created as `gv/<graph>/f/<root>` from the source's target branch at run start; each branch gets its own clone and container. Forks can nest. Branches are isolated from each other: one branch's edits do not appear elsewhere until its join.
- **Conditions and route edges.** A `condition` is an agent node with declared routes and a reasoned choice submitted through `submit_route(route, reason)`; it does not inspect command exit codes or regex output. Edges leaving a condition carry `"route": "<name>"`; several edges can share a route and a route with no edges ends that path. Nodes on untaken routes become `skipped`. A downstream node with several parents may run when an incoming path is live. Graphs may contain cycles only as a condition's route back-edge to an ancestor in the same fork scope (no fork/join boundary between target and condition); readiness ignores back edges, and every other cycle is rejected. See [docs/node-kinds.md](docs/node-kinds.md) for the exact route contract.

  Full examples and the validator contract are in [docs/node-kinds.md](docs/node-kinds.md).
- **Joins.** Every fork group ends in exactly one join, which all its branches feed. The engine merges the fork branches on the host into the parent target; a clean merge with no check (or a passing check) finishes **with no LLM conversation**. In `pick-one` mode a picker agent chooses by `criteria`, or asks you with `ask_user` (options are the branch ids) when configured with `pickBy: "user"`, then merges exactly that branch. Conflicts or a failed check start the join's resolver agent, in its own container and clone, with the conflict paths, failure text, branch summaries and changed files.
- **Milestones and review.** A milestone represents the graph-level merge from `gv/<graph>/main` into the base branch; approval is handled at that graph-level milestone. Do not confuse it with per-node PR/reviewer rounds.
- **Command gate.** With the default container isolation, agents may use git freely inside their lane clone (the host repo is invisible and pushing is disabled); there is no command classification or per-graph lock: lanes have their own clone, dependencies and ports. Host-isolation nodes (`isolation: "host"`) keep the original gate: git history commands are blocked, dangerous commands need your Allow/Deny for the exact command shown (if a parked check command is edited in the graph, the new command is presented for Allow/Deny again instead of reusing the earlier decision), and install/test/build commands take a per-graph lock. Their bash tool and check commands run with a scrubbed environment (an allowlist of PATH, HOME, locale, terminal, session/desktop, SSH agent, proxy/CA and project variables), so provider keys in the server environment are not visible to them. HOME is still inherited, so files under the server user's home remain readable, including Graphview's own `~/.config/graphview/credentials.json`; that exposure is tracked as a separate bug. Only the Architect's `run_command` and project hook shell handlers inherit the server environment (see [docs/node-kinds.md](docs/node-kinds.md) for hooks). Engine-owned git operations never go through the gate.
- **UI.** A chat-first, OpenCode-style interface:
  - **Creating a graph.** Describe the goal in the chat; the graph gets an automatic title. Pick the Architect's model in the composer, or leave it on Auto. **Load issue** turns a GitHub issue URL (or `#123` for a GitHub origin) into the goal, fetched with `gh` when available or public GitHub REST otherwise; the issue text is wrapped as untrusted data.
  - **Canvas.** Read-only, with full wrapped node names, red failed nodes and a `!` on nodes that need input. Node cards show kind glyphs, a Host/Container isolation badge and relevant run state; fork edges are accent-tinted, route edges show their route name and are highlighted when chosen, and skipped nodes are faded. Faint bands group nodes that share a lane or fork group. Adding or removing a node keeps the other cards where they are (incremental layout).
  - **Canvas shortcuts.** `Cmd/Ctrl+F` opens find (matches node id, title, kind or status; `Enter`/`Shift+Enter` cycle and centre matches; `Escape` closes). `+`/`-` zoom, `F` or `0` fits the graph, and double-clicking the empty pane fits too. Outside the canvas the browser's own find still works.
  - **Text outline.** `Cmd/Ctrl+O`, the header **Outline** button or the palette action replaces the canvas with a keyboard-navigable tree of the graph: nodes in topological order with kind, live status and dependencies ("after: …"), subgraph children nested under their subgraph node. Arrow keys move (Left/Right collapse and expand), Home/End jump, and Enter selects the node — the canvas selection and node panel follow, and status changes are announced to screen readers.
  - **Chat and node panels.** Markdown messages and a collapsible tool-call timeline (reasoning, shell commands, file edits with diffs, other tools). A node panel shows its live conversation and available answer/allow/deny/Retry controls, isolation details and the container panel (processes, listeners, mounts, iframe browser). Its Output tab opens declared artifacts as rendered Markdown, collapsible JSON, a CSV table, inline images, sandboxed PDFs, or capped plain text, with a download link. A held graph-level merge renders as an approval card. Conditions have an agent conversation; skipped nodes have no active conversation. Both the Architect and nodes with models have a model picker.
  - **Steering.** A message sent while an agent is busy is queued (shown dimmed) for its next turn. The Architect and *running* nodes accept this; a node that is not running does not.
  - **Screenshots.** Paste, drag or attach images in the Architect chat (png, jpeg, webp or gif; by default up to 5 per message, 8 MB each — both limits are in Settings → Run limits) for vision models.
  - **Navigation.** Projects and graphs in a sidebar with an Activity list (failed first, then running, then a collapsed done list). Finished graphs sort to the very bottom, dimmed, and their menu offers Reopen/Reset instead of Finish. Cmd/Ctrl+B collapses the sidebar. The right panel is resizable.
  - **Top bar and Settings.** The top bar shows `project / graph name` and run controls. **Settings** covers Models (provider sign-in, accounts and custom endpoints), Run limits, Runtime & Git (Podman status/setup and the PR backend), Doctor (environment checks), Skills, Knowledge, Secrets, Automations, and Appearance. Model-list refresh documentation refers to a client cache reload unless a server refresh endpoint is explicitly available.
  - **Notifications.** Optional (bell in the sidebar footer): browser notifications and a tab-title badge when a graph needs you, fails or finishes, also from a background tab.
  - **Return digest.** After 30 minutes away, Graphview shows a dismissible summary of recent node results, completed runs, merges, milestones and open questions across projects. Notification clients can request the same window with authenticated `GET /api/v1/digest?since=<ISO timestamp>&until=<ISO timestamp>`; `until` defaults to now and `since` defaults to the previous 24 hours. Open questions use the run's start time because inbox entries do not record their own timestamp.

## Containers, branches and review

**What changed and why.** Nodes use isolated lanes/containers where configured by the current implementation, while graph-level milestone review handles final integration. Do not assume every node creates an individual PR or reviewer loop. A node may opt out with `isolation: "host"` when the task genuinely needs the real machine (desktop/Hyprland, `~/.config`, hardware); host nodes keep the host command gate and lock.

**Installing Podman.** Linux: `sudo pacman -S podman` (Arch), `sudo apt install podman` (Debian/Ubuntu), or `sudo dnf install podman` (Fedora). macOS: `brew install podman && podman machine init && podman machine start`. For rootless containers your user must be listed in `/etc/subuid` and `/etc/subgid` (run `podman system migrate` after changing them). Graphview caches `podman version` at startup; Settings → Runtime & Git shows the version or per-platform commands, with copy buttons and a **Re-check** button (`/api/podman/status?refresh=1`). If Podman is missing, container runs are blocked with setup instructions; host-only graphs still run. There is no Docker support.

**Image: `.graph/Dockerfile` and `.graph/container.env`.** A project's `.graph/Dockerfile`, when present, replaces the bundled `app/docker/Dockerfile` (Debian stable-slim with git, curl, build tools, Python, Node LTS, ripgrep, jq, iproute2 and procps). Images are tagged by a hash of the Dockerfile text and built lazily. A node that needs a tool may add it to `.graph/Dockerfile`; the engine rebuilds and recreates the container at the next node, keeping the clone but losing running processes. An early environment node can write the Dockerfile for a new project. Never put secrets in it: put them in `.graph/container.env`, which is passed with `--env-file` when present; the engine adds `container.env` to `.graph/.gitignore`. Otherwise no host environment variables reach the container. Each container installs its own dependencies in its clone; host `node_modules` is not shared.

**Secrets and env layers.** Project secrets are stored outside the repo in `<data dir>/<project id>/secrets.json` (mode `0600`) and managed under Settings → Secrets: the API lists names only, and a saved value is never returned again. A node gets a variable only when it declares the name (`secrets: ["DEPLOY_TOKEN"]`, agent and join nodes, max 32), so one node's secret is not visible to another. Layered env files apply to every node, lowest precedence first: `.env` < `.env.graphview` < `.graph/<graph>/env`; declared secrets win over layers of the same name. Injected values are scrubbed from transcripts, run views, exports and notifications, including their JSON-, URL-, hex- and base64-encoded forms (best-effort, like the existing export redaction: values shorter than 4 characters and split or partially printed secrets can still evade).

**Isolation host and mounts.** One container per lane (a maximal chain of nodes; divergences and forks start new lanes), named `gv-<short-project-hash>-<graph>-<lane>` and labelled with project/graph/lane/server. The lane clone lives under `~/.local/share/graphview/<project id>/lanes/<project id>/<graph>/<lane>` (the project id appears twice: once in the per-project data dir and once under `lanes/`) and is bind-mounted read-write at the *same absolute path* inside the container, which runs with a rootless user namespace (root inside maps to your host user, so files stay yours). The container never sees the host repository; agents may use git freely but cannot push. Nodes can declare `mounts: [{ path, mode: "ro"|"rw", why }]` (max 10) for other host paths, mounted at the same absolute path, read-only unless `rw` is required. Home/system directories, their parents and credential stores (SSH and cloud keys, the Graphview config dir with `credentials.json`) are rejected, even read-only. The `why` sentence is shown in the Architect proposal diff, where new mounts, `rw` modes and `isolation: "host"` are highlighted. File tools can read the clone plus all mounts, and write only the clone plus `rw` mounts. No command gate or per-graph lock applies inside containers.

**Branches and integration.** The graph uses `gv/<graph>/main` as its working target and fork branches as needed. A first run can start from an existing branch or PR head instead of the project's current HEAD (**From branch/PR…** next to Run): the branch is validated with `git check-ref-format`, a PR is read through `gh`, and the graph branch is created at that commit without touching your checkout. Fork joins integrate branches into the parent target; conflicts are handled through the join workflow. The PR backend setting selects local or GitHub-backed graph integration as supported by the implementation. Review/approval belongs to the graph-level milestone; there are no per-node reviewer rounds or `reviewRounds` setting. Check current [container isolation documentation](docs/container-isolation.md) for verified branch and backend behavior.

**Finish and Reopen.** Use the graph menu to finish a graph or reopen a finished one. Finish applies to graphs that are not finished; finished graphs appear at the bottom of the sidebar, dimmed, and can be reopened or reset. Confirm the current implementation's cleanup behavior before assuming particular branches or containers are retained or deleted.

**Container panel and browser.** Select a container-backed node to see its name, image, status, current node, `podman top` processes, listening ports with process names and reachability, mounts with `ro`/`rw` badges and reasons, isolation badge, and relevant graph integration details. The panel polls inspection every 2 seconds while visible. An embedded browser iframe opens `http://127.0.0.1:<host port>/` with no proxy: choose a reachable port or enter a path, reload, open in a new tab, or expand to full screen. Host ports are **assigned fresh by the kernel** with `-p 127.0.0.1::<container port>` and are never stored anywhere — inspection re-reads `podman port` on every request, and the iframe re-points if a mapping changes. If a container cannot start because a published host port is in use, the engine removes and recreates it from the same image and clone (up to twice), records a note in the run and retries; the browser simply uses the new port.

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

Nodes operate within isolated lanes when container isolation is enabled, and fork branches are integrated through joins. Graph-level milestone review/approval governs final integration; this is not a per-node PR-and-reviewer loop. Host-isolation nodes still share the project folder and keep the host gate/lock mitigations. Non-overlapping output contracts remain useful because they prevent merge conflicts between lanes.

The old v1 — with per-node worktrees, the app's own git workflow, checkpoints, and stale re-runs — is preserved as the git tag **`v1-full`**.

## Requirements

- Node >= 22.19
- A git repository to work in. Every graph needs one because each lane is a clone; a non-git project is blocked at run start with instructions to run `git init`. Your uncommitted changes are left out of the graph branch and never touched.
- Podman (rootless) for container-isolated nodes; see [Containers, branches and review](#containers-branches-and-review). Host-only graphs can run without it.

## Setup

```sh
cd app && npm install && npm run build && npm start
```

To run an existing graph, open the Library (sidebar) and use **Import graph bundle…** for a local JSON file, or **Import from URL** with an `https://` URL to a graph JSON file. The server fetches it (10-second timeout, 1 MB cap, private/loopback addresses refused), validates it like any import, and saves it as a new graph — nothing is written if validation fails.

Then open http://127.0.0.1:4317 and sign in under **Settings → Models → Connect a provider** (Anthropic or OpenAI subscription, an OpenAI API key, a GitHub Copilot subscription, one of the built-in OpenCode Go or OpenCode Zen cards, or a custom endpoint). OpenCode Go and Zen are API-key only: paste the key from opencode.ai on its card, or set `OPENCODE_API_KEY` in the environment when you start Graphview. You can also sign in from the terminal: `npm run login -- <provider>`, where `<provider>` is `anthropic`, `openai-codex` (the OpenAI subscription), `openai`, `opencode-go` or `opencode` (an API key), or `github-copilot` (GitHub Copilot subscription, sign-in via device code).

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
  - `subagentModel`: the model subagents use (falls back to the catalog's Savant, then the parent node's model, then `defaultNodeModel`).
  - `verifyModel`: the vision model that judges browser-verification screenshots (falls back to `defaultNodeModel`, then `architectModel`).
  - `customEndpoints`: custom endpoints (`id`, `name`, `baseUrl`, `api`, `keyless`, and `models[]` with an optional `images` flag).
  - `prBackend`: the per-node PR backend, `auto`, `github` or `local` (default `auto`: GitHub PRs when the project has a GitHub remote and `gh` is signed in, otherwise PRs recorded locally).
  - `hostReview`: how a risky host command escalates, `ask` or `auto` (default `ask`: it waits for you; `auto` asks a reviewer model first).
  - `defaultNodeRuntime`: the runtime new agent nodes start with, one of `pi`, `claude-code`, `codex`, `opencode` or `pi-cli` (default `pi`; external runtimes require container isolation).
  - `workers`: remote worker machines (`id`, `label`, `dest` as `[user@]host`, `enabled`, `maxLanes` 1–8); absent or empty means local only.
  - `providerAccounts`: non-secret metadata for each provider account (`slot`, `label`, `enabled`, `createdAt`); API keys and tokens stay in credentials.json.
  - `run`: a partial object holding only the non-default global run settings (see Settings → Run limits), including browser verification's `verifyTimeoutSec` (capture timeout, default 60) and `verifyKeepPerNode` (evidence kept per node, default 10); a key that is absent means its default.

  The Settings dialog edits all of these (the model picks and custom endpoints under Models, `prBackend` and `defaultNodeRuntime` under Runtime & Git, and `hostReview` and `run` under Run limits). A model you did not set falls back to the newest Claude Sonnet when Anthropic is signed in, otherwise to the first available model. An old `{"defaultModel": …}` file is migrated on load.
- `~/.config/graphview/projects.json`: the extra projects you added.
- `~/.config/graphview/dev-servers.json`: per-project dev server ports used by the Preview button (no secrets).
- `~/.local/share/graphview/<project id>/`: the run database, screenshot uploads, browser-verification evidence (`graphs/<graph>/evidence/`), per-lane git clones (`lanes/`) and the project's `secrets.json` (mode `0600`), outside the repo and synced folders — copying a live SQLite file can corrupt it. Lane clones and labelled containers are removed when you Finish a graph or forget it.

### Preview portals

Each project can point at a local dev server. In the Projects menu, click the preview icon next to a project (shift-click to change the port) and enter the port the dev server listens on at `127.0.0.1`. The button opens `/preview/<project id>/`, which Graphview's own authenticated server proxies to that port, so the preview also works from a phone on the tailnet. The proxy only ever connects to `127.0.0.1:<configured port>` (the URL never carries a host or port), forwards no Graphview credentials, and drops cookies in both directions. Graphview does not start the dev server: run it yourself. Apps that load assets from absolute paths (`/src/...`) need their dev server's base path set to the portal URL.

### Screenshots

Uploads are stored in the per-project data dir (`~/.local/share/graphview/<project id>/uploads/`), never in your repo. The Architect and the node agents can open image files in the project with their read tool, **when the model supports images** (for a custom endpoint, tick "images" on the model). Screenshots attached while designing are copied to `.graph/<name>/refs/shot-<n>.<ext>` when you Apply, so nodes can look at them; this is the one thing Apply writes besides `graph.json`. Node agents run in lane clones under the data dir, so that refs folder is added to their read roots and mounted read-only into lane containers at the same project path: cite the absolute path (`<project>/.graph/<name>/refs/shot-<n>.<ext>`) in node prompts. A model without vision gets only the written description.

## Bootstrap: use Graphview on Graphview

This is how the MVP earns its keep: have it change its own repo.

1. `cd /path/to/graphview && PROJECT_DIR="$PWD" npm --prefix app start` (or `cd app && PROJECT_DIR=.. npm start`).
2. Open http://127.0.0.1:4317, create a graph and give it one small, concrete goal, e.g. *"Add a `--dry-run` flag to app/scripts/screenshot.ts and write a test for it"*.
3. Talk to the Architect until its proposal looks right; click **Apply**.
4. Click **Run graph**. Answer questions in the "needs you" list, review PR feedback, approve the graph-PR merge at the milestone, and retry failed nodes after fixing the cause.
5. Review node outputs and approve the graph-level milestone when you are ready to merge into your base branch.

Start on a throwaway repo first. Containers are the isolation boundary for default nodes; host-isolation nodes use a best-effort command gate, not an OS sandbox.

Check commands run in their own process groups. Pause, timeout and normal server shutdown terminate the whole group (SIGTERM, then SIGKILL). If a check cannot be stopped, Graphview reports it and releases its command lock, but you may need to kill it manually. A hard server crash can also leave a check process running; inspect and stop any leftover process before restarting Graphview.

## Layout

- `app/` — the application (`scripts/login.ts` is the login helper)
- `docs/quickstart.md` — install, first project, first Architect goal, run, and where files live
- `docs/deep-links.md` — shareable project, graph, node and panel URLs, including browser history behaviour
- `docs/troubleshooting.md` — common failure modes (server/port, auth, checks, Podman, validation, hooks) and their fixes
- `docs/node-kinds.md` — the contract for graph authors: node kinds, conditions and route edges, fork edges, workspace rules and examples
- `docs/schemas/graph.schema.json` / `docs/schemas/hooks.schema.json` — JSON Schemas (draft 2020-12) for `graph.json` and `.graph/hooks.json`, for editor autocomplete via the `$schema` field
- `docs/container-isolation.md` — the container/branch/PR specification, including verified implementation deviations
- `docs/skills.md` — reusable instructions: SKILL.md format, global/project skills, read-only `.agents/skills`, defaults, per-node skills and proposal diffs
- `docs/knowledge.md` — project knowledge and the constitution: approved rules and facts injected into every Architect prompt and node, Architect proposals, and importing AGENTS.md/CLAUDE.md
- `docs/plan.md` — the current MVP plan and the original design notes
- `v1-full` — git tag with the old, full v1

## License

MIT
