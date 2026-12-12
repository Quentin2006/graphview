# Container isolation, lanes and the graph PR — implementation specification

This document is the contract for the `agent-container-isolation` change. It is written so that
independent implementers (schema/validation, Podman module, git-flow module, two engine passes,
two UI parts) can code against the same interfaces without coordinating. The shared types are
already committed in `app/src/shared/{types,runstate,settings}.ts`; **do not change them further**
without updating this document first.

Conventions: TypeScript, Node >=22 running `.ts` files directly, ES modules with explicit `.ts`
import extensions, 2-space indent, double quotes. All new files are additive and optional: old
`graph.json` files and old run states must stay readable. Dyno/Durable docs use `null`, not
`undefined`, and normalize missing fields on load (see `normalizeRunDoc` in `run.ts`).

---

## Implementation notes (verified against the code)

The sections below are the specification. Where the implementation deliberately differs, the code wins:

* **Graph branch name:** the graph branch is `gv/<graph>/main`, not `gv/<graph>`, because Git's
  files ref backend cannot hold both `refs/heads/gv/x` and `refs/heads/gv/x/n/<node>`.
  Node branches (`gv/<graph>/n/<node>`) and fork branches (`gv/<graph>/f/<root>`) are unchanged.
  The lanes module still uses `gv/<graph>` as its logical `target`/`base`; the engine normalizes it
  to `gv/<graph>/main` when calling git. The milestone graph PR uses the `main` suffix branch.
* **`.graph/container.env`:** the engine adds `container.env` to `.graph/.gitignore` when a lane
  container is started with an env file (a fresh entry is appended; an existing entry is kept).
  This keeps injected secrets out of `git add -A` in every lane clone.
* **Mount paths:** `~` mount paths are expanded to the host home before being passed to Podman
  and before file-tool roots are computed, so the container path and the host tool path agree.
* **Integration tests (§11.2):** the real-Podman suite (gated behind `GV_PODMAN_TESTS=1`) covers
  (1) two lane containers serving port 3000 at once through freshly read host ports, (2) background
  processes dying with their container, and (3) file ownership is automated: a file created inside
  the bind-mounted lane directory is owned by the host user. The Finish/Reopen integration case is not
  automated; its behavior follows from the Finish implementation.
* **Milestone legacy compatibility:** `scope: "working-tree"` is ignored by graph-PR milestones;
  the old commit-tool candidate logic remains only for replaying pre-existing run states.
  `approve` is a removed field (`loadGraph` drops it); the `mergeNeedsApproval` run setting alone
  decides whether the graph-PR merge waits for the user in the inbox.
* **No per-node PRs, reviewer rounds or `GraphNode.review`:** sequential lane-mates share one lane
  clone and lane branch (`gv/<graph>/l/<lane>`); a terminal lane head merges into `gv/<graph>/main`
  on the host. The only PR is the single graph PR recorded as `GraphPrInfo` (`LiveRunState.graphPr`),
  opened/merged by a milestone. `review` is in `REMOVED_NODE_FIELDS` in `validate.ts` (new proposals
  using it are rejected; `loadGraph` deletes it from old files), and the removed per-node review
  settings are not run settings: the engine settings parser silently ignores and strips them.
  `submit_review` (in `run.ts`) is unrelated: it is the read-only host-gate reviewer that returns
  `allow`/`deny` for one risky host command, available only inside a host-review conversation.

## Dependency cache (host lanes, E1 / BUG-6)

Host-isolation lanes no longer each pay a full install. When a host lane is prepared
(`prepareNodeLane` in `run.ts`, after inputs are merged) and has no complete
`node_modules` (a tree stamped with a marker naming the current hash — see Hit),
the engine calls `ensureLaneDeps` (`app/src/server/engine/deps-cache.ts`):

* Key: `sha256` over every directory with both `package.json` and
  `package-lock.json` governing the lane (the root and first-level subdirs such as
  `app/` — a lone lockfile with no matching `package.json` participates in nothing);
  entries live in `<dataDir>/deps/<hash>/` with a `.complete` marker naming the hash.
  Changing a lockfile (or `package.json`) is a different key, so stale entries are
  simply never read again. The key also mixes in the Node version, since native
  deps differ across it. A cache entry is trusted only when its marker names its
  own hash and every expected tree is present.
* Hit: `node_modules` trees are **copied** from the entry into the lane, each via a
  temp dir under `<dataDir>/deps/.lane-tmp/` (outside the lane, so a leftover can
  never be picked up by `git add -A`) renamed into place, so an interrupted copy
  never leaves a partial tree behind. All copies use `verbatimSymlinks: true`:
  relative links inside `node_modules` (`.bin/*`, workspace links) stay relative
  and resolve inside the destination tree — without it, `fs.cp` rewrites them to
  absolute paths into the source lane/cache entry, which break when that source
  is removed or pruned. Copies, not the legacy fork path's symlinks
  (`linkDeps`): lane commits use plain `git add -A`, which would record an outside
  symlink as a change, and a shared symlink would let one lane's install mutate the
  others. A lane tree counts as ready only with the completion marker stamped after
  a full install/copy into it, naming the current hash.
* Miss: `npm ci` runs once per governing manifest dir (e.g. in `app/`) under a
  cross-process file lock (`<hash>.lock`, so concurrent lanes cannot corrupt or
  duplicate the entry — readers copy under it too, and prune skips locked entries).
  The install runs in a staging dir sibling to the manifest dir (only
  `package.json`/`package-lock.json`/`.npmrc` are copied in) and its
  `node_modules` is swapped into the lane only after the install succeeds, so a
  failed install — `npm ci` wipes its target's `node_modules` first — leaves the
  lane's existing deps intact. The installed trees are then copied to a cache
  publish staging dir (`<hash>.tmp-…`), stamped with the `.complete` marker, and
  atomically renamed into `<dataDir>/deps/<hash>/`. Failures are best-effort —
  prep never blocks on them and the agent can install itself. Other
  managers/trees are left to the agent.
* Sweep: every `ensureLaneDeps` call — including the "present" fast path for an
  already-ready lane — first sweeps temp dirs older than an hour left by
  hard-killed runs (cache publish stagings, lane-copy temps in
  `<dataDir>/deps/.lane-tmp/`, and legacy lane-local / install-staging dirs).
  Younger dirs, and publish stagings whose hash lock is held, are left alone.
* Bound: after each publish, oldest entries are pruned down to 3 (skipping any in
  use). Delete `<dataDir>/deps` any time to reset manually.

Container lanes are unchanged: the cache is not mounted into containers because
host-built `node_modules` may contain platform-specific binaries that do not run
in the image, and a read-only mount would need container-fingerprint/mount changes
in `podman.ts`. Container agents keep installing in their own clone.

---

## 0. Scope and the agreed decisions (unchanged)

A. **Isolation.** Every agent and join node runs in a rootless Podman container by
default. Podman only; no Docker support. A node may set `isolation: "host"` (agent nodes only). The Architect chooses host isolation only when the task needs the real machine:
desktop/Hyprland, `~/.config`, hardware. Conditions and milestones need no shell, so they do not
run containers. Rootless root inside the container maps to the host user: agents have root, may
`apt install` anything, and host files stay owned by the user.

