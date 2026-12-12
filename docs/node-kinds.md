# Graph Model Contract — Target Schema

**This is the target model.** All later nodes implement exactly what you write here. The Architect must not set any limit directly on a node or graph; limits live in global Run settings. Validation of every rule lives in `app/src/shared/validate.ts`. This doc is the schema + runtime reference.

## 1. Schema

### Graph root

```jsonc
{ "name": string, "goal": string, "version": integer, "defaultModel": string?, "services": Service[]?, "nodes": Node[], "edges": Edge[] }
```

`services` declares seeded sidecars (`{ "kind": "postgres" | "redis", "seed"?: string }`, at most one per kind and 2 total). A `seed` is a repo-relative literal file path (no glob or directory; `.sql` for postgres). Services need at least one container agent or join and are rejected on host nodes.

A JSON Schema (draft 2020-12) mirroring `checkShape` in `app/src/shared/validate.ts` ships at [`docs/schemas/graph.schema.json`](schemas/graph.schema.json). Paste `"$schema": "../../docs/schemas/graph.schema.json"` (relative to `.graph/<name>/graph.json`) at the top of a hand-edited `graph.json` for editor autocomplete; the app ignores the extra field — `checkShape` rejects unknown fields inside mounts, conditions, routes and egress, and rejects every global Run-setting name on a graph or node. Node `isolation`, `mounts` and `egress` are real fields (see the table below); edges have no egress/network field. Graph-wide rules (cycles, fork/join closure, upstream-produced inputs, overlapping parallel outputs, route/edge matching) are not expressible in JSON Schema and remain `validateGraph`'s job.

### Nodes (base fields)

| Field | Type | Required | Notes |
|---|---|---|---|
| `id` | string | yes | `^[a-z0-9][a-z0-9-]{0,62}$`; unique across the graph |
| `title` | string | yes | Human label shown on canvas |
| `prompt` | string | yes | System-instruction snippet injected at start; must be a string, non-empty after trim for `agent` nodes, may be `""` for `join`/`milestone`/`condition` nodes |
| `input.files` | `string[]` | no | Read-only file globs at start; glob must match ≥1 file |
| `output.files` | `string[]` | no | Output contract globs; declared `check` commands see them pre-submission |
| `output.summary` | boolean | **yes** | Must be `true` |
| `output.check` | string \| null | no | Shell command run before `submit_output` accepts result |
| `kind` | `"agent"\|"condition"\|"join"\|"milestone"\|"subgraph"` | no | Default `"agent"` when omitted |
| `model` | string | no | Per-node model override; falls back to graph then engine default |
| `join` | JoinSpec | cond. yes | Required on join nodes |
| `condition` | ConditionSpec | cond. yes | Required on condition nodes |
| `skills` | `string[]` | no | Extra skill slugs for this node's conversation |
| `isolation` | `"host"\|"container"` | no | **Agent nodes only**; default `"container"` |
| `mounts` | `NodeMount[]` | no | **Agent and join nodes only**; host-path binds for container mode; see NodeMount below |
| `egress` | `Egress` | no | Network policy: `{ "mode": "open" }` (default), `{ "mode": "offline" }`, or `{ "mode": "allowlist", "hosts": string[], "why": string }` (1–20 hosts). Agent and join nodes only; a non-open policy requires container isolation. A lane takes the most restrictive policy of its nodes: offline if any node is offline, else the union of allowlist hosts, else open. Hosts are `host`, `host:port`, `*.host` or `*.host:port` (no scheme, path, IP literal or localhost; no duplicates after normalisation). |
| `when` | `"settled"` | no | **Agent nodes only.** Collector mode: runs once every parent settles (done, skipped, failed or needs-user), instead of only when a live edge reaches it. Each parent's outcome is listed in its first message. Requires at least one incoming edge. |

**Removed fields (new proposals rejected):** `command`, `timeoutSec`, `exitCodes`, `match`, `review`, `maxAttempts`, `parallelCap`, `milestone.approve`, `milestone.scope`.

