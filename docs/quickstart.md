# Quickstart

## Try the demo first

Run `graphview --demo` to start Graphview without an API key. The server labels itself as demo mode
and uses a deterministic faux model to propose a small welcome-page graph and complete its node.
Open the local URL printed by the server, send any goal in the Architect chat, review and apply the
proposal, then start the run. Demo project files, settings and run data live in a temporary directory
and are deleted when the server exits. Press Ctrl+C to stop it.


From install to a first finished graph in about ten minutes. For everything
that can go wrong along the way, see [troubleshooting.md](troubleshooting.md);
for the exact graph contract, see [node-kinds.md](node-kinds.md).

## 1. Install and start

Requirements: Node >= 22.19 and a git repository to work on (see step 2).
Podman (rootless) is needed only for container-isolated nodes; host-only
graphs run without it.

```sh
cd app && npm install && npm run build && npm start
```

Then open <http://127.0.0.1:4317>. The server listens on `127.0.0.1` only;
set `PORT` before starting to change the port (e.g. `PORT=4400 npm start`).

From the repo root, `make run-local` does the install/build/start in one go,
and `make run` additionally exposes the UI on your phone over Tailscale
(see [tailnet-access.md](tailnet-access.md)).

Sign in under **Settings → Accounts** — Anthropic or OpenAI subscription, an
OpenAI API key, an OpenCode Go/Zen API key, or a custom endpoint. From the
terminal instead: `cd app && npm run login -- <provider>` where `<provider>`
is `anthropic`, `openai-codex`, `openai`, `opencode-go` or `opencode`.
An OpenCode key can also come from the `OPENCODE_API_KEY` environment
variable at server start. Until a model is configured the server still runs
and prints `no model configured yet: open Settings in the browser to sign in`.

## 2. First project

The default project is `PROJECT_DIR` (an absolute path) if set, otherwise
the directory you started the server in. Add more projects from the sidebar
when the server is running.

Every graph needs a git repository: each lane is a clone, so a non-git
project is blocked at run start — run `git init` in it first. Your
uncommitted changes are left out of the graph branch and never touched.
Start on a throwaway repo for your first run.

## 3. First Architect goal

1. In the sidebar, create a graph and describe the goal in the Architect
   chat — one small, concrete goal, e.g. *"Add a `--dry-run` flag to
   app/scripts/screenshot.ts and write a test for it"*. Pick the Architect's
   model in the composer, or leave it on Auto.
2. Talk to the Architect until its proposed graph looks right, then click
   **Apply**. Apply is your decision and never commits: it writes
   `.graph/<name>/graph.json` (plus copies of any screenshots you attached
   while designing, to `.graph/<name>/refs/`). The app validates the
   proposal first — no cycles, inputs produced upstream, parallel nodes
   cannot share outputs, safe relative paths.
3. Click **Run graph**. Nodes run in dependency order, a few at a time.
   Answer questions in the "needs you" list, review failures, and approve
   the graph-level milestone when you are ready to merge into your base
   branch. Failed nodes can be retried manually from the inbox once the
   cause is fixed. **Finish**/**Reopen** are in the graph menu.

Hand-authoring `graph.json` instead of using the Architect? Paste this at
the top of the file for editor autocomplete — the app ignores the extra
`$schema` field (`checkShape` in `validate.ts` does not reject unknown
root fields):

```jsonc
{
  "$schema": "../../docs/schemas/graph.schema.json",
  "name": "my-graph",
  "goal": "…",
  "version": 1,
  "nodes": [ /* … */ ],
  "edges": [ /* … */ ]
}
```

That path is relative to `.graph/<name>/graph.json`; adjust it to wherever
the schema lives in your checkout. The same trick works for
`.graph/hooks.json` with `"$schema": "../docs/schemas/hooks.schema.json"`.
The schemas describe shape only — graph-wide rules (cycles, fork/join
closure, inputs produced upstream, route/edge matching) are checked by the
validator at Apply/run time. See [node-kinds.md](node-kinds.md) §1 and §8.

## 4. Where files live

In your project repo:

- `.graph/<name>/graph.json` — the applied graph. `.graph/<name>/refs/` —
  screenshots attached while designing (only written on Apply).
- `.graph/hooks.json` — optional lifecycle hooks (trusted project code;
  [node-kinds.md](node-kinds.md) §8, schema in `docs/schemas/hooks.schema.json`).
- `.graph/Dockerfile`, `.graph/container.env` — optional container image
  and container environment (never put secrets in the Dockerfile).

Outside the repo (never commit these):

- `~/.config/graphview/credentials.json` (mode `0600`) — the only place API
  keys and OAuth tokens are stored.
- `~/.config/graphview/settings.json` — models, custom endpoints, run
  settings; no secrets.
- `~/.config/graphview/projects.json` — extra projects you added.
- `~/.local/share/graphview/<project id>/` — run database, screenshot
  uploads, and per-lane git clones under `lanes/` (outside synced folders;
  copying a live SQLite file can corrupt it).

## 5. Next

- [node-kinds.md](node-kinds.md) — node kinds, conditions/routes, forks/joins, hooks.
- [container-isolation.md](container-isolation.md) — lanes, Podman, branches, PR backend.
- [troubleshooting.md](troubleshooting.md) — when something does not start or a node fails.