B. **Branch model.** Requires a git repo. A non-git project blocks the run with a message
offering to initialize git. On first run the graph gets branch `gv/<graph>/main` from the current HEAD.
Uncommitted changes in the user's checkout are left out and a warning note is recorded in the run.
The user's own checkout is never touched. The graph is split into **lanes**: maximal chains of
nodes; a new lane starts at every divergence (a node with several children, or a node with several
parents). Plain parallel siblings (not forks) get separate lanes. Each lane has its own directory
under the per-project engine data dir (`~/.local/share/graphview/<project id>/`, i.e. `<dataDir>` below):
`<dataDir>/lanes/<project hash>/<graph>/<lane>`. That directory
is a git clone of the host repo (origin = host repo path), created by the engine on the host and
checked out at the lane's base. It is bind-mounted into the lane container at the **same absolute
path**, so file tools and prompts need no path translation. The container never sees the host
repo: agents may use git freely in their clone and cannot push. All fetch/push between clone and
host repo is engine-owned on the host. Sequential nodes in a lane share the lane container and
clone. Sequential nodes in a lane share the lane branch `gv/<graph>/l/<lane>`; inside a fork the
lane branch is `gv/<graph>/f/<branch-root>`. A node with several parents starts only after its
parents' lane heads have been merged into its lane clone.

C. **Lane commits, then one graph PR at the milestone (no per-node PRs).** After `submit_output`
passes (declared outputs exist, check passes inside the container), the engine auto-commits all
changes in the lane clone with the user's git identity (message = `Graphview: <graph>/<node>` plus
the node's summary) and fetches the lane branch into the host repo. Sequential lane-mates keep
working on that same lane branch and clone; when a lane head is terminal (the node has no outgoing
edges) the engine merges it into the graph branch `gv/<graph>/main` on the host (fast-forward when
possible, else a merge commit). A non-terminal head is handed to the successor lane, whose inputs
are merged into its clone before that node starts; a conflict there is deferred to the successor
node to resolve, not to a reviewer. There is **no per-node PR, no per-node reviewer conversation
and no review-round loop**, and `GraphNode` has no `review` field: `review` is a removed node field
(`REMOVED_NODE_FIELDS` in `validate.ts`; new proposals using it are rejected and `loadGraph` deletes
it from old graph files). Only a **milestone** delivers the graph: the milestone agent itself reviews
the full graph diff (`gv/<graph>/main` against the base branch the graph started from) and finishes
with `submit_output(files: [], summary, verdict)`. On `changes` the feedback raises the milestone
into the inbox. On `approve` the engine opens or updates the one graph PR from `gv/<graph>/main`
into the base branch and merges it — gated by the `mergeNeedsApproval` run setting, which parks a
held Allow item in the inbox when on. PR backend setting `prBackend: "auto" | "github" | "local"`
(default auto) selects how that single graph PR is handled: `github` = when origin is a GitHub
remote and `gh auth status` succeeds, push the graph branch, `gh pr create`, `gh pr merge`, then
fetch; `local` = merge the graph branch into the base directly on the host. The run state records
that one graph PR per graph as `GraphPrInfo` (`backend`, `base`, `head`, `headSha`, `state`,
and number/url for GitHub) on `LiveRunState.graphPr`, so the UI can show it. The `submit_review`
tool is a different thing entirely: a read-only host-gate reviewer for risky host commands (see §6.3).

D. **Forks and joins become branches.** A fork group creates `gv/<graph>/f/<root>` for each branch
from the source's target branch at the fork point; each branch is its own lane and container.
Fork-lane heads are committed on their fork branch and integrated by the join (see C): merge-all
joins merge every fork branch into the parent target; pick-one merges only the chosen one. The
existing `pickBy` agent/user semantics stay. Conflicts go to the join's resolver agent, which runs
in its own container on a clone. **Milestones are the graph PR** (see C): the milestone reviews the
graph diff and, on approval, the engine opens or updates the single PR from `gv/<graph>/main` into
the base branch and merges it only after the user approves in the inbox (when `mergeNeedsApproval`
is on). A milestone has no options: the old `scope`/`approve` fields are removed fields, dropped by
`loadGraph` from old graphs.

E. **Container image.** `.graph/Dockerfile` in the project if present, else bundled
`app/docker/Dockerfile`, based on `debian:stable-slim` pinned by `@sha256:` digest with git, curl, ca-certificates,
build-essential, python3, python3-pip, python3-venv, Node LTS + npm, ripgrep, jq, iproute2 (for
`ss`), procps. Debian's PEP 668 marker (`EXTERNALLY-MANAGED`) is removed so plain `pip install`
works in a lane; `python3-venv` remains available for isolated environments. The bundled image is multi-arch: the Node tarball follows the build architecture (amd64 → x64, arm64 → arm64, via `TARGETARCH` with a `dpkg` fallback) and is verified against `SHASUMS256.txt` (`sha256sum -c`) before extraction. Images tagged by content hash, built lazily with `podman build`, cached. The image
is rebuilt when a merged commit changes `.graph/Dockerfile`, and a lane's container is recreated
at its next node start (the clone persists; running processes are lost). Nothing is automatic
about Dockerfile edits: a node that finds a needed tool may add it to `.graph/Dockerfile` itself,
and the Architect may add a dedicated environment node (e.g. the first graph in a project) that
writes `.graph/Dockerfile`. The node prompt tells agents this. Each container installs its own
dependencies (npm install etc. in its clone): no host `node_modules` linked or shared.

F. **Container run.** One container per lane. `podman run -d --name gv-<short project hash>-<graph>-<lane>`
with labels `graphview.project`, `graphview.graph`, `graphview.lane`, `graphview.server`;
rootless `--userns` default (root inside), lane dir mounted rw at the same path, workdir at the
clone, union of declared node mounts for the lane (each `ro` unless its node declares `rw`, least
privilege), `--env-file .graph/container.env` when that file exists (engine ensures
`.graph/container.env` is in `.gitignore`), otherwise NO host environment variables. Network:
default rootless network, with container ports 3000, 3001, 4000, 4173, 5000, 5173, 8000, 8080,
8888 published on 127.0.0.1 using an empty host port (`-p 127.0.0.1::<port>`): the kernel picks
a free host port at that moment and Podman holds it while the container runs. **Port rules:**
(1) Host port numbers are never stored by Graphview. Every consumer (inspection API, UI, tests)
re-reads `podman port <ctr>` each time. (2) If starting/restarting a lane container fails because
a host port is in use (e.g. after a reboot another program holds the port), the engine removes and recreates that container from the same image and clone, records a
short note in the run (not a failure), and retries the recreate at most twice before failing the
node with a clear message. The node prompt tells agents to serve web apps on `0.0.0.0` on one of
the published ports. `sleep infinity` as PID 1 (or `--init`). Every agent bash call and check
command runs via `podman exec`, with timeouts; abort kills the exec. Containers
survive Graphview restarts and are reattached by label; containers whose graph no longer exists
are reaped at startup. Containers stay up when a graph pauses, fails or finishes running. They
are stopped and removed, and lane dirs deleted (all commits already live in the host repo), only
when the user FINISHES the graph (G).

