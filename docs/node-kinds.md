# Node kinds and fork edges — Graphview graph contract

This document is the contract for graph.json authors, the engine, and the UI.
It is **additive and backwards compatible**: an old `graph.json` stays valid
unchanged. Every node without `kind` is an agent node, and graphs without fork
edges behave exactly as before.

All rules below are enforced by `app/src/shared/validate.ts` unless explicitly
marked as engine checks. Errors are written for the Architect model: they name
the node and say what to change.

Validation notes clarified during the final audit: an empty `nodes` list is a
valid graph (the UI supports empty graphs and the validator accepts it);
duplicate edges between the same `from`/`to` are rejected regardless of the
`fork` flag, with an error naming both nodes; `timeoutSec` is a finite
**number** in 1..3600 (fractional seconds such as `2.5` are allowed, unlike
`maxAttempts`, which must be an integer).

## 1. Schema

### `GraphNode.kind?: "agent" | "command" | "join" | "milestone"`

Missing means `"agent"`. `nodeKind(n)` returns the effective kind.

### `GraphNode.maxAttempts?: number`

Integer 1..5. Defaults to **5** for **agent** and **join** nodes (automatic retries with repair notes), and **1** for **command** nodes (a plain re-run of an unchanged deterministic command gives the same result; set `maxAttempts` explicitly to re-run a command). For **agent** and **join** nodes: after a failure
(check failed, invalid outputs, or session ended without `submit_output`) the
engine automatically retries with repair notes until the attempt count reaches
`maxAttempts`; then the node fails into the inbox as today (manual Retry still
works). For **command** nodes: plain re-run. **Not allowed** on milestones.
Out-of-range or non-integer values are validation errors.

### Agent (`kind: "agent"` or omitted)

Exactly today's node. `output.files` must be non-empty. Optional `model`.
Optional `output.check`.

### Command (`kind: "command"`)

- `command: string` is **required** and non-empty. It is run with `bash` in the
  node's workspace, with no LLM. `prompt` may be `""` and is ignored.
- `model` is **not allowed**.
- `timeoutSec?: number` in 1..3600, default 600; command nodes only.
- `output.files` may be `[]`; if any are declared they are validated like an
  agent's. `output.check` is optional.
- A non-zero exit fails the node.
- The command goes through the same command gate as agent shell commands (git
  history commands are blocked; risky commands are held for Allow), and always
  takes the graph's command lock.

### Join (`kind: "join"`)

- `join: { mode: "merge-all" | "pick-one", pickBy?: "agent" | "user", criteria?: string }`.
  `pickBy` is **required** when mode is `pick-one` and **forbidden** for
  `merge-all`. `criteria` is **required** when `pickBy` is `"agent"` (and is
  only allowed then).
- `prompt` is extra instructions for the Join's resolver/picker agent and may
  be `""`. `model` is optional.
- `output.files` may be `[]`. `output.check` is optional and runs in the
  Join's (parent) workspace after merging, so it can verify the merge result.
- Semantics:
  - **merge-all** applies every branch's changes (diff against the fork
    snapshot) to the parent workspace.
  - **pick-one** merges exactly one branch, chosen by an agent using
    `criteria`, or by the user (the Join agent asks with `ask_user` and
    `options`).
  - Merge conflicts are always handed to the Join's resolver agent.
  - When a merge is clean and there is no check (or it passes), the Join
    completes **without any LLM call**.
  - After the Join, the group's worktrees are removed (including nested
    groups, at any depth).
  - Linked dependency directories are never treated as project files:
    `linkDeps` symlinks `node_modules` into branch worktrees. The engine records
    and re-discovers (after a restart) those symlinks and excludes them from
    snapshots, `changedFiles`, `diffStat` and merge changed/conflict lists.
    A `.gitignore` rule such as `node_modules/` therefore cannot cause a linked
    directory to be committed or merged back into the parent.
  - Merge application preserves file modes: blob modes from `git ls-files -s`
    are written as `100755` executable files or `120000` symlinks, regular
    files otherwise; file↔directory replacements clear the old path first.
  - Implementation note (reasonable different choice): merges are applied in
    stable graph-edge order from each branch's worktree snapshot onto the
    group's fork snapshot, with progress persisted per branch. A check failure
    starts the resolver conversation just like a conflict, and a clean merge
    reports merged branches and changed files. The durable `RunDoc.joins`
    record (`merged`, `branchFiles`, `conflicts`, `picked`,
    `resolverStarted`) plus `LiveNode.mergedBranches` / `picked` /
    `conflicts` expose this state. Crash window: a SIGKILL between applying a
    branch and recording it durably can re-apply that branch after restart;
    once the record lands, merges are never repeated. Concurrent edits by
    other actors in the parent workspace are outside Graphview's control; it
    only freezes its own node scheduling during a pending join.

