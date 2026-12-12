# Troubleshooting

The most common failure modes, in the order you are likely to hit them.
New here? Start with the [quickstart](quickstart.md) instead.

## Environment doctor

**Settings → Doctor** (or `GET /api/doctor`) checks the machine Graphview is
running on in one place and marks each row OK, Warning or Failed:

- **Node.js** — at least 22.19, the version Graphview supports.
- **Git** — installed and on `PATH`.
- **Podman** — installed, and whether it runs rootless.
- **Server port** — the port that answered this request.
- **Directories** — the config dir and data dir exist and are writable.
- **Project repository** — the project folder exists, is a git repository,
  and has an `origin` remote.
- **Tailscale** — optional, only needed for phone access.

A failed row blocks normal use; a warning row means an optional feature (or
one only some graphs use) is unavailable. The panel has a **Re-check** button
that also re-probes Podman (`/api/doctor?refresh=1`). Fix the item named in
the row's hint, then re-check.

## Server not reachable in the browser

The server binds `127.0.0.1` only — it is never exposed to the network.

1. Confirm it actually started: the console should print
   `Graphview server on http://127.0.0.1:<port>  project: <dir>`. No such
   line means the start command failed earlier (see the error above it) —
   most often dependencies were never installed: `cd app && npm ci` (or
   `npm install`), then `npm run build && npm start`.
2. Check you opened the right port: default `4317`; if you set `PORT`,
   use that. `curl http://127.0.0.1:4317` should return the app, not a
   connection refusal.
3. `start` serves the built client: if the page is blank or assets 404,
   rebuild with `npm run build`. For development use `npm run dev`
   (server + Vite) instead.
4. Phone access is a separate path: only `make run` / `npm run
   start:tailnet` (with `GRAPHVIEW_TAILSCALE=1`) enables it, and remote
   requests need an allowed `Tailscale-User-Login` — see
   [tailnet-access.md](tailnet-access.md).

## Port already in use

Something (usually a previous Graphview) already holds the port, so the
server exits at startup with an address-in-use error.

- Stop the other instance: find it with `ss -ltnp 'sport = :4317'`
  (or `lsof -i :4317`) and kill that process, then start again.
- Or run on a free port: `PORT=4400 npm start`, then open
  <http://127.0.0.1:4400>. (The Makefile and `make run` honour `PORT` too.)

## No model configured / auth and model errors

The server deliberately starts with no provider configured and logs
`no model configured yet: open Settings in the browser to sign in`.

1. Open **Settings → Accounts** and sign in (Anthropic or OpenAI
   subscription, an OpenAI API key, an OpenCode Go/Zen card, or a custom
   endpoint). OpenCode Go/Zen are API-key only: paste the key on its card
   or set `OPENCODE_API_KEY` in the server's environment and restart.
2. Terminal alternative: `cd app && npm run login -- <provider>` with
   `<provider>` one of `anthropic`, `openai-codex` (OpenAI subscription),
   `openai`, `opencode-go`, `opencode`.
3. Keys and tokens live only in `~/.config/graphview/credentials.json`
   (mode `0600`). If a previously saved login stops working, delete that
   entry via Settings and sign in again rather than editing the file.
4. Model missing from the picker? Use **Settings → Models → Refresh
   models**. Catalogs are cached in
   `~/.config/graphview/models-cache.json`; the server also refreshes on
   start (at most once every six hours) and after signing in.
5. A node or the Architect failing immediately with a provider/auth error
   almost always means the model it picked is not signed in: pick another
   model in the composer/node picker, or fix the account above.

## Check failures (`output.check`)

A node's declared `output.check` command runs in its workspace before
`submit_output` is accepted. A non-zero exit re-prompts the same node with
the check output appended — it does not fail the node on the first failure.
Only after repeated check failures (the global `raiseAfter` run setting)
is the node held and raised to the Architect/inbox.

- Read the check output in the node panel: it is the exact command output
  the node received. Fix the code or the check itself.
- If the check command is wrong (e.g. names a script that does not exist
  in the lane), say so in the node panel or inbox — the Architect can edit
  the graph. Checks run inside the node's lane clone, so paths are
  relative to the project, and dependencies must be installed there.
  Milestone checks run networkless over a fresh worktree, but the host
  checkout's installed `node_modules` are linked in read-only, so a check
  that needs an install beyond what the host checkout already has (or
  `.git` metadata) cannot work — fix the command or install on the host.
- If a runaway check will not stop: pause the run or stop the server.
  Check commands run in their own process groups (SIGTERM, then SIGKILL
  on shutdown); a hard server crash can leave one running — inspect and
  stop the leftover process (`ps`, `pgrep -f <command>`) before restarting.

## Container / Podman missing

Container-isolated nodes are blocked when Podman is unavailable; host-only
graphs (`"isolation": "host"` on every node) still run. There is no Docker
support.