G. **Graph finish state.** Add a `finished` graph status. Finish (allowed when not running; pauses
first if needed) stops/removes all the graph's containers, deletes lane dirs and marks the graph
finished. Finished graphs appear at the very bottom of the sidebar with struck-through titles.
Reopen returns the graph to its previous non-running status; lanes are recreated from the gv
branches on the next run. Run (and the Architect's `resume_run`) refuses a finished graph: Reopen
is the only way out of `finished`, so `finishedAt`/`previousStatus` are cleared in one place.
Routes: `POST /api/projects/:pid/graphs/:name/finish` and
`POST /api/projects/:pid/graphs/:name/reopen`, matching `app.ts` style.

H. **Command gates.** Inside containers there is no command classification at all: no git block,
no hold, no outside-write check, no per-graph lock (each lane has its own clone, dependencies and
ports). Host-isolation nodes keep today's `classify()` and lock behavior unchanged. File tools
(read/write/edit) run in the server process; for container nodes they are confined to the lane
clone plus mounts (read: all, write/edit: clone + rw mounts), for host nodes as today. The roots
follow the graph while a node runs: editing its mounts (the `edit_graph`/save path through
`syncGraph`) or re-resolving the lane's mounts on an exec refreshes them, so a removed `rw` mount
stops being writable and an added one becomes readable without restarting the node.

I. **Mounts.** `NodeMount { path, mode: "ro" | "rw", why }`, optional `mounts?: NodeMount[]` on
agent and join nodes, at most 10. Path rules and the proposal-diff highlight as specified
below.

J. **Container inspection API.** Per-lane container status, image, current node, process list
(`podman top`), listening TCP ports (`podman exec <ctr> ss -ltnpH`, with process name), current
published-port mapping (`podman port`, read every request); each listening port marked reachable
or not. `GET /api/projects/:pid/graphs/:name/containers` and
`GET .../containers/:lane`. Embedded browser: iframe at `http://127.0.0.1:<hostPort>/` using the
latest inspection response. No proxy.

K. **Podman missing.** Detect `podman version` once (cached; re-check on demand). If missing,
container runs are blocked and a status route returns setup instructions (Arch `sudo pacman -S
podman`, Debian/Ubuntu `sudo apt install podman`, Fedora `sudo dnf install podman`, macOS `brew
install podman && podman machine init && podman machine start`, plus rootless subuid/subgid hint).
Host-only graphs still run.

L. **Settings.** `prBackend` (backend for the single graph PR, see C) and `hostReview`
(`"ask" | "auto"`: how a risky host command escalates — to the user, or to the read-only host-gate
auto-reviewer first), in `GET`/`PUT /settings`. There are no per-node reviewer settings.

M. **Architect prompt** explains the container default and when to use host isolation; lanes
(overlap rule now prevents merge conflicts rather than corruption: keep it); lane commits and
terminal-lane merges into the graph branch are built in, and there are no per-node PRs or reviewer
rounds (the milestone reviews the whole graph; do not create separate review nodes); mounts with least
privilege; `.graph/Dockerfile` and the environment-node pattern; published ports; milestones as
the graph PR; no secrets in Dockerfile, use `.graph/container.env`. Hard rules stay in the prompt;
detailed guidance later moves into a built-in Architect-only skill.

N. **Tests.** Fake podman CLI runner (injectable) and fake `gh`. `gitflow.ts` tested with real git
in temp dirs. Existing `run-*.test.ts` suites must keep passing via an injected fake container
runtime or a test-only host default. Real Podman integration only when `GV_PODMAN_TESTS=1` and
podman present: two lane containers serving port 3000 at once, both reachable; background
processes dying on Finish; clone files owned by host user.

---

## 1. Shared types (already written; implementers code against these)

### 1.1 `app/src/shared/types.ts`

```ts
export interface NodeMount { path: string; mode: "ro" | "rw"; why: string }
export type Isolation = "container" | "host";
```
`GraphNode` gains two optional fields:
`isolation?: Isolation` (agent only, default `"container"`),
`mounts?: NodeMount[]` (agent and join; max 10).
There is no `review` field on `GraphNode` (see §1.4).
`GraphEdge.fork` keeps its name but now means a git branch/lane, not a detached worktree.

### 1.2 `app/src/shared/runstate.ts`

`GraphStatus` gains `"finished"`. New exported types: `NodeIsolation`, `LaneInfo` and
`GraphPrInfo` (`backend: "local" | "github"`, `base`, `head`, `headSha`,
`state: "open" | "merged"`, optional PR `number`/`url`) — the single current graph PR, not a
per-node record. `LiveNode` gains optional `isolation` and `lane`. `LiveRunState` gains optional
`lanes: Record<string, LaneInfo>`, `graphPr: GraphPrInfo`, `notes: string[]`, `finishedAt`,
`previousStatus`.

### 1.3 `app/src/shared/settings.ts`

New exported types/constants: `PrBackend`, `PR_BACKENDS`, `HostReview`, `HOST_REVIEWS`
(`"ask" | "auto"` — see §0.C), `IsolationSettings` (`prBackend`, `hostReview`), `PodmanStatus`.
`SettingsView` extends `Partial<IsolationSettings>` (optional on the wire for older servers/test
fakes; the updated settings API always sends both, defaulted) and has optional `podmanAvailable`;
`SettingsPatch` extends `Partial<IsolationSettings>`. `RunSettings` has no per-node review keys.

### 1.4 Validation rules to add (schema/validation implementer)

In `app/src/shared/validate.ts`, using the existing `checkShape` shape checks:

* `isolation`: allowed only on `agent`; must be `"container"` or `"host"`.
* `review`: a removed node field — it is in `REMOVED_NODE_FIELDS`, so a new proposal using it is
  rejected, and `loadGraph` deletes it from old graph files. (No replacement field exists.)
* `mounts`: allowed only on `agent` and `join`; an array of at most 10 objects, each:
  * `path`: non-empty string; either starts with `/` or starts with `~/`; no NUL; no `..`
    segment (`split(/[\\/]/).includes("..")`); after expanding `~` to the host home, must not
    equal `/`, `~`, the home dir itself, nor any of
    `/etc /usr /bin /sbin /lib /lib64 /boot /dev /proc /sys /var /home /root`;
    must not be a **parent** of any of those absolute protected paths (i.e. the resolved path
    must not be a prefix directory of one). Sibling directories under `/home` (e.g.
    `/home/alice`) are fine for that user's own home; the check is about parents.
    `/run` (and its legacy alias `/var/run`) is refused at any depth, because it holds host
    runtime sockets and state (session D-Bus, Wayland, keyring/gnupg agents, podman/libpod):
    `/run/user/<uid>` and `/var/run/user/<uid>` are rejected too.
  * `mode`: `"ro"` or `"rw"`.
  * `why`: non-empty sentence (trimmed length >= 8, contains at least one space) shown at approval.
  * No two mounts with the same path; a mount that is a strict parent of another mount is
    allowed only when both have the same `mode` (prevents a `rw` escape through a parent).
* Effective isolation helper: `effectiveIsolation(node): Isolation` returns `node.isolation ?? "container"`.
* The proposal diff (`app/src/client/proposalDiff.ts` / `ProposalDiff.tsx`) must highlight
  `isolation` changes and `mounts` entries prominently (new mounts show path, mode and `why`).

`analyzeLanes` is a NEW pure module, not part of validation: see §3.1.

---

## 2. Repository, branches and lanes

### 2.1 Names

* `projectHash` = `projectId(projectDir)` from `engine/paths.ts` (16 hex chars).
* `shortProjectHash` = first 8 chars of `projectHash`.
* `gvBranch(graph)` = `gv/<graph>/main` (the logical target the lanes module names `gv/<graph>`
  is normalized to this by the engine when calling git — see Implementation notes).
* `targetBranch(graph, forkRoot?)` = `gv/<graph>/f/<forkRoot>` when inside a fork, else `gvBranch(graph)`.
* `laneBranch(graph, laneId)` = `gv/<graph>/l/<laneId>` (sequential lane-mates share it; there is
  no per-node branch).
* `forkBranch(graph, rootId)` = `gv/<graph>/f/<rootId>`.
* `laneDir(dataDir, projectHash, graph, laneId)` = `<dataDir>/lanes/<projectHash>/<graph>/<laneId>`.
* `containerName(shortProjectHash, graph, laneId)` = `gv-<shortProjectHash>-<graph>-<laneId>`.
  All components are already restricted to `[A-Za-z0-9_-]` by `NAME_RE`/`NODE_ID_RE`;
  `laneId` uses only lowercase letters, digits and hyphens.

### 2.2 `app/src/shared/lanes.ts` (pure)

```ts
export interface Lane {
  /** Stable id: see algorithm below. */
  id: string;
  /** Node ids in lane order (graph order restricted to this lane). */
  nodes: string[];
  /** Target branch for all nodes in this lane (gv/<graph> or gv/<graph>/f/<root>). */
  base: string;
  target: string; // identical to base; kept for readability at call sites
  /** Lane ids whose nodes feed into this lane (parents), in stable graph order. */
  parentLanes: string[];
  /** Fork membership: undefined outside a fork, else the branch root id. */
  forkRoot?: string;
  /** The fork group's source node id, when in a fork. */
  forkSource?: string;
  /** The lane containing the fork source (undefined at top level). */
  parentForkLane?: string;
}
export interface LaneAnalysis {
  lanes: Lane[];
  laneOf: Record<string, string>;
}
export function analyzeLanes(graph: Graph): LaneAnalysis;
```

Algorithm (deterministic; no I/O):

1. Compute parent/child maps from `graph.edges` (dedupe repeated edges), preserving graph node
   order. Fork edges are ordinary edges for reachability but also mark `forkRoot = e.to` and
   `forkSource = e.from` for their target.
2. A **divergence** is any node with `children.length > 1` or `parents.length > 1`, plus every
   graph root and every target of a fork edge. A lane = a maximal chain between divergences:
   walk forward from each divergence node; add each single-child/single-parent successor; stop
   before the next divergence. The divergence node belongs to both the incoming lane (as its last
   node) and each outgoing lane (as its first node) **except** that a fork edge's target starts
   its new lane and is not duplicated in the source lane. Plain parallel siblings (a source with
   two non-fork children) get one outgoing lane each.
3. Lane id: `rootId` for the lane starting at a fork edge target; otherwise the id of the first
   distinct non-shared node in the chain, falling back to `<sourceId>-<childId>` when a chain has
   only shared nodes. Slugify to lowercase/digits/hyphens; append `-2`, `-3`, ... on collision.
4. `base`/`target` = `gv/<graph>/f/<forkRoot>` inside a fork, else `gv/<graph>`.
5. `parentLanes` = lane ids that contain any parent of any node in the lane (excluding its own
   id), in graph order, deduped.

Example: `a → b → c`, `b → d` gives lanes `[a,b]`, `[b,c]`, `[b,d]` with ids chosen by rule 3.
Fork `a → b (fork)`, `a → c (fork)` gives lanes `[a]`, `[b, ...]`, `[c, ...]` with fork roots
`b` and `c`. The function never reads git or the filesystem and must be exhaustively unit-tested.

### 2.3 Git-flow preconditions (at `startRun`)

`requireGit` (in `workspaces.ts`) is replaced by the new `gitflow.ensureGraphBranch`: the whole
repo must be a git repo, regardless of fork/milestone presence, because every node now clones it.
If not, the run is blocked with:
`"Graph \"<graph>\" needs the project folder to be a git repository. Run 'git init' in <projectDir> and try again."`

On first run (no `gv/<graph>/main` ref in the host repo):
1. Verify HEAD exists (unborn HEAD is a clear error: commit something first).
2. Record `baseCommit = rev-parse HEAD` and `baseBranch = symbolic-ref --short HEAD` in run state.
3. Check `git status --porcelain` in the user's checkout; if non-empty, add a run note:
   `"Uncommitted changes in the user's checkout were left out of gv/<graph>."` Never touch them.
4. `git branch gv/<graph>/main HEAD` on the host. Idempotent: if the branch already exists, reuse it.
5. For every fork group, at the fork point create `gv/<graph>/f/<root>` from the source node's
   target branch (see §7).

Host git commands run via `execFile("git", args, { cwd: hostRepo, ... })` with explicit env; they
are engine-owned and never pass through the node command gate.

---

## 3. Podman module: `app/src/server/engine/podman.ts` (Podman implementer)

### 3.1 Injectable CLI runner

```ts
export interface CliResult { ok: boolean; code: number; stdout: string; stderr: string }
export type CliRunner = (args: string[], opts: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  onOutput?: (chunk: string) => void;
}) => Promise<CliResult>;
/** Production runner executes `podman` with execFile/spawn; tests inject a fake. */
export const systemPodmanRunner: CliRunner;
```

All Podman operations take an optional `runner: CliRunner = systemPodmanRunner`. Unit tests inject
a fake that records args and returns canned results; **no unit test requires Podman**.

### 3.2 Detection

```ts
export interface PodmanDetection { available: boolean; version?: string; error?: string }
export function detectPodman(runner?: CliRunner): Promise<PodmanDetection>;
export function resetPodmanCache(): void;
export function cachedPodman(): PodmanDetection | undefined;
```
`podman version --format '{{.Client.Version}}'` cached for the process lifetime; a `force`
recheck (`detectPodman({ force: true })` semantics via a second optional parameter
`force = false`) is used by the status route's `?refresh=1`.

### 3.3 Image

```ts
export function dockerfileHash(dockerfileText: string): string; // sha256, first 16 hex
export function ensureImage(args: {
  projectDir: string;       // .graph/Dockerfile if present
  bundledDockerfile: string; // app/docker/Dockerfile path
  dataDir: string;
  runner?: CliRunner;
}): Promise<{ ok: true; tag: string; hash: string; rebuilt: boolean }
          | { ok: false; error: string }>;
```
Image tag = `graphview-<hash>`; cache under `<dataDir>/images/<hash>` (a stamp file). If the tag
exists (`podman image exists`) skip the build. Otherwise copy the chosen Dockerfile to a temp dir
and `podman build -t <tag> -f <file> <dir>`. `rebuilt: true` on first build or hash change. A
merged commit changing `.graph/Dockerfile` changes the hash; the engine compares it to the run's
`LaneInfo.imageHash` at the next node start and recreates the container (clone kept).

### 3.4 Container name and run args (pure)

```ts
export function laneContainerName(shortProjectHash: string, graph: string, lane: string): string;

export interface BuildRunArgsInput {
  name: string;
  image: string;
  laneDir: string;             // mounted rw at the SAME path
  workdir: string;             // the clone (== laneDir)
  mounts: NodeMount[];         // union for the lane, already validated; paths absolute
  envFile?: string;            // <projectDir>/.graph/container.env when it exists
  labels: Record<string, string>; // graphview.project/graph/lane/server
  publishedPorts?: readonly number[]; // default DEFAULT_PUBLISHED_PORTS
}
export const DEFAULT_PUBLISHED_PORTS = [3000, 3001, 4000, 4173, 5000, 5173, 8000, 8080, 8888] as const;
export function buildRunArgs(input: BuildRunArgsInput): string[];
```
Output args, in order: `["run", "-d", "--name", name, "--label", "k=v", ...]` (sorted label
keys, each as one `--label k=v` pair), `--env-file <path>` only when supplied, `-v <laneDir>:<laneDir>:rw`,
one `-v <path>:<path>:<mode>` per mount sorted by path, `-w <workdir>`,
`-p 127.0.0.1::<port>` for each published port, the hardening and resource flags below,
`--init`, `<image>`, `sleep`, `infinity`.
No `--env`, no host env except PATH for Podman itself; no Docker.

**Hardened defaults and per-lane caps.** Every lane (and ephemeral check) container runs with
`--security-opt no-new-privileges` and `--cap-drop ALL` plus a minimal allowlist
(`LANE_CAPABILITIES`: CHOWN, DAC_OVERRIDE, FOWNER, FSETID, KILL, MKNOD, SETFCAP, SETGID, SETUID,
SYS_CHROOT) so apt/dpkg and ordinary build tools keep working while NET_RAW, SETPCAP and
AUDIT_WRITE are not granted. The run settings `laneMemoryMb` (default 4096), `laneCpus` (default 2)
and `lanePidsLimit` (default 2048) become `--memory <n>m`, `--cpus <n>` and `--pids-limit <n>`;
0 omits that flag (no limit from Graphview). They live under Settings → Run limits → Advanced →
Container lanes and apply to every lane, including warm-pool and remote-worker lanes. Disk quotas
and a read-only rootfs are not enforced yet.

A cap is only passed when the host delegates its cgroup controller (`memory`, `cpu`, `pids`) to
the user: on cgroup v2 that is the controller list in this process's own
`cgroup.controllers`, but only when that cgroup is owned by the process's uid (read once per
process, like the runtime detection). A root-owned cgroup (CI runner, systemd system service)
lists every controller while delegating none, so it counts as no delegation. On cgroup v1 or an
unreadable hierarchy nothing is assumed. A cap the runtime cannot enforce makes `podman run` fail
for the whole lane, so undelegated caps are skipped instead, with one warning per process listing
what was skipped and why (common on rootless hosts without systemd delegation, and on CI runners
with no user manager). Lanes then run with the runtime's defaults for those resources. Set a cap
to 0 to silence its warning.