### Milestone (`kind: "milestone"`)

- `milestone?: { approve?: boolean; scope?: "graph" | "working-tree" }`,
  with `approve` default false and `scope` default `"graph"`.
- An agent that writes commit message(s) and commits through an engine-owned
  `commit(message, files)` tool. It **never gets a shell**.
- Candidate files depend on `scope`. With the default `"graph"`, they are the
  files recorded as outputs by nodes of this graph (plus finished-join outputs)
  that still differ from HEAD at commit time. With `"working-tree"`, they are
  every path in the project's main tree that differs from HEAD (deletions
  included) plus untracked, non-ignored files — including user edits that no
  node produced. Paths outside the project are excluded. The candidate list is
  recomputed at commit time and on every continuation, and the milestone's first
  message states the scope. It may only commit listed candidates.
- With `approve: true` the proposed commit goes to the user's inbox as a held
  item for Allow/Deny first; a denial returns an error to the conversation.
  Several commits are allowed per milestone, each sha recorded durably; a
  `commit` replay is deduplicated by message and file set. A crash after git
  creates a commit but before its record lands is recovered by matching HEAD's
  message and file list against the pending commit.
- `prompt` is optional guidance for messages and may be `""`. `model` optional.
- `output.files` **MUST be `[]`** and `output.check` is **not allowed**.
  `maxAttempts` is not allowed.
- Commits use the user's own git identity.

### Kind-specific fields on the wrong kind are errors

`command`, `timeoutSec`, `join` and `milestone` belong to exactly one kind each;
using one on another kind is a validation error. `model` is forbidden on
command and milestone nodes.

### Resuming nodes (agent, join and milestone)

A node's conversation is its working memory: automatic retries, manual Retry and
Pause/Run all **continue the same conversation** with a short `[Graphview]`
continuation or repair note instead of replaying the full first message. Joins
never redo merges and milestones do not replay their full first message on a
resume; instead a resumed milestone receives a short continuation that re-lists
its current candidate files (and the approval note when enabled). A brand-new
conversation always gets the full first message with upstream handoffs. A
resumed milestone keeps the read-only `read`/`commit`/`submit_output` tool
filter it was created with, and a repeated `commit` call is still deduplicated
by message and file set. Command nodes have no conversation and are unchanged.

- **Transient model failures** (timeouts, `ECONNRESET`/`ECONNREFUSED`/
  `ENOTFOUND`/`EAI_AGAIN`, `UND_ERR_*`, socket hang up, HTTP 408/409/425/429 or
  5xx, overload/rate limits) do not consume an attempt. The node stays `running`
  and keeps its slot while it waits about 10s, 30s, 60s, 120s then 300s (five
  resumes per attempt), then receives a short continuation in the same
  conversation with a fresh notify key. The due time is durable, so a server
  restart re-arms the pending resume. Fatal failures (401/403, auth, model not
  found, context overflow, invalid request) keep the normal failure path; a
  context-overflow failure starts a fresh conversation on the next attempt.
  Once the five resumes are used, the failure goes through `maxAttempts` with
  the model error in its text.
- **Automatic retries** (`maxAttempts`) and manual `retryNode(name, node)` reuse
  the conversation and send repair notes. `retryNode(name, node, { fresh: true })`
  — and `POST /api/graphs/:name/nodes/:node/retry` with `{"fresh": true}` —
  starts a new conversation. A missing body means resume; a non-boolean `fresh`
  is a 400. Retry also starts fresh when the conversation no longer exists or
  the node's resolved model changed (`node.model` / `graph.defaultModel` /
  Settings default); old records without a stored model count as unknown and
  resume.
- **Pause then Run** keeps `conversationId` and submits `[Graphview] The run was
  paused and has resumed...` into it. Deferrals while another node is busy in
  the workspace likewise keep an existing join/milestone conversation.
- Live view fields: `resumes`, `maxResumes`, `resumeAt` (only while waiting),
  `lastModelError` and `resumable` (Retry would continue the conversation).

### Fork edges: `GraphEdge.fork?: boolean`