#### Isolation and mounts (agent / join only)

`isolation` is rejected on every kind except `agent`. `mounts` is rejected on every kind except `agent` and `join`. A `NodeMount` is exactly:

```jsonc
{ "path": string, "mode": "ro" | "rw", "why": string }
```

- At most **10** mounts per node; no unknown fields in a mount.
- `path`: non-empty, no NUL, starts with `/` or `~`, no `..` segment. After `~` expansion it must not be `/`, the home directory, a protected system directory (`/etc`, `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/boot`, `/dev`, `/proc`, `/sys`, `/var`, `/home`, `/root`) or a parent of one, nor inside-or-a-parent-of a credential/kernel subtree (`/proc`, `/sys`, `/root`, `/etc/ssh`, `/etc/shadow`, `/etc/gshadow`, `/etc/sudoers`, `/etc/sudoers.d`, `/etc/ssl/private`), a protected home subtree (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.config`, `~/.docker`, `~/.netrc`, `~/.git-credentials`, `~/.local/share/keyrings`, `~/.password-store`), or Graphview's config directory.
- `mode`: `"ro"` or `"rw"`.
- `why`: required — at least 8 trimmed characters containing a space (a sentence explaining the mount).
- Duplicate `path`s are rejected, and a mount that is a parent of another mount must have the same `mode` as its child.

Enforcement: `checkMounts` / `mountProblem` and the per-kind checks in `app/src/shared/validate.ts`; see also the mount rules in [`docs/container-isolation.md`](container-isolation.md) §1.4.

#### Agent node

Runs a full LLM conversation (optional `model`, read-write tools in its lane workspace). Reads `prompt`, `input.files` and upstream summaries, finishes with `submit_output(files, summary)`.

#### Condition node (= agent)

An agent that **must** finish with `submit_route(route, reason)`. Receives its `prompt`, `input.files`, upstream summaries, and upstream node outputs (but not their conversations). Uses read-only tools by default.

Condition spec:
```jsonc
"condition": {
  "routes": [{ "name": string,   // ^[a-z0-9][a-z0-9-]{0,31}$; 2+ required; unique
                "description": string }],
  "default": string?   // route name; used only if LLM omits a route
}
```
Invariants: `output.files` must be `[]`. Every outgoing edge from a condition carries a `route` field matching one route name. A condition always has at least one incoming edge from an agent or another condition.

#### Join node

Merges parallel fork branches. Spec:
```jsonc
"join": { "mode": "merge-all" | "pick-one", "pickBy"?: "agent" | "user", "criteria"?: string }
```
- `merge-all`: auto-merges all fork branches via git, then lets the join's lane agent reconcile conflicts. `pickBy` is forbidden here.
- `pick-one`: shows each branch's changed-file stat. `pickBy` is required: with `pickBy: "agent"` the agent picks the best branch by `criteria`; with `pickBy: "user"` it asks the user.
- `criteria` is a required non-empty string when `pickBy: "agent"`, and forbidden when `pickBy: "user"`.

Waits silently until all parents are settled. If conflicts remain after merge, enters a resolver conversation. Runs `output.check` if declared, then `submit_output(files, summary)`. Forked branches get their own lane rooted at the fork source commit; the join lane roots at the merged parent.

#### Milestone node (= review agent)

Reviews the completed graph branch against the base, then opens/updates the graph PR. There is no milestone spec field — a `milestone` field on a new node is rejected. A milestone is a base-fields node with `kind: "milestone"`, `title`, `prompt` (may be `""`), `input.files`, and `output: { "files": [], "summary": true }`.

- Milestones sit on the main tree. Each reviews the work completed so far after upstream and ungated work settles; later stages can be gated by earlier milestones.
- Reviews the full `gv/<graph>/main` diff in a visible conversation.
- On approve: engine opens/updates the single graph PR. If `mergeNeedsApproval` is on (default), merge holds in user inbox.
- If base branch moved ahead (unmergeable): engine **raises** instead of opening a broken PR.
- On changes: raised **once**; never re-reviewed on unchanged diff. The feedback must cite a numbered review contract clause (C1–C6), prior rounds are passed into the next review, and three changes rounds in a row escalate to the user.
- Retry/pause/abort must leave it restartable — no persisted verdict state.

### Edges

```jsonc
{ "from": string, "to": string, "label": string, "fork": boolean?, "route": string?, "on": "failure"? }
```
- `label` is a required string (may be `""`); validation rejects a missing or non-string `label`, and neither `loadGraph` nor graphdiff defaults one in — do not rely on omission being filled.
- Plain edges: sequential or converging paths.
- Fork edges: create diverging lanes; paired with a join.
- Route edges: leave a condition; `route` must match a name in that condition's spec.
- Failure edges: `on: "failure"` makes the edge live only when the source node had a **failure outcome** (`failed`, or `needs-user` after the attempt limit). A failure edge cannot carry a `route` or be a `fork` edge, and may not leave a subgraph node (its exits are separate nodes). One edge per node pair, as for any edge. A `held` node is not settled: releasing it continues the same node, so neither a failure edge nor a collector acts on it yet.
- Cycles allowed only when a condition's route edge points back to an ancestor inside the same fork scope (§3).

---

## 2. Node Kinds Summary

| Kind | Conversation | Tool model | Finishes with | Special |
|---|---|---|---|---|
| `agent` (default) | Yes | Read-write lane | `submit_output(files, summary)` | Normal lifecycle |
| `condition` | Yes | Read-only default | `submit_route(route, reason)` | Pure routing; no files |
| `join` | Yes (if conflict/pick) | Read-write merged | `submit_output(files, summary)` | Git merge; resolver |
| `milestone` | Yes | Read-only diff | `submit_output([], summary, verdict)` | Opens graph PR; raises on drift |

Canvas: agents = rounded rect, conditions = hexagon, joins = funnel, milestones = flag. Engine paints `route` labels on condition edges and branch twigs on fork edges.

### Handoffs

A node receives one handoff per DONE upstream node: the edge that delivered the work (`route` and `label` when set), the condition's `route reason` when the source chose a route, the upstream node's summary and its recorded output files. Skipped upstream nodes are named separately. Every node writes its summary in a fixed shape so the next node can act on it without reading the upstream conversation: `## Done`, `## Decisions`, `## Files`, `## Next`, `## Open`.

---

## 3. Edges and Loops

### Routing pass

At every scheduler tick: a success edge is **live** when source is `done` and either has no `route` or chosen route matches edge's `route`; a failure edge is **live** when source had a failure outcome (`failed` or `needs-user`). A condition whose chosen route has no matching edge ends that path and completes normally (no node starts via that route); its lane — including upstream nodes' commits — is published to the graph branch so the work is not stranded on the lane branch. A failed condition's lane is published the same way. Nodes reachable only via unchosen routes become `skipped`. Nodes whose every incoming path is dead also become `skipped`. A `when: "settled"` collector is never skipped by this pass: once every parent is done, skipped, failed or needs-user it starts and receives each parent's outcome.

A node starts only when every parent settled **and** its outcome is usable: a parent with a failure outcome counts only through a taken failure edge; a collector accepts any settled outcome. So an ordinary converging node keeps waiting for a failed parent (as before failure edges existed) instead of running with its output missing, and a join keeps waiting for a failed branch instead of merging only the surviving ones. A failure handler gets the failed parent's committed work merged into its lane (the engine commits and publishes that lane first), so it can repair it.

A failure with a failure edge is **handled**: its raise is resolved, it no longer blocks milestones, and it does not keep the run in `attention` once everything else finished. Without a failure edge the run still ends in `attention`. Retrying a failed node reopens the failure branch and settled collectors that consumed its old outcome, so their results and the collector's first message describe the new run.

### Loop rules

Graphs may contain cycles, constrained as follows:
1. **Only** a condition's route edge may point back to an ancestor (DAG of non-back edges).
2. Target and condition must sit in the **same fork scope** — no fork/join boundary between them.
3. **Readiness ignores back edges.** A back-edge target is ready based solely on non-back incoming edges.

### Loop reset semantics

When a back edge is taken:
- Every node on the path from target to condition (the **loop body**) resets to `waiting`; seq increments.
- A route may also fan out to a forward edge: the condition then stays `done` with that route until the forward targets start, and only then resets into the next pass. The forward branch runs from the pass that chose the route, unless that pass exhausts the loop budget: a `loop-exhausted` raise holds the condition instead, so the forward branch waits for the Retry.
- Each body node's conversation is **compacted** (pi-durable), then re-prompted with: last summary/outputs, the condition's `reason` field, fresh upstream handoffs.
- Each back edge carries a **pass counter** (stored in condition run state); increments each loop fire.
- Loop counters feed into raising (§4): when a back edge's pass count reaches or exceeds `loopBudget`, the condition is raised (`loop-exhausted`) — including on a later pass after a Retry or after `loopBudget` is lowered mid-run. The loop budget is separate from `raiseAfter` (the check-failure limit).

---

## 4. Checks and Raising

### Checks

Any agent, join or milestone may declare `output.check` — a shell command evaluated in the node's workspace before `submit_output` is accepted. A milestone check runs in an ephemeral networkless container over a fresh worktree of the reviewed head; the host checkout's installed `node_modules` are linked into that worktree and mounted read-only, so ordinary dependency-using checks (e.g. `npm test`) work without installing anything. Installing new dependencies and commands that need `.git` metadata are not available there.

Completed nodes include a persisted evidence bundle in the node panel: check commands with exit code, duration and output tail; SHA-256 hashes for declared outputs; and summaries for declared JUnit XML or Vitest JSON outputs. Older runs, missing files, malformed reports, or incomplete evidence display as **unverified**. A successful node status does not imply its evidence bundle was verified.

- Non-zero exit → engine **re-prompts the same node** with check output appended. Same attempt; no new attempt counted.
- Node tracks a **check-failure counter** separate from loop counter.
- Counter reaching `raiseAfter` (and every multiple) triggers raising. This limit applies to check failures only; loops use `loopBudget` instead.

### Raising

Moves the problem to the Architect via inbox; does **not** fail the whole run. Other nodes keep running.

| Trigger | Counter | Action |
|---|---|---|
| Check failures | check-fail counter | `raise(graph, node, "check-failed", details)` |
| Loop passes | back-edge pass counter reaching or exceeding `loopBudget` | `raise(graph, node, "loop-exhausted", details)` |
| Max attempts reached | attempt counter | `raise(graph, node, "max-attempts", details)` |
| Merge conflict outside join | — | `raise(graph, node, "conflict", details)` |
| Output contract violation | — | `raise(graph, node, "contract", details)` |
| Milestone requesting changes | — | `raise(graph, node, "changes-requested", details)` |

Raise implementation (single helper):
```ts
raise(graphName: string, nodeId: string, kind: RaiseKind, details: string): void
```
Sets node status to `"held"` (others continue), creates inbox item of type `"raise"`. A later phase routes raises to the Architect.

### Who handles a raise

If the graph has an Architect, every raise (also `node-failed`, `base-moved`, `merge-denied`) queues a **hidden system turn** to its conversation (not a user message; the chat never shows it). The raise inbox item carries `to: "architect"`; the node stays held and the other nodes keep running. The Architect resolves it with a run-control action (`restart_node`, `release_node`, `message_node`, `edit_graph`, `pause_run`/`resume_run`) or calls `notify_user`. A raise still unresolved when the Architect's turn ends (or after a server restart) is handed to the user (`to: "user"`, needs-you item + notification). Without an Architect the user handles it. Every run-control action is logged in the run state (`actions`: id, time, tool, title, reasoning, details), served with the run view and `GET /graphs/:name/run/actions`, and streamed as an `action` event on the run stream. When a run starts, the Architect conversation is compacted.

### Architect run control

While a graph runs, the Architect acts as its operator. A raise wakes it with a hidden system turn; it should:

1. **Fix it itself first.** Inspect the run, then use a run-control tool: `edit_graph` (a complete updated graph, validated like a proposal), `restart_node` (continue, or `fresh: true`), `message_node` (steer a running node), `release_node` (let a held node continue) or `pause_run`/`resume_run`. A node stays held until it is released or restarted.
2. **Stay within the goal.** Edits must serve the goal and the user's plan. `edit_graph` cannot change the goal; that needs `propose_graph` and the user's Apply. If the user saves the graph while an `edit_graph` is being checked, the edit is refused (nothing is overwritten) and the tool tells the Architect to re-read `graph.json` and call it again.
3. **Notify the user only when something really goes wrong**, with `notify_user` (a needs-you item plus a desktop notification). A raise still unresolved at the end of its turn is handed to the user automatically.

Every action is logged with its reasoning and shown as a card in the Architect panel; a node held by an open Architect raise reads "held · Architect" on the canvas, and raises the Architect is handling don't count as needs-you.

### Global limits (never graph fields)

All numeric bounds live in **Run settings** (`settings.json`, global, not per-project). The Architect must not be able to set these on any graph or node: `checkShape` rejects every Run-setting name (and its old alias) on a graph or node, so a proposal carrying one is invalid.

| Setting | Default |
|---|---|
| `maxAttempts` | 10 |
| `raiseAfter` | 3 |
| `loopBudget` | 10 |
| `parallelCap` | 2 |
| `checkTimeoutSec` | 600 |
| `mergeNeedsApproval` | true |
| `resumeDelaysMs` | `[10s, 30s, 60s, 120s, 300s]` |
| `publishedPorts` | `[3000,3001,4000,4173,5000,5173,8000,8080,8888]` |
| File-tool limits (read bytes/lines, list, walk, search matches/file size/files) | `readMaxBytes` 50 000, `readMaxLines` 2000, `listMaxFiles` 500, `walkMaxFiles` 20 000, `searchMaxMatches` 100, `searchMaxFileBytes` 1 000 000, `searchMaxFiles` 5000 |
| Inspect/transcript lengths & upload limits | `reportMaxChars`, `failureChars`, `summaryChars`, `detailChars`, `transcriptTextChars`, `uploadMaxBytes`, … |

The complete list of Run settings with their defaults is in §6.

When `maxAttempts` reached: node stops with `needs-user` status, desktop notification fires, node is raised. Automatic resume after crash/rate-limit stays active. For edges and collectors `needs-user` counts as a failure outcome (a failure edge fires, a collector settles); if a failure edge handles it, its raise is resolved and the run may complete. `held` (a raise waiting for the Architect or user) is not settled: releasing it continues the node.

---

## 5. Git Flow and Milestones

### Lane model

- **Every node commits its work** to its lane branch when finished (`afterNodeAccepted`).
- **Sequential nodes share a lane branch**: each start merges the previous node's latest commit into the lane (any incoming parent head not already contained in the lane is merged in). A conflicted merge stays pending (`MERGE_HEAD`) for that node's own conversation to resolve — it is a merge, not a rebase.
- **Each divergence gets its own branch/lane**: parallel children and each fork branch root at the fork source's latest commit.
- **Lanes merge automatically** where they converge at a join. Outside a join, a conflict is **raised**.
- **Retries and reattachment after restart never reset a lane** or drop its committed or uncommitted work. Node-made commits are delivered like engine-made ones. An explicit Start fresh creates a new conversation and saves uncommitted changes in a recoverable stash.
- **Stopped or missing lane containers recover on resume and before shell/check execution.** The clone is not recreated with the container.
- **No per-node PRs; no per-node reviewers.**

### Milestone workflow

1. Upstream and ungated work reaches `done` or `skipped`. Nodes gated by milestones can still be waiting.
2. The milestone starts a visible conversation with the full `gv/<graph>/main` diff against the base. It submits an `approve` or `changes` verdict with its summary.
3. On approve: the engine opens or updates the single graph PR. If `mergeNeedsApproval` is on, merge waits in the inbox. A later milestone opens a new PR once the previous one has merged.
4. On changes: milestone raised **once** with feedback; never re-reviewed on unchanged diff.
5. Before opening PR, engine checks whether remote base has commits the graph branch lacks; if so, **raises** instead of attempting unmergeable PR.

Retry/pause/abort of milestone leaves it **restartable** — no persisted `waiting-for-verdict` state.

---

## 6. Settings

All run-time constants move to **Settings tab → Run** (`settings.json`, global scope):

```jsonc
{
  "maxAttempts": 10, "raiseAfter": 3, "loopBudget": 10, "parallelCap": 2, "globalParallelCap": 200, "globalSchedulerEnabled": false, "checkTimeoutSec": 600,
  "mergeNeedsApproval": true, "replanOnDone": false, "allowNodeProposals": false, "serviceSidecars": false,
  "resumeDelaysMs": [10000, 30000, 60000, 120000, 300000],
  "publishedPorts": [3000, 3001, 4000, 4173, 5000, 5173, 8000, 8080, 8888],

  "readMaxBytes": 50000, "readMaxLines": 2000, "listMaxFiles": 500, "walkMaxFiles": 20000,
  "searchMaxMatches": 100, "searchMaxFileBytes": 1000000, "searchMaxFiles": 5000,

  "reportMaxChars": 40000, "failureChars": 1500, "summaryChars": 800, "detailChars": 8000,
  "transcriptTextChars": 1500, "overviewMaxFiles": 20, "detailMaxFiles": 200,

  "reasoningChars": 2000, "toolOutputChars": 6000, "toolResultChars": 4000, "commandChars": 2000,
  "diffSourceChars": 300000,

  "uploadMaxBytes": 8388608, "maxAttachments": 5,
  "verifyTimeoutSec": 60, "verifyKeepPerNode": 10,
  "automationMaxRunsPerDay": 20,
  "stewardMaxScansPerDay": 4, "stewardTimeoutSec": 900,
  "subagentTimeoutSec": 120, "subagentMaxSteps": 20, "warmPoolSize": 4,
  "tokenWarnAt": 0, "tokenStopAt": 0,

  "maxReplansPerRun": 12, "maxAddedNodesPerReplan": 3, "maxAddedNodesPerRun": 10,
  "maxNodeProposalsPerNode": 2, "maxNodeProposalsPerRun": 10,
  "workerLossMaxRequeues": 3
}
```

Every key here is a member of `RUN_SETTINGS_KEYS` and every value is its default from `RUN_NUMBER_SPECS`, `DEFAULT_RESUME_DELAYS_MS` or `DEFAULT_PUBLISHED_PORTS` (`app/src/shared/settings.ts`).
Removed settings: `reviewRounds`, `reviewModel`.

---

## 7. Legacy Compatibility

Existing `graph.json` files open normally:
- Fields `parallelCap`, `maxAttempts`, `review`, `milestone.approve`, `milestone.scope` are **silently ignored** on load. In-progress graphs read the current global Run settings for `maxAttempts` and `parallelCap`; a run doc's stored per-node `maxAttempts` is only a fallback for old docs that lack it.
- Graphs containing a `command` node, `timeoutSec`, `exitCodes` or `match` (on a node, edge or route) are marked **LEGACY**: displayed read-only with persistent note; **never runnable** under new model.
- `propose_graph` rejects every removed field above.

Legacy notes appear in canvas metadata panel; run button disabled for legacy graphs.

---

## Quick Reference: When to Use What

| Pattern | Structure |
|---|---|
| Linear pipeline | Chain of agent nodes, plain edges |
| Parallel work | Fork from agent → multiple agents → join |
| Branch selection | Agent → condition (routes) → branching agents |
| Iteration / feedback | Condition route back to ancestor inside same fork scope |
| Final review + PR | Milestone on main tree after all leaf nodes |
| Gate before PR | Condition with `approved`/`changes` routes feeding milestone or another condition |

Keep loops small (≤ 5 iterations recommended) and give conditions clear criteria in their `prompt` for deterministic routing.

---

## 8. Hooks (v1)

A project may declare lifecycle hooks in `.graph/hooks.json` (beside the graph folders). They are **project-owner code**:
shell handlers run `bash -lc` **on the host**, in the project dir, inheriting the server's environment, with the payload
JSON on stdin; HTTP handlers get the payload as a POST body. This is the same trust class as `.graph/Dockerfile` and
`.graph/container.env`: expecting every project you open and run to be trusted. A repo that commits `hooks.json` opts in
deliberately by being run — do not run graphs from projects whose hooks you have not reviewed.

```jsonc
{
  "$schema": "../docs/schemas/hooks.schema.json",
  "events": {
    "node_start":  [{ "command": "your-script-or-command" }],
    "node_done":   [{ "command": "..." }, { "url": "http://127.0.0.1:9000/hook", "timeoutMs": 5000 }],
    "node_failed": [{ "command": "..." }],
    "tool_pre":    [{ "command": "...", "timeoutMs": 500 }]
  }
}
```

The matching JSON Schema (draft 2020-12, mirroring `parseConfig` in `app/src/server/engine/hooks.ts`) is at [`docs/schemas/hooks.schema.json`](schemas/hooks.schema.json); the `$schema` line above gives editor autocomplete and is ignored by the loader.

A handler is `{ "command": string }` (shell; wins if both keys are present) or `{ "url": string }` (HTTP POST,
`content-type: application/json`). `timeoutMs` defaults to 10 000 and is capped at 60 000. Handlers for one event run
**sequentially in file order**. The config is re-stat'ed on every fire and re-parsed when its mtime/size changes (no
watcher; edits take effect on the next event). A missing file means no hooks; a malformed file is ignored with one
warning per file version.