### 3.5 Handles and start/attach

```ts
export interface ExecOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  onOutput?: (chunk: string) => void;
  /** Command as an array (no shell); callers pass ["bash","-lc",command]. */
  cmd: string[];
  cwd?: string;
}
export interface ExecResult { ok: boolean; code: number; out: string; killed: boolean }
export interface LaneHandle {
  name: string;
  exec(cmd: string[], opts: ExecOptions): Promise<ExecResult>;
  start(): Promise<void>;                 // podman start
  stop(): Promise<void>;                  // podman stop -t 5
  remove(): Promise<void>;                // podman rm -f
  inspect(): Promise<LaneInspection>;
}
export interface LaneInspection {
  name: string;
  status: string;                         // "running" | "exited" | ...
  image: string;
  labels: Record<string, string>;
  node?: string;                          // from Graphview's run state, filled by engine
  processes: Array<Record<string, string>>; // podman top <ctr> -o <fields> parsed
  listening: Array<{ port: number; address: string; process: string; reachable: boolean }>;
  published: Array<{ containerPort: number; hostPort: number | null; hostIp: string }>;
}
export interface StartLaneArgs {
  name: string; image: string; laneDir: string; workdir: string; mounts: NodeMount[];
  envFile?: string; labels: Record<string, string>; runner?: CliRunner;
}
export function startLaneContainer(args: StartLaneArgs): Promise<
  { ok: true; handle: LaneHandle; recreated: boolean; note?: string }
  | { ok: false; error: string; recreates: number }
>;
export function attachLaneContainer(name: string, runner?: CliRunner): Promise<LaneHandle | null>;
export function listGraphviewContainers(runner?: CliRunner): Promise<Array<{ name: string; labels: Record<string, string>; status: string }>>;
export function reapStaleContainers(args: { liveGraphs: string[]; serverId: string; runner?: CliRunner }): Promise<string[]>;
```