A fork edge from `S` to `B` means: when `S` finishes, `B` starts a **branch**
running in its own detached git worktree created from a snapshot of `S`'s
workspace. All fork edges leaving the same node `S` form one **FORK GROUP**,
snapshotted once, so every branch starts from the same state. A fork group needs
at least 2 fork edges; a fork edge may not target a join or a milestone.

**Engine check (at run start, not by the validator):** any graph with a fork
edge or a milestone needs the project to be a git repository.

## 2. Workspace rules (validator)

Every node has a workspace: `"main"` (the project folder) or a branch.

1. A node that is the target of a fork edge is a **BRANCH ROOT**: it must have
   exactly one incoming edge (that fork edge), and must be an agent or command
   node. Its workspace is `<sourceId>/<rootId>` (nested:
   `<parentWorkspace>/<rootId>`); its parent workspace is `S`'s workspace.
2. A fork group needs at least 2 fork edges. A fork edge may not target a join
   or a milestone.
3. Any other non-join node: all of its parents must be in the same workspace
   `W`, and its workspace is `W`; a root node is in `"main"`. Otherwise error:
   `node "x" takes inputs from different workspaces (...); only a join can bring branches back`.
4. A **join**: all its parents must be in branches of exactly one fork group
   `G` (each parent's workspace is exactly one of `G`'s branches; nested groups
   must be joined first), every branch of `G` must feed it, and each fork group
   has exactly one join. The join's workspace is `G`'s parent workspace.
   A join whose parents are not branches of a fork group is an error.
5. Every node inside a branch of `G` must be an ancestor of `G`'s join (no
   dangling branch work).
6. A milestone must be in workspace `"main"`.
7. Nesting follows from these rules: a fork edge from a node inside a branch
   starts a nested group; the nested group's join must run inside the outer
   branch before the outer join.

### Overlap rule change

Parallel nodes must not have overlapping outputs, as before. **Exception:**
two nodes whose workspaces are different branches of the same fork group (at
any nesting depth — their workspace chains diverge at one group into different
branches) may overlap, because they write separate worktrees. A node inside a
branch and a parallel node outside that fork group must still not overlap.

### Input rule

Unchanged: every input file must be covered by an upstream node's outputs. The
workspace rules already ensure branch files are only consumed inside the branch
or after the join. Join, command and milestone nodes may have input files like
any node.

## 3. Shared exports

`app/src/shared/types.ts` exports:

```ts
type NodeKind = "agent" | "command" | "join" | "milestone";
interface JoinSpec { mode: "merge-all" | "pick-one"; pickBy?: "agent" | "user"; criteria?: string }
interface MilestoneSpec { approve?: boolean; scope?: "graph" | "working-tree" }
```

New optional fields on `GraphNode` (all additive): `kind?: NodeKind`,
`maxAttempts?: number`, `command?: string`, `timeoutSec?: number`,
`join?: JoinSpec`, `milestone?: MilestoneSpec`. `prompt: string` and
`output.files: string[]` stay **required** in the type (use `""` / `[]` for
kinds that do not need them) so existing code keeps compiling. `GraphEdge`
gains `fork?: boolean`.

`app/src/shared/validate.ts` exports:

```ts
function nodeKind(n: GraphNode): NodeKind;
function effectiveMaxAttempts(n: GraphNode): number; // n.maxAttempts ?? (agent/join: 5, command/milestone: 1)
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_COMMAND_MAX_ATTEMPTS = 1;

interface ForkGroupInfo {
  source: string;
  parentWorkspace: string;
  join: string;
  branches: Array<{ root: string; workspace: string; nodes: string[] }>;
}
interface WorkspaceAnalysis {
  workspaceOf: Record<string, string>;
  groups: ForkGroupInfo[];
}
function analyzeWorkspaces(g: Graph): WorkspaceAnalysis;
```

`analyzeWorkspaces` is **only valid to call on a graph that passed validation**;
on an invalid graph its results are partial and wrong. `workspaceOf` maps node
id to `"main"` or a branch id (`"<sourceId>/<rootId>"`, nested ids append
`"/<rootId>"`). `groups` lists one entry per fork group with its source node,
the workspace the group returns to, its join node, and each branch's root,
workspace and the nodes living in that branch (including nested branch nodes,
excluding the join).

`app/src/shared/runstate.ts` adds these **optional** fields to `LiveNode`
(existing run states remain valid):

```ts
kind?: NodeKind;             // effective kind
attempt?: number;            // current attempt, 1-based
maxAttempts?: number;
workspace?: string;          // "main" or branch id
workspaceDir?: string;       // absolute folder the node runs in (branch nodes)
exitCode?: number;           // command node
commits?: string[];          // milestone commit hashes
picked?: string;             // pick-one: chosen branch root id
mergedBranches?: string[];   // join
conflicts?: string[];        // join
```