1. Install Podman: `sudo pacman -S podman` (Arch),
   `sudo apt install podman` (Debian/Ubuntu), `sudo dnf install podman`
   (Fedora), or `brew install podman && podman machine init && podman machine start` (macOS).
2. For rootless containers your user must be in `/etc/subuid` and
   `/etc/subgid`; after changing them run `podman system migrate`.
   Verify with `podman version` and `podman run --rm hello-world`-style smoke test.
3. Graphview caches the Podman version at startup. After installing or
   fixing it, use **Settings → Containers → Re-check** (or
   `/api/podman/status?refresh=1`) instead of restarting blindly.
4. Container start failing on an in-use host port: the engine removes
   and recreates the container from the same image/clone (up to twice) and
   records a note in the run — host ports are assigned fresh by the kernel
   and never stored. If it persists, check `podman ps -a` for stale
   `gv-…` containers and remove them.
5. Image problems: a project's `.graph/Dockerfile` replaces the bundled
   image and is built lazily (tagged by hash). A broken Dockerfile fails
   the first container node — fix it and the next node rebuilds. Secrets
   belong in `.graph/container.env`, never in the Dockerfile.

## Graph validation errors

Apply (and run start) validate the whole graph; the error list names the
node/edge and the rule. The usual causes, all enforced by
`validateGraph` in `app/src/shared/validate.ts`:

- **Unknown/removed fields**: `command`, `timeoutSec`, `maxAttempts`,
  `review`, `milestone`, route `exitCodes`/`match`, and root `parallelCap`
  were removed — limits live in global Run settings. New proposals using
  them are rejected (graph *files* using some of them load as read-only
  LEGACY; ask the Architect to rebuild those).
- **Cycle detected**: only a `condition`'s route edge may point back to an
  ancestor, inside the same fork scope. Break the cycle or route it
  through a condition.
- **Input not produced upstream**: every `input.files` entry must be
  produced by an upstream node's `output.files` (existing repo files need
  no declaration — remove the entry) or covered by an upstream glob.
- **Parallel nodes may both write …**: two nodes that can run together
  must not declare overlapping outputs. Narrow the globs, or sequence them.
- **Fork/join errors**: a fork group needs ≥2 fork edges, every branch
  feeding exactly one `join`, branch roots fed only by their fork edge,
  milestones in the main workspace.
- **Condition/route errors**: a condition needs ≥2 routes, every outgoing
  edge carries a declared `route`, `route` is forbidden elsewhere, and a
  condition's `output.files` must be `[]` (agents need ≥1 output).
- **Bad paths**: input/output paths must be relative, non-empty, no `..`,
  no negation; mounts must be absolute/`~`, not home or a protected system
  directory (or its parent), not inside a protected subtree such as `/run`,
  at most 10, each with a `why` sentence.
- **Bad ids/names**: node `id` must match `^[a-z0-9][a-z0-9-]{0,62}$`,
  route names `^[a-z0-9][a-z0-9-]{0,31}$`, graph `name` a simple identifier.

For editor autocomplete while hand-editing, add
`"$schema": "../../docs/schemas/graph.schema.json"` at the top of
`graph.json` (path relative to `.graph/<name>/graph.json`); the app itself
ignores that field. Full contract: [node-kinds.md](node-kinds.md).

## Run blocked or warned by preflight

Pressing Run shows a preflight sheet before anything starts: git state
(dirty tree, merge/rebase in progress, divergence from upstream), the
container runtime (when a node needs isolation), mount paths, the token
budget against a rough per-graph estimate, and whether each selected
model is available and has enough context. Each row carries a one-line
fix. **Fail** rows block the start until fixed; **Warning** rows (dirty
tree, diverged branch, over-budget estimate) can be overridden with
**Start anyway**. The same checks back `GET /api/graphs/:name/run/preflight`,
and `POST /run` refuses to start past a failure (or past a warning
without `{force: true}`). Resuming or attaching to an already-started run is not gated on warnings — only failures block it. Scheduled automations are not preflight-gated; other direct engine starts bypass this gate too.

## Run blocked: "not a git repository"

Every graph needs a git repo because each lane is a clone. Run
`git init` (and ideally a first commit) in the project and restart the
run. Uncommitted changes are left out of the graph branch and are never
touched by Graphview.

## Hooks silently not firing

`.graph/hooks.json` is fail-open by design: a missing file means no hooks,
and a malformed file is ignored with one warning per file version on the
server console (`[graphview] hooks: ignoring …`). Check the console for
that warning, validate the file against
[`docs/schemas/hooks.schema.json`](schemas/hooks.schema.json) (add
`"$schema": "../docs/schemas/hooks.schema.json"` for editor help), and
remember only `node_start`, `node_done`, `node_failed` and `tool_pre`
exist, each handler needs a non-empty `command` or `url`, and edits take
effect on the next event (re-stat'ed per fire, no restart needed).