`startLaneContainer`: `podman run`, if it fails with a port-in-use pattern
(`address already in use|port is already allocated|EADDRINUSE|bind: permission denied` on a
publish) then `podman rm -f <name>` and retry, at most **two** recreates; each recreate adds a
short note (returned in `note`, the engine writes it to `LiveRunState.notes`); after two failed
recreates return `{ ok: false, error: "cannot start lane container: a published host port is in use after 2 recreates: <reason>", recreates: 2 }` and the engine fails the node with that message.
The clone is outside the container, so no work is lost. `recreated: true` is returned when at
least one recreate happened.

`LaneHandle.exec`: `podman exec <name> ...cmd` with a timeout and abort. On timeout/abort, kill
the exec via `podman exec` signal or remove the exec process; return `killed: true` and the tail
of output (64 KiB, like `runShell`). Every agent bash call and check command for container
nodes goes through this method.

`inspect()`: `podman inspect --format` for status/image/labels, `podman top <ctr>` for processes,
`podman exec <ctr> ss -ltnpH` for listening sockets (parse `LISTEN <addr:port> ... users:(("name",pid=..))`
into `{port, address, process}`), and **`podman port <ctr>` on every request** for the current
mapping. Mark a listening port `reachable` iff its container port appears in the current published
set with a non-null host port. Never cache host ports.

`reapStaleContainers` removes containers with `graphview.server` label equal to this server id
whose `graphview.graph` is not in `liveGraphs`; returns removed names. Never removes an unlabeled
container. Startup calls it from `Engine.reconcile()` (or server startup).

---

## 4. Git-flow module: `app/src/server/engine/gitflow.ts` (git-flow implementer)

### 4.1 Injectable git runner

```ts
export interface GitResult { ok: boolean; code: number; stdout: string; stderr: string }
export type GitRunner = (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<GitResult>;
export const systemGitRunner: GitRunner;
```
Every function takes an optional final `runner: GitRunner = systemGitRunner`. Tests use real git
in temp dirs with the system runner; the fake podman runner is irrelevant here. All git commands
use arg arrays and explicit cwd. Configured user identity is read from
`git config user.name` / `user.email` on the host repo; pass it via `GIT_AUTHOR_*` /
`GIT_COMMITTER_*` env to commits so clones need no local config.

### 4.2 Interface

```ts
export interface RepoRefs { head: string; baseBranch: string; dirty: boolean }

export function ensureGraphBranch(args: {
  hostRepo: string; graph: string; runner?: GitRunner;
}): Promise<{ ok: true; branch: string; head: string; created: boolean; dirty: boolean }
          | { ok: false; error: string }>;

export function attachLaneClone(args: {
  hostRepo: string; laneDir: string; branch: string; from: string; runner: GitRunner; reattach?: boolean;
}): Promise<{ ok: true } | { ok: false; error: string }>;

export function commitAll(args: {
  laneDir: string; message: string; runner?: GitRunner;
}): Promise<{ ok: true; sha: string; changed: string[]; nothing: boolean } | { ok: false; error: string }>;

export function fetchToHost(args: {
  hostRepo: string; laneDir: string; branch: string; runner?: GitRunner;
}): Promise<{ ok: true; sha: string } | { ok: false; error: string }>;

export function mergeIntoTarget(args: {
  hostRepo: string; head: string; target: string; runner?: GitRunner;
}): Promise<
  { ok: true; mode: "ff" | "merge"; sha: string }
  | { ok: false; conflicted: string[]; error: string }
>;

export function deleteGraphBranches(args: {
  hostRepo: string; graph: string; runner?: GitRunner;
}): Promise<{ ok: true; deleted: string[] } | { ok: false; error: string }>;
```

Semantics:

* `ensureGraphBranch`: see §2.3; `created: false` on reuse, `dirty` from `git status --porcelain`.
* `attachLaneClone`: create (or reattach to) the lane clone on its lane branch
  (`gv/<graph>/l/<lane>`, or `gv/<graph>/f/<root>` inside a fork) starting from `from`. The first
  clone is `git clone --no-local <hostRepo> <laneDir>` (so `origin` is the host repo path and no
  hardlinks to the host objects); then push is disabled (`git remote set-url --push origin
  DISABLED` plus a `pre-push` hook that exits 1) and `user.name/email` are set locally from the
  host identity. Idempotent: an existing clone is scrubbed and reused, never re-cloned over
  uncommitted work. Called at the start of each node; sequential nodes share the clone and branch.
  A multi-parent node's parents are merged into the lane clone before its conversation starts
  (`mergeInLane`; conflicts are deferred to that node). There is no per-node branch.
