# Node kinds, branches, lanes and PRs — Graphview graph contract

This is the contract for `graph.json` authors, the engine and the UI. It is additive and
backwards compatible: an old `graph.json` stays valid, and every node without `kind` is an
agent node. Every rule below is enforced by `app/src/shared/validate.ts` unless marked as an
engine check. For **how and when to use each kind, edge, option and pattern**, see the built-in
Architect skill `app/skills/graphview-architect/SKILL.md` (editable in Settings → Skills);
this document is the schema and runtime reference.

Validation notes: an empty `nodes` list is valid; duplicate edges between the same `from`/`to`
are rejected; `timeoutSec` is a finite number in 1..3600 (fractions such as `2.5` allowed);
`maxAttempts` must be an integer.

## How it looks on the canvas

| Node kind | Canvas outline |
| --- | --- |
| Agent (or missing `kind`) | Rounded rectangle |
| Command | Sharp-cornered rectangle (2px radius), `$` glyph and command on a second line |
| Condition | Hexagon pointed left/right, `◇` glyph and route names on a second line |
| Join | Funnel narrowing toward the bottom, `⑃` glyph |
| Milestone | Flag with a swallowtail notch on the right edge, `⚑` glyph |

| Edge type | Canvas path and end cap |
| --- | --- |
| Plain | Bezier curve ending in a closed arrow |
| Fork | Rounded right-angle path with a branch twig at the source and a closed arrow |
| Route | Bezier curve from a hollow diamond, ending in an open chevron, labelled with the route name |
| Into a join | Bezier curve ending in a merge dot |
| Into a milestone | Bezier curve ending in a flat commit bar |

All colors come from theme tokens; node states (waiting, running, failed, attention, skipped,
selected) and proposal diff colors are drawn on every outline.

## 1. Schema

### `GraphNode.kind?: "agent" | "command" | "join" | "milestone" | "condition"`

Missing means `"agent"`. `nodeKind(n)` returns the effective kind.

### `GraphNode.maxAttempts?: number`

Integer 1..5. Defaults to **5** for agent and join nodes (retries with repair notes) and **1**
for command nodes (a plain re-run); condition and milestone nodes never retry. Explicit values
override the default. Forbidden on milestone and condition. Transient model failures (timeouts,
connection errors, 408/409/425/429 and 5xx, overload) wait about 10s/30s/60s/120s/300s and
continue the same conversation without consuming an attempt; fatal errors use the normal path
(context overflow starts a fresh conversation).

### Agent (`kind: "agent"` or omitted)

LLM work needing judgment. `output.files` must be non-empty. Optional `model`, `output.check`,
`skills`, `isolation`, `review` (default true), `mounts`. Its prompt is the whole system prompt
for its conversation. `review: false` skips the built-in reviewer (trivial/mechanical nodes only).

### Command (`kind: "command"`)

- `command: string` is required and non-empty; it runs with bash in the node's workspace, with
  no LLM. `prompt` may be `""` and is ignored.
- `model` and `skills` are not allowed; `timeoutSec?: number` in 1..3600 (default 600).
- `output.files` may be `[]`, or declare files the command writes. `output.check` is optional.
- A non-zero exit fails the node unless it feeds a condition. Commands are never reviewed.
- In container isolation there is no command gate/lock: the command runs in the lane container.
  Host-isolation commands keep the command gate and graph lock.

### Join (`kind: "join"`)

- `join: { mode: "merge-all" | "pick-one", pickBy?: "agent" | "user", criteria?: string }`.
  `pickBy` is required for `pick-one` and forbidden for `merge-all`; `criteria` is required and
  only allowed when `pickBy: "agent"`.
- `prompt` is resolver/picker guidance (may be `""`); `model`, `check`, `maxAttempts` and
  `mounts` are optional. `output.files` may be `[]`; declare files if later nodes need the
  merged result.