`LiveInboxItem` also carries optional `options?: string[]` (populated from
`ask_user`'s options array; old run states omit it). The UI offers those
options as selectable buttons for a user pick, falling back to options parsed
from the question text or the join's branch root ids for old runs. An answer
outside the supplied options is rejected and leaves the question pending.
`LiveInboxKind` stays `"question" | "held" | "failed"`. A user pick reuses
`"question"`; a milestone approval reuses `"held"` with
`reason: "milestone commit"` and `text` holding the commit message and
file list.

## 4. Example graphs

### 4.1 Two-branch fork with merge-all

Both branches start from a snapshot of `plan` after that node finishes. `join`
merges both into `main`, then `release` commits the merged result.

```json
{
  "name": "two-branch",
  "goal": "implement both options and merge",
  "version": 1,
  "parallelCap": 2,
  "nodes": [
    { "id": "plan", "title": "Plan", "prompt": "write plan.md", "input": { "files": [] }, "output": { "files": ["plan.md"], "summary": true } },
    { "id": "left", "title": "Left", "prompt": "implement left", "input": { "files": ["plan.md"] }, "output": { "files": ["src/left.ts"], "summary": true } },
    { "id": "right", "title": "Right", "prompt": "implement right", "input": { "files": ["plan.md"] }, "output": { "files": ["src/right.ts"], "summary": true } },
    { "id": "join", "title": "Merge", "prompt": "", "input": { "files": ["src/left.ts", "src/right.ts"] }, "output": { "files": [], "summary": true, "check": "npm test" }, "kind": "join", "join": { "mode": "merge-all" } },
    { "id": "release", "title": "Release", "prompt": "commit the merged work", "input": { "files": ["src/left.ts", "src/right.ts"] }, "output": { "files": [], "summary": true }, "kind": "milestone", "milestone": { "approve": true } }
  ],
  "edges": [
    { "from": "plan", "to": "left", "label": "plan", "fork": true },
    { "from": "plan", "to": "right", "label": "plan", "fork": true },
    { "from": "left", "to": "join", "label": "left" },
    { "from": "right", "to": "join", "label": "right" },
    { "from": "join", "to": "release", "label": "merged" }
  ]
}
```

Note: the join declares no outputs, so the milestone cannot consume files the
join did not produce. If a follow-up node needs the merged result, give the
join an explicit `output.files` entry (e.g. `["src/left.ts", "src/right.ts"]`)
and list those files in its inputs.

### 4.2 Three-branch best-of-N with pick-one

An agent picker reads all three proposals and chooses one branch to merge.

```json
{
  "name": "best-of-three",
  "goal": "pick the best proposal",
  "version": 1,
  "parallelCap": 3,
  "nodes": [
    { "id": "brief", "title": "Brief", "prompt": "write brief.md", "input": { "files": [] }, "output": { "files": ["brief.md"], "summary": true } },
    { "id": "try1", "title": "Try 1", "prompt": "solution A", "input": { "files": ["brief.md"] }, "output": { "files": ["solution.md"], "summary": true } },
    { "id": "try2", "title": "Try 2", "prompt": "solution B", "input": { "files": ["brief.md"] }, "output": { "files": ["solution.md"], "summary": true } },
    { "id": "try3", "title": "Try 3", "prompt": "solution C", "input": { "files": ["brief.md"] }, "output": { "files": ["solution.md"], "summary": true } },
    { "id": "pick", "title": "Pick", "prompt": "choose the most complete solution", "input": { "files": ["solution.md"] }, "output": { "files": ["solution.md"], "summary": true }, "kind": "join", "join": { "mode": "pick-one", "pickBy": "agent", "criteria": "prefer the solution with the fewest dependencies" } }
  ],
  "edges": [
    { "from": "brief", "to": "try1", "label": "brief", "fork": true },
    { "from": "brief", "to": "try2", "label": "brief", "fork": true },
    { "from": "brief", "to": "try3", "label": "brief", "fork": true },
    { "from": "try1", "to": "pick", "label": "A" },
    { "from": "try2", "to": "pick", "label": "B" },
    { "from": "try3", "to": "pick", "label": "C" }
  ]
}
```

The three branches may all write `solution.md`: they are different branches of
one fork group. To let the user choose instead, use `"pickBy": "user"` and omit
`criteria`.

### 4.3 Nested fork

The outer fork has branches `b1` and `b2`. `b1` forks again into `c1` and `c2`;
the inner join runs **inside** `b1`'s workspace before the outer join.

```json
{
  "name": "nested",
  "goal": "nested fork",
  "version": 1,
  "parallelCap": 4,
  "nodes": [
    { "id": "root", "title": "Root", "prompt": "write base.md", "input": { "files": [] }, "output": { "files": ["base.md"], "summary": true } },
    { "id": "b1", "title": "Branch 1", "prompt": "write one.md", "input": { "files": ["base.md"] }, "output": { "files": ["one.md"], "summary": true } },
    { "id": "b2", "title": "Branch 2", "prompt": "write two.md", "input": { "files": ["base.md"] }, "output": { "files": ["two.md"], "summary": true } },
    { "id": "c1", "title": "Nested 1", "prompt": "write nested-one.md", "input": { "files": ["one.md"] }, "output": { "files": ["nested-one.md"], "summary": true } },
    { "id": "c2", "title": "Nested 2", "prompt": "write nested-two.md", "input": { "files": ["one.md"] }, "output": { "files": ["nested-two.md"], "summary": true } },
    { "id": "inner", "title": "Inner join", "prompt": "", "input": { "files": ["nested-one.md", "nested-two.md"] }, "output": { "files": ["nested.md"], "summary": true }, "kind": "join", "join": { "mode": "merge-all" } },
    { "id": "outer", "title": "Outer join", "prompt": "", "input": { "files": ["one.md", "two.md"] }, "output": { "files": ["all.md"], "summary": true }, "kind": "join", "join": { "mode": "merge-all" } }
  ],
  "edges": [
    { "from": "root", "to": "b1", "label": "base", "fork": true },
    { "from": "root", "to": "b2", "label": "base", "fork": true },
    { "from": "b1", "to": "c1", "label": "one", "fork": true },
    { "from": "b1", "to": "c2", "label": "one", "fork": true },
    { "from": "c1", "to": "inner", "label": "n1" },
    { "from": "c2", "to": "inner", "label": "n2" },
    { "from": "inner", "to": "outer", "label": "nested result" },
    { "from": "b2", "to": "outer", "label": "two" }
  ]
}
```

Workspaces: `b1` = `root/b1`, `b2` = `root/b2`, `c1` = `root/b1/c1`,
`c2` = `root/b1/c2`, `inner` = `root/b1`, `outer` = `main`.

### 4.4 Milestone after a join

A command node runs tests in each branch; the join merges; the milestone
commits the merged files with user approval.

```json
{
  "name": "after-join",
  "goal": "test, merge and commit",
  "version": 1,
  "parallelCap": 2,
  "nodes": [
    { "id": "spec", "title": "Spec", "prompt": "write spec.md", "input": { "files": [] }, "output": { "files": ["spec.md"], "summary": true } },
    { "id": "test-a", "title": "Test A", "prompt": "", "input": { "files": ["spec.md"] }, "output": { "files": [], "summary": true }, "kind": "command", "command": "npm run test:a", "timeoutSec": 120 },
    { "id": "test-b", "title": "Test B", "prompt": "", "input": { "files": ["spec.md"] }, "output": { "files": ["report.txt"], "summary": true }, "kind": "command", "command": "npm run test:b > report.txt" },
    { "id": "join", "title": "Join", "prompt": "", "input": { "files": ["spec.md", "report.txt"] }, "output": { "files": ["spec.md", "report.txt"], "summary": true }, "kind": "join", "join": { "mode": "merge-all" } },
    { "id": "commit", "title": "Commit", "prompt": "use a conventional commit message", "input": { "files": ["spec.md", "report.txt"] }, "output": { "files": [], "summary": true }, "kind": "milestone", "milestone": { "approve": true } }
  ],
  "edges": [
    { "from": "spec", "to": "test-a", "label": "spec", "fork": true },
    { "from": "spec", "to": "test-b", "label": "spec", "fork": true },
    { "from": "test-a", "to": "join", "label": "A" },
    { "from": "test-b", "to": "join", "label": "B" },
    { "from": "join", "to": "commit", "label": "merged" }
  ]
}
```

The milestone is in `main`, has no outputs/check, and may only commit
`spec.md` and `report.txt` because those are the files recorded as outputs by
this graph's nodes. With `approve: true` the proposed commit is held in the
user's inbox (`kind: "held"`, `reason: "milestone commit"`) until Allow.