* `commitAll`: `git add -A` in the lane clone, `git diff --cached --quiet` ⇒ `nothing: true` and
  no commit; else `commit -m "<message>"` with the host identity, returns sha and changed paths.
* `fetchToHost`: from the host repo, `git fetch <laneDir> <branch>` (lane clone as a path remote);
  the fetched sha is stored as a durable ref (`refs/graphview/<graph>/<node>`) for restart safety.
  This is how host repo gets the commit without any agent git push.
* `mergeIntoTarget`: on host, `git merge-base --is-ancestor <target> <head>` ⇒ `git merge --ff-only
  <head>` (`mode: "ff"`); otherwise `git merge --no-edit <head>` (`mode: "merge"`). If git exits
  with conflicts, run `git diff --name-only --diff-filter=U` and return
  `{ ok: false, conflicted, error }` **without** aborting the merge (the engine asks the node agent
  to resolve). A pending `MERGE_HEAD` is detected on the next attempt and resumed, not restarted.
  On success, fetch back into each lane clone is the engine's job (via `fetchToHost` in reverse:
  `git -C laneDir fetch origin <target>`).
* `mergeInLane`: `git fetch origin <head>` in the lane clone, then `git merge --no-edit
  FETCH_HEAD`, leaving the working tree and `MERGE_HEAD` for the resolver on conflict. Fork-branch
  heads are merged this way into the join lane; there is no host-side fork merge.
* `deleteGraphBranches`: delete all local refs matching `refs/heads/gv/<graph>` (including `/l/`
  and `/f/` subbranches) and `refs/graphview/<graph>/*`; invoked by Finish after containers are gone.
  Never deletes the base branch or the user's branches.

---

## 5. GitHub module: `app/src/server/engine/github.ts` (git-flow implementer)

```ts
export interface GhResult { ok: boolean; code: number; stdout: string; stderr: string }
export type GhRunner = (args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal }) => Promise<GhResult>;
export const systemGhRunner: GhRunner;

export function detectGitHub(args: {
  hostRepo: string; prBackend: "auto" | "github" | "local"; runner?: GhRunner; gitRunner?: GitRunner;
}): Promise<{ ok: true; use: boolean; owner?: string; repo?: string; reason?: string }>;
export function pushBranch(args: { hostRepo: string; branch: string; sha?: string; runner?: GitRunner }): Promise<{ ok: true } | { ok: false; error: string }>;
export function createPr(args: {
  hostRepo: string; base: string; head: string; title: string; body: string; runner?: GhRunner;
}): Promise<{ ok: true; number: number; url: string } | { ok: false; error: string }>;
export function mergePr(args: {
  hostRepo: string; number: number; expectedHead?: string; runner?: GhRunner;
}): Promise<{ ok: true; sha: string } | { ok: false; error: string }>;
export function findGraphPr(args: {
  hostRepo: string; base: string; head: string; sha: string; runner: GhRunner;
}): Promise<{ ok: true; pr?: GraphPullRequest } | { ok: false; error: string }>;
```
`detectGitHub`: `prBackend === "local"` ⇒ `use: false`; `"github"` ⇒ require GitHub origin and
`gh auth status`; `"auto"` ⇒ use GitHub only when both hold, else local. Origin detection via
`git remote get-url origin` and regex for `github.com[: /]<owner>/<repo>(.git)?`. `gh` calls:
These functions serve only the single graph PR a milestone opens (§6.3): `gh pr create --base
<base> --head <head> --title <title> --body <body>` (the PR number/URL are parsed from stdout),
`gh pr merge <number> --merge` (with `--match-head-commit <expectedHead>` when the caller pins the
reviewed head), `gh pr list`/`gh pr view` to find the graph PR and read its merge commit. There is
no GitHub review step: the milestone's own verdict is the review. Falling back to local mid-run is
forbidden: the backend is decided once per milestone submission and recorded in `GraphPrInfo.backend`.
Unit tests inject a fake `gh`.

---

## 6. Engine pass 1 — run scheduler + node tools (`run.ts`)

Key existing entry points to change: `classify()`, `runShell()`, `bashTool`, `submitOutput`,
`startJoin`, `startMilestone`, `startNodeSubmission`, `createRunTask`, `RunApi`.

### 6.1 Isolation decision and lane assignment

At node start, compute `isolation = effectiveIsolation(node)`. `testMode()` may set a test-only
default host isolation (`GV_TEST_HOST_ISOLATION=1`) or inject a fake container runtime; this is how
the existing `run-*.test.ts` suites keep passing. Production default is container.

For container nodes:
1. Ensure `ensureGraphBranch`, `attachLaneClone`, `analyzeLanes` ran (once per graph/run, results
   recorded in `RunDoc` durable fields: `lanes: Record<string, LaneRecord>`, `baseBranch`,
   `baseCommit`, `prBackend`, `notes`).
2. `attachLaneClone` on the lane branch, then merge any parent lane heads into the clone (`mergeInLane`).
3. `ensureImage` and compare hash to the lane's recorded image; if changed or container absent,
   `attachLaneContainer` by name (label check), else `startLaneContainer` with the union of mounts
   of all nodes in the lane (ro unless a node declares rw). Recreate on port-in-use per §3.5.
4. Record `LaneInfo` in `LiveRunState.lanes` and `LiveNode.lane`/`isolation`.
5. Node conversation `cwd` = lane clone absolute path. Agent bash, `node.output.check` and
   join checks use `LaneHandle.exec(["bash","-lc",command], { timeoutMs, signal, onOutput })`.

For host-isolation nodes: use today's `classify()`, `runShell`, lock, projectDir cwd and file
tools unchanged. Host nodes must not be assigned a lane container (they still get a `LaneInfo`
with `isolation: "host"` for file-tool confinement, but no container).

### 6.2 Gate changes

* Container node bash: **no** `classify()` at all — no git block, no hold, no outside-write check,
  no `LockManager.acquire`. The node may `git` freely inside its clone (it cannot push: host repo
  invisible + disabled push remote).
* Host node: unchanged gate, including `beforeTool` hook in `nodeExtension`.
* File tools: `createReadTool()` in pi-durable is created per node with a root. For container nodes
  use a confined root = lane clone plus declared mounts (read: clone + all mounts;
  write/edit: clone + `mode: "rw"` mounts). Implement with an injectable root map keyed by
  conversation; a `read` of a mount path returns the host file at the same absolute path (the
  container sees the same path via bind mount). For host nodes, root = projectDir as today.
* `submit_output` validation: declared outputs are checked in the lane clone (same absolute path,
  file tools see it). `check` runs via `podman exec` for container nodes.

### 6.3 After `submit_output` passes — lane commit (no per-node PR or review)

For ordinary (non-milestone) nodes there is no PR and no reviewer step. Submission in
`submitOutput`, after validation and check, is (`afterNodeAccepted` / `publishLaneHead` in `run.ts`):

1. `commitAll` in the lane clone with message `Graphview: <graph>/<node>` plus the node's summary
   (the node must be back on its lane branch; a clean tree still publishes its existing HEAD, so
   commits the agent made itself are delivered too). Nothing is committed when there are no changes
   and no agent commits — the existing lane HEAD is published as-is.