- **merge-all** merges every branch of the group into the parent target; **pick-one** merges
  only the chosen branch (`ask_user` with branch root ids, or the agent's `criteria`).
  Clean merges with a passing check complete without an LLM call; conflicts or a failing check
  go to the resolver agent. Nested groups are joined inside the outer branch before the outer join.

### Milestone (`kind: "milestone"`) — the graph PR

- A milestone opens or updates the graph PR from `gv/<graph>/main` into the base branch the graph
  started from. The engine reviews it with the same reviewer loop and merges into the base only
  after user approval (`approve` defaults to true in this model; old `approve: false` milestones
  still gate on approval). `scope` is accepted for compatibility but ignored: old
  `scope: "working-tree"` graphs behave as `"graph"`. The user's uncommitted checkout was never
  part of the graph branch.
- No shell, no commit tool, no `check`, `model`, `skills`, `isolation` or `maxAttempts`.
  `output.files` MUST be `[]`. `prompt` is optional guidance (may be `""`). Must be in the main
  tree, not a fork branch. Commits, PR records, review and merge are engine-owned; never add a
  node that runs `git commit` or `git push`.

### Condition (`kind: "condition"`)

Routes the graph from its parent's result; no LLM, no shell. `prompt` may be `""`,
`input.files` may be `[]`, `output.files` MUST be `[]`, `output.summary: true` required.
`condition: ConditionSpec` is required; `model`, `maxAttempts`, `skills`, `check`, `command`,
`timeoutSec`, `join`, `milestone` and `isolation` are forbidden. Exactly one incoming edge from
an agent or command node; at most one condition per such parent. With a command parent routes
match `exitCodes` (0..255) and/or `match` (JS regex on stdout+stderr), first match in order then
`default`; a non-zero exit does not fail the command. With an agent parent only route names and
descriptions are allowed, and the agent's `submit_output` must pass `route`. Every outgoing edge
needs `route`; route edges may not be fork edges. Graphs stay acyclic.

### Isolation, mounts and review

- `isolation?: "container" | "host"` (agent and command only, default `"container"`). Container
  nodes run in a rootless Podman container (root inside maps to the host user); use `"host"` only
  when the task needs the real machine (desktop/Hyprland, `~/.config`, hardware). Conditions and
  milestones run no shell.
- `mounts?: Array<{ path, mode: "ro"|"rw", why }>` on agent, command and join nodes (max 10).
  `path` is absolute or starts with `~`, no `..`, never the home dir, `/`, or protected system
  dirs (`/etc`, `/usr`, `/home`, ...); `why` is a sentence shown to the user. Least privilege:
  `ro` unless writing is needed; a parent and child mount must use the same mode. The same path
  is used in the container.
- `review?: boolean` on agent nodes (default true) skips the built-in reviewer for trivial work;
  commands are never reviewed. Do not add separate review nodes.

### Kind-specific fields on the wrong kind are errors

`command`, `timeoutSec`, `join`, `milestone`, `condition` belong to exactly one kind each.
`model` is forbidden on command, milestone and condition; `skills` on agent/join only;
`isolation` on agent/command only; `review` on agent only; `mounts` on agent/command/join only.

### Resuming nodes

Agent, join and milestone conversations are reused for retries, Pause/Run, manual Retry and
transient-failure resumes with short `[Graphview]` continuation notes; `retryNode(..., {fresh:true})`
starts a new one. Command nodes have no conversation. Run state records `resumes`, `resumeAt`,
`lastModelError`, `resumable`, plus `isolation`, `lane`, `pr`, `reviewRounds` for isolation runs.

## 2. Branches and workspaces (validator)

Forks are git branches, not detached worktrees. Every graph needs a git repository (engine
check at run start); a non-git project blocks the run. The graph runs on `gv/<graph>/main`,
created from HEAD at first run; the user's checkout is never touched (uncommitted changes are
left out with a note).