### Events and payloads

Every payload is a JSON object carrying an `event` field plus:

| Event | Fires | Payload fields |
|---|---|---|
| `node_start` | A node's conversation is submitted for the first time at a given seq — once per seq, including after a crash-heal restart (the single `startConversation` seam all kinds pass through; **milestones excluded in v1**) | `graph`, `node`, `kind`, `status` (`"running"`), `attempt` |
| `node_done` | A node is committed `done` (submit accepted, clean join, route finalised, milestone completed) | above with `status: "done"`, plus `files` (recorded outputs) |
| `node_failed` | A node is committed terminally `failed` (the `failNode` path only — not retryable attempt failures, check re-prompts, or `needs-user` at max attempts) | above with `status: "failed"`, plus `failure` (the failure text) |
| `tool_pre` | Before every node tool call executes (after the built-in not-running/classify blocks) | `graph`, `node`, `tool`, `input` (tool arguments), `attempt` |

### Deny and fail-open semantics

- **`tool_pre` is the only blocking event.** A shell handler exiting with code **2** denies the tool call; the first
  stderr line is the reason. An HTTP handler answering **200** with `{ "decision": "deny", "reason": "..." }` also
  denies. A denial stops the handler chain and returns the reason to the model as a tool error (same `{block}` shape
  as the built-in command classify), so the node can adapt and carry on.
- **Everything else fails open.** Any other non-zero exit, timeout, spawn or network error, or malformed HTTP reply
  only logs a warning and lets execution proceed. The three `node_*` events are notifications: they never block or
  fail the node, whatever a handler does.
- With no `tool_pre` handlers configured, tool calls pay only one `stat` of `hooks.json` — no processes, no latency.
- Notification hook stdout/stderr (last ~2k chars) is recorded as a `hook` entry in the run's action log when a
  handler produced output or failed; failures also warn on the server console. A `tool_pre` denial reason reaches the
  model directly as the blocked tool result.