2. `fetchToHost` the lane branch into the host repo. If the node is terminal (no outgoing edges),
   or the publish is forced, `mergeIntoTarget` merges that head into the graph branch
   `gv/<graph>/main` on the host (fast-forward when possible, else a merge commit). A conflict there
   raises the node into the inbox; there is no reviewer to send it back to.
3. Otherwise the lane head stays on the lane branch for the successor lane-mate, which merges its
   parents' heads into its clone at node start (`mergeInLane`); a conflict is deferred into that
   node's own conversation to resolve before it submits.
4. `markDone` as before.

The only PR in the system is the graph PR a milestone handles (§6.6), recorded as `GraphPrInfo`.
Steps stay replay-safe the same way submissions already are: the commit is recorded durably before
the node is marked done, and republishing an already-fetched lane head is idempotent.

`submit_review` is **not** part of node submission. It is a read-only host-gate tool
(`defineTool({ name: "submit_review", parameters: obj({ decision: str(), reason: str() }) })`,
installed only in a host-review conversation): a fresh reviewer conversation judges one risky host
command/check from its text and transcript and records `decision: "allow" | "deny"` plus a reason.
It runs when `hostReview` is `"auto"` for a risky host command in a host-isolation node and for a
risky `output.check` command of any node, including milestone checks. An `allow` verdict lets the
command proceed; a `deny` is final (the command does not run and never reaches the user's gate);
only no verdict (timeout/error) falls through to the user's held gate, never auto-allow. It never
reviews node output, diffs or PRs.

### 6.4 Command nodes (removed)

There are no command nodes: `kind: "command"` and the `command` node field were removed. Conditions
are agents that call `submit_route`, so no node kind commits or merges "without review" — submission
is §6.3 for every kind, and the milestone graph PR is §6.6. Old graphs using command nodes are
flagged legacy by `loadGraph` and shown read-only.

### 6.5 Join nodes

Container joins get their own lane (`forkRoot`'s parent target for merge-all join), a clone and a
container. Existing `pickBy` semantics are preserved: `pick_branch` tool, ask_user options for
`pickBy: "user"`, criteria for `pickBy: "agent"`. Instead of applying worktree snapshots with
`mergeInto`, the engine merges each fork-branch head into the join lane clone with `mergeInLane`,
and reports conflicts to the resolver agent (its own container, own clone). Conflict resolution is
committed to the join lane and published like any lane head
(§6.3); §6.3's terminal merge (or the join's own branch merge) carries it onward. There is no
join-node PR or review step. `JoinState` stays durable; only the
underlying merge mechanism changes.

### 6.6 Milestones = graph PR

A milestone is a read-only reviewer agent on the whole graph, not a committer: it has no output
files and no options. The engine snapshots the graph patch (`git diff <base>..<graph-head>`,
hashed as `reviewSnapshot` so an unchanged patch is not re-reviewed after a `changes` verdict) and
the milestone conversation gets read tools + `submit_output` only. It finishes with
`submit_output(files: [], summary, verdict)` where `verdict` is `"approve"` or `"changes"`:

1. On `changes` the milestone is raised into the inbox with the feedback (`changes-requested`);
   nothing is opened or merged, and the same patch cannot be resubmitted for review. The feedback
   must cite a clause of the numbered review contract (C1 goal, C2 correctness, C3 tests, C4 docs,
   C5 contracts, C6 safety); a changes verdict without a citation is rejected back to the reviewer.
   Each round is recorded, and the next review message lists the prior rounds so it can say what is
   fixed and what still stands. After three changes rounds in a row the raise is escalated to the
   user with the whole round history instead of another automatic round.
2. On `approve`, after its optional `output.check` passes against the reviewed head, the engine
   opens or updates the single graph PR from `gv/<graph>/main` into the graph's `baseBranch` (the
   branch HEAD pointed to at first run) via the PR backend (§5): GitHub pushes the graph branch and
   `gh pr create`s/merges the PR; local merges the graph branch into the base on the host. It records
   `GraphPrInfo` (backend, base, head, headSha, state, number/url) on the run state.
3. The merge is gated by the `mergeNeedsApproval` run setting: when on, an inbox held item asks the
   user to Allow the graph-PR merge (on Deny the milestone is raised and nothing merges); when off,
   an approved milestone merges without that wait.

Old milestone fields (`scope`, `approve`) are removed fields: `loadGraph` deletes them, so an old
`scope: "working-tree"` graph behaves exactly like any other — all graph-produced commits are on
`gv/<graph>/main`, the user's uncommitted checkout was never part of it, and the current
`mergeNeedsApproval` setting alone decides whether the user is asked before the graph PR merges.
No `commit` tool remains for milestones.

### 6.7 Run API additions

```ts
interface RunApi {
  // existing methods unchanged...
  finishGraph(name: string): Promise<{ ok: true; previousStatus: GraphStatus } | { ok: false; error: string }>;
  reopenGraph(name: string): Promise<{ ok: true; status: GraphStatus } | { ok: false; error: string }>;
  containers(name: string): Promise<LaneInspection[] | null>;
  container(name: string, lane: string): Promise<LaneInspection | null>;
  reapContainers(): Promise<string[]>;
}
```
`finishGraph`: if status is `running`, call `pauseRun` first; then stop/remove all containers with
this graph's labels, delete all lane dirs, `deleteGraphBranches`, set status `finished`,
`finishedAt`, `previousStatus`, drop podman handles and leave the graph-PR record unchanged (history stays in
run state). Containers are NOT stopped on pause, failure, or run completion. `reopenGraph`:
only from `finished`; restore `previousStatus` (default `"paused"`), clear `finishedAt`; lanes are
recreated from the gv branches at the next run. `forgetGraph` (graph deletion) must also remove
containers and lane dirs.

---

## 7. HTTP routes (server + client implementers)

Existing style: project router under `/api/projects/:pid/...`, `NAME_RE` validation,
`{ errors: string[] }` bodies with 400/404/409/422/503. New routes in `app.ts`

(mount point `:pid/graphs/:name/...`) and top-level settings/podman routes:

| Route | Request | Response |
| --- | --- | --- |
| `POST /api/projects/:pid/graphs/:name/finish` | `{ force?: boolean }` (400 if `force` is present and not a boolean; same for `POST .../run/reset`) | `{ ok: true, previousStatus: string }` or `{ errors }` (400 bad `force`, 404 no graph, 409 if not finishable) |
| `POST /api/projects/:pid/graphs/:name/reopen` | none | `{ ok: true, status: string }` or `{ errors }` (409 unless `finished`) |
| `GET /api/projects/:pid/graphs/:name/containers` | none | `{ containers: LaneInspection[] }`; `[]` when graph has no lanes; 404 no graph |
| `GET /api/projects/:pid/graphs/:name/containers/:lane` | none | `{ container: LaneInspection }` or 404 |
| `GET /api/podman/status` | `?refresh=1` forces recheck | `PodmanStatus` (see shared/settings.ts) |
| `GET /api/settings` | — | `SettingsView` (existing shape + `prBackend`, `hostReview`, optional `podmanAvailable`) |
| `PUT /api/settings` | `SettingsPatch` | the same `SettingsView`; invalid `prBackend`/`hostReview` ⇒ 400 `{ errors }` |

`LaneInspection` JSON is exactly the shared shape from §3.5; it is authored in `podman.ts` and
re-exported from `app.ts` for the client (or duplicated in `app/src/client/api.ts` as a type-only
import — prefer import).

`POST /graphs/:name/run` response with Podman missing and at least one container node:
`409 { errors: ["Podman is not installed. ... <short instructions> ..."] }`. Host-only graphs
never hit this check.