1. A fork edge (`fork: true`) from `S` to `B` starts a branch and lane from `S`'s target branch
   at the fork point. All fork edges leaving `S` form one group (at least 2). A branch root `B`
   must have exactly one incoming edge (that fork edge) and be an agent or command node. Fork
   edges may not target a condition, join or milestone, nor leave a condition.
2. A branch root's workspace is `<sourceId>/<rootId>` (nested: append `/<rootId>`). Any other
   non-join node inherits its parents' workspace; a node with parents in different workspaces is
   an error unless it is a join. Roots are in `"main"`.
3. A join's parents must be branches of exactly one fork group, every branch must feed it, and
   each group has exactly one join. The join's workspace is the group's parent workspace; a
   milestone must be in `"main"`. Every node inside a branch must be an ancestor of its join.
4. **Output overlap:** parallel nodes must not write overlapping files, except nodes in different
   branches of the same fork group (whether nested or not) — they have separate clones. Shared
   files (package.json, lockfiles, tsconfig, registries) belong to exactly one node.
5. **Input rule:** each input must be an upstream output string, a literal file under one, or a
   prefix glob under an upstream `dir/**` output. Branch files can be consumed only in the branch
   or after the join. Join, command and milestone nodes may declare inputs like any node.

Route edges and skipped nodes: an edge is live when its source is done and its route (if any)
was chosen; dead when the source is skipped, its route was not chosen, or a condition failed. A
node runs when all parents are done/skipped and at least one incoming edge is live, so if/else
paths can merge; if all incoming edges are dead the node is skipped. The run completes when every
node is done or skipped.

## 3. Lanes, containers, PRs and Finish

- A lane is a maximal chain of nodes; every divergence (several children, several parents, fork
  root) starts new lanes. Each lane gets its own clone at `<data dir>/lanes/...` and its own
  container; sequential nodes in a lane share them. A node starts on branch
  `gv/<graph>/n/<node>` from the up-to-date target (`gv/<graph>` or `gv/<graph>/f/<root>`).
- Node branches are fetched into the host repo by the engine and get a PR into the target. The
  engine commits declared outputs with the user's identity, runs the reviewer (unless skipped),
  then merges (fast-forward when possible, else a merge commit). Command nodes commit and merge
  without review. Nodes cannot push; the container never sees the host repo.
- `.graph/Dockerfile` (if present, else the bundled one) defines the image, built lazily and
  cached by content hash; a merged change rebuilds it at the next node. A node needing a tool may
  add it there, or the first graph in a project can include an environment node that writes it.
  Secrets belong in `.graph/container.env` (gitignored), never in the Dockerfile.
- Web apps must serve on `0.0.0.0` and a published container port (3000, 3001, 4000, 4173, 5000,
  5173, 8000, 8080, 8888); host ports are assigned dynamically and read from inspection.
- Finish stops/removes containers and lane dirs, deletes the graph's branches and marks the graph
  finished; Reopen restores it and lanes are recreated on the next run.

## 4. Shared exports

`app/src/shared/types.ts` exports `NodeKind`, `NodeMount`, `Isolation`, `JoinSpec`,
`MilestoneSpec`, `ConditionRoute`, `ConditionSpec`, `GraphNode`, `GraphEdge`, `Graph`, with the
optional fields documented above (`prompt: string`, `output.files: string[]` and
`output.summary: true` stay required in the type).

`app/src/shared/validate.ts` exports `nodeKind`, `effectiveMaxAttempts`, `conditionOf`,
`routeEdges`, `matchCommandRoute`, `validateGraph`, `analyzeWorkspaces`, `effectiveIsolation`,
`DEFAULT_MAX_ATTEMPTS = 5`, `DEFAULT_COMMAND_MAX_ATTEMPTS = 1`, `ForkGroupInfo`,
`WorkspaceAnalysis`. `analyzeWorkspaces` is only valid on a graph that passed validation.

Example graphs (command pass/fail routing, best-of-N fork with `pick-one`, nested forks and
milestones) live in the Architect skill; copy them as starting points when designing a graph.