Sidebar: finished graphs sort after all others with their titles struck through. Finish and
Reopen actions are offered in the graph menu. The embedded browser is an iframe per lane:
`src = http://127.0.0.1:<hostPort>/` using the `published` entry for container port 3000 (or the
first reachable listening port) from the **latest** inspection response; no stored ports, no
proxy, re-fetch inspection when opening or refreshing. Mounts and isolation changes must be
highlighted in the Architect proposal diff.

---

## 8. Engine settings (`app/src/server/engine/settings.ts`)

`Settings` gains optional `prBackend?: PrBackend` and `hostReview?: HostReview` (`"ask" | "auto"` —
see §6.3). `parseSettings` tolerates missing values (defaults: `"auto"`, `"ask"`) and ignores
invalid ones with a warning (old settings.json stays readable); the removed per-node review
settings are silently ignored and not written back. `SettingsService.update` accepts
`SettingsPatch` including the two new fields and validates: `prBackend ∈ PR_BACKENDS`;
`hostReview ∈ HOST_REVIEWS`. `settingsView()` in `settings-api.ts` fills the defaults and includes
`podmanAvailable` from cached `detectPodman`. No secrets are stored in settings.json; secrets go in
`.graph/container.env` (gitignored by the engine) and credentials.json.

---

## 9. Architect prompt (`app/src/server/engine/prompt.ts`)

Add hard rules, concise, to `architectPrompt` (detailed guidance later moves to a built-in
Architect-only skill; the prompt keeps the rules):

* Every agent and join node runs in a rootless Podman container by default. Set
  `isolation: "host"` (agent nodes only) only when the task needs the real machine (desktop or
  Hyprland, `~/.config`, hardware). Conditions and milestones run no shell.
* Lanes: parallel nodes no longer share one working tree; they get separate clones/containers.
  The output-overlap rule stays — it now prevents merge conflicts rather than corruption. Keep
  shared files with exactly one node.
* Lane commits are built in (sequential nodes share a lane clone/branch; terminal lane heads merge
  into the graph branch). There are no per-node PRs or reviewer rounds and no per-node review
  field — do NOT create separate review nodes; the milestone reviews the whole graph.
* Mounts: `mounts: [{ path, mode, why }]` on agent and join nodes, at most 10, least privilege
  (`ro` unless writes are required), same absolute path in the container; `why` must explain it to
  the user. Never mount the home dir or system dirs.
* `.graph/Dockerfile` defines the image; a node that needs a tool may add it there, or the first
  graph in a project can include a dedicated environment node that writes it. Never put secrets
  in the Dockerfile; use `.graph/container.env` (the engine gitignores it).
* Published container ports: 3000, 3001, 4000, 4173, 5000, 5173, 8000, 8080, 8888. Tell agents
  to serve on `0.0.0.0` and one of those ports. Host ports are assigned dynamically; the UI
  reads them from inspection.
* Milestones review the whole graph diff and are the graph PR into the base branch; the merge
  waits for user approval while `mergeNeedsApproval` is on. Do not add commit-shell nodes.
* Every graph needs a git repo; the user's checkout is untouched.
Update the `propose_graph` example object to show optional `isolation` and `mounts` (never a per-node review field).

---

## 10. Container image file (`app/docker/Dockerfile`)

```
FROM debian:stable-slim@sha256:a64d9dbf633e2a2503afac76be521dc25d9b5765150b30d31a3914d4ae969cab
RUN apt-get update && apt-get install -y --no-install-recommends \
      git curl ca-certificates build-essential python3 python3-pip python3-venv \
      ripgrep jq iproute2 procps \
    && rm -rf /var/lib/apt/lists/*
RUN rm -f /usr/lib/python3*/EXTERNALLY-MANAGED   # PEP 668: let pip install without a venv
# Node LTS + npm: install from nodejs.org tarball, verified against SHASUMS256.txt before extraction; pin LTS major.
```
No `sudo` required (root inside maps to host user). No host env baked in. `.graph/Dockerfile`,
when present, replaces this file entirely for that project; agents are responsible for their own
package installs inside their clone.

---

## 11. Tests

### 11.1 Unit tests (always run)

* `podman.test.ts`: fake `CliRunner` verifies `buildRunArgs` args exactly (ports with empty host
  port, labels, mounts modes, env-file), `detectPodman` caching/refresh, image hash caching,
  `exec` timeout/abort → `killed: true`, `inspect` parsing of `top`/`ss`/`port` and reachability,
  port-in-use recreate count (0/1/2) and the failure message after two recreates.
* `gitflow.test.ts`: real git in temp dirs; cover `ensureGraphBranch` (created/reused/dirty
  note), clone + disabled push, node branch from target, commitAll with nothing changed, fetch
  to host, ff and merge commits, conflict report, fork branch creation, fork merges, branch
  deletion. Test identity from host config.
* `github.test.ts`: fake `gh` runner; `detectGitHub` for auto/github/local, graph-PR
  create/merge/find arg shape (there is no GitHub review step).
* `lanes.test.ts`: pure lane analysis: chains, divergence with multiple children/parents, plain
  parallel siblings, nested forks, stable ids.
* `validate.test.ts`: new field rules including all forbidden mount paths, at most 10, `why`,
  kind restrictions, and that old graphs without new fields validate.
* Existing `run-*.test.ts`, `worktree.test.ts`, `merge`/`confined` suites keep passing with an
  injected fake container runtime or `GV_TEST_HOST_ISOLATION=1`; no test requires real Podman.

Which existing tests change **meaning** (not removed):
* `run-fork.test.ts`: forks are now branches/clones/lanes instead of detached worktrees; assertions
  on worktree dirs become assertions on lane clones and `gv/<graph>/f/<root>` branches. pick-one
  semantics and ask_user options stay identical.
* `run-milestone.test.ts`: milestones are read-only graph reviewers (no `commit` tool, no options);
  assertions cover the graph PR creation/held-approval/merge into the base branch, `changes`
  raising the milestone, and the same patch not being re-reviewed. Old graphs with
  `scope: "working-tree"` behave exactly like any other graph.
* `run.test.ts`, `run-audit.test.ts`, `run-resume.test.ts`, `run-join.test.ts`, `run-condition.test.ts`,
  `run-legacy.test.ts`: unchanged semantics on host-isolation test default (classify, locks,
  check failures, resumes), plus new cases for container bash bypassing the gate.

### 11.2 Real Podman integration (gated)

`if (process.env.GV_PODMAN_TESTS !== "1") skip` and `detectPodman().available` required.
`podman-integration.test.ts` must prove:
1. Two lane containers both serve port 3000 simultaneously; both reachable via their own
   `podman port` host ports (read fresh, never stored).
2. A background process started by a node dies when Finish stops/removes the container.
3. Files in the lane clone are owned by the host user (rootless root mapping), and the host
   repo is not visible inside the container.
4. Finish deletes lane dirs and containers but leaves commits in the host repo; Reopen recreates
   lanes on next run.

---

## 12. Ordering and compatibility notes

1. Shared types (done) → schema/validation + `lanes.ts` → podman + gitflow + github modules →
   engine passes (scheduler/tools first, join/milestone second) → routes/UI → settings/prompt.
2. Old run states: normalize missing `lanes`, `graphPr`, `isolation`, `notes`, `finishedAt` to
   `undefined`/empty; old `forks`/`joins` docs still readable. Old graphs with no new fields run
   entirely in containers in production; tests may use host default.
3. No host port number is ever persisted in run state, settings, tests fixtures, or the client.
4. The user's checkout and git history are never touched except engine-owned `gv/*` branch
   creation, fetches from lane clones, PR merges, and Finish's `gv/*` deletion. Ordinary git
   commands by the user remain their own.
