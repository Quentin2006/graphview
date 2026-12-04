# Graph Model Contract — Target Schema

**This is the target model.** All later nodes implement exactly what you write here. The Architect must not set any limit directly on a node or graph; limits live in global Run settings. Validation of every rule lives in `app/src/shared/validate.ts`. This doc is the schema + runtime reference.

## 1. Schema

### Graph root

```jsonc
{ "name": string, "goal": string, "version": integer, "defaultModel": string?, "nodes": Node[], "edges": Edge[] }
```

### Nodes (base fields)

| Field | Type | Required | Notes |
|---|---|---|---|
| `id` | string | yes | `^[a-z0-9][a-z0-9-]{0,62}$`; unique across the graph |
| `title` | string | yes | Human label shown on canvas |
| `prompt` | string | no | System-instruction snippet injected at start |
| `input.files` | `string[]` | no | Read-only file globs at start; glob must match ≥1 file |
| `output.files` | `string[]` | no | Output contract globs; declared `check` commands see them pre-submission |
| `output.summary` | boolean | **yes** | Must be `true` |
| `output.check` | string \| null | no | Shell command run before `submit_output` accepts result |
| `kind` | `"agent"\|"condition"\|"join"\|"milestone"` | no | Default `"agent"` when omitted |
| `model` | string | no | Per-node model override; falls back to graph then engine default |
| `join` | JoinSpec | cond. yes | Required on join nodes |
| `condition` | ConditionSpec | cond. yes | Required on condition nodes |
| `skills` | `string[]` | no | Extra skill slugs for this node's conversation |
| `isolation` | `"host"\|"container"` | no | Default `"container"` |
| `mounts` | `NodeMount[]` | no | Host-path binds for container mode |

**Removed fields (new proposals rejected):** `command`, `timeoutSec`, `exitCodes`, `match`, `review`, `maxAttempts`, `parallelCap`, `milestone.approve`, `milestone.scope`.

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
"join": { "mode": "merge-all" | "pick-one", "pickBy"?: "agent" | "user" }
```
- `merge-all`: auto-merges all fork branches via git, then lets the join's lane agent reconcile conflicts.
- `pick-one`: shows each branch's changed-file stat; the agent picks the best branch.

Waits silently until all parents are settled. If conflicts remain after merge, enters a resolver conversation. Runs `output.check` if declared, then `submit_output(files, summary)`. Forked branches get their own lane rooted at the fork source commit; the join lane roots at the merged parent.

#### Milestone node (= review agent)

Reviews the completed graph branch against the base, then opens/updates the graph PR. Spec is empty `{}`.

- Milestones sit on the main tree. Each reviews the work completed so far after upstream and ungated work settles; later stages can be gated by earlier milestones.
- Reviews the full `gv/<graph>/main` diff in a visible conversation.
- On approve: engine opens/updates the single graph PR. If `mergeNeedsApproval` is on (default), merge holds in user inbox.
- If base branch moved ahead (unmergeable): engine **raises** instead of opening a broken PR.
- On changes: raised **once**; never re-reviewed on unchanged diff.
- Retry/pause/abort must leave it restartable — no persisted verdict state.

### Edges

```jsonc
{ "from": string, "to": string, "label": string?, "fork": boolean?, "route": string? }
```
- Plain edges: sequential or converging paths.
- Fork edges: create diverging lanes; paired with a join.
- Route edges: leave a condition; `route` must match a name in that condition's spec.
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

---

## 3. Edges and Loops

### Routing pass

At every scheduler tick: edge is **live** when source is `done` and either has no `route` or chosen route matches edge's `route`. A condition whose chosen route has no matching edge is **failed**; all downstream paths become `skipped`. Nodes whose every incoming path is dead also become `skipped`.

### Loop rules

Graphs may contain cycles, constrained as follows:
1. **Only** a condition's route edge may point back to an ancestor (DAG of non-back edges).
2. Target and condition must sit in the **same fork scope** — no fork/join boundary between them.
3. **Readiness ignores back edges.** A back-edge target is ready based solely on non-back incoming edges.

### Loop reset semantics

When a back edge is taken:
- Every node on the path from target to condition (the **loop body**) resets to `waiting`; seq increments.
- Each body node's conversation is **compacted** (pi-durable), then re-prompted with: last summary/outputs, the condition's `reason` field, fresh upstream handoffs.
- Each back edge carries a **pass counter** (stored in condition run state); increments each loop fire.
- Loop counters feed into raising (§4).

---

## 4. Checks and Raising

### Checks

Any agent, join or milestone may declare `output.check` — a shell command evaluated in the node's workspace before `submit_output` is accepted.
- Non-zero exit → engine **re-prompts the same node** with check output appended. Same attempt; no new attempt counted.
- Node tracks a **check-failure counter** separate from loop counter.
- Counter reaching `raiseAfter` (and every multiple) triggers raising.

### Raising

Moves the problem to the Architect via inbox; does **not** fail the whole run. Other nodes keep running.

| Trigger | Counter | Action |
|---|---|---|
| Check failures | check-fail counter | `raise(graph, node, "check-failed", details)` |
| Loop passes | back-edge pass counter | `raise(graph, node, "loop-exhausted", details)` |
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
2. **Stay within the goal.** Edits must serve the goal and the user's plan. `edit_graph` cannot change the goal; that needs `propose_graph` and the user's Apply.
3. **Notify the user only when something really goes wrong**, with `notify_user` (a needs-you item plus a desktop notification). A raise still unresolved at the end of its turn is handed to the user automatically.

Every action is logged with its reasoning and shown as a card in the Architect panel; a node held by an open Architect raise reads "held · Architect" on the canvas, and raises the Architect is handling don't count as needs-you.

### Global limits (never graph fields)

All numeric bounds live in **Run settings** (`settings.json`, global, not per-project). The Architect must not be able to set these on any graph or node.

| Setting | Default |
|---|---|
| `maxAttempts` | 10 |
| `raiseAfter` | 3 |
| `parallelCap` | 2 |
| `mergeNeedsApproval` | true |
| Resume delays | `[10s, 30s, 60s, 120s, 300s]` |
| Container ports | `[3000,3001,4000,4173,5000,5173,8000,8080,8888]` |
| File-tool limits (read bytes/lines, list, search, size) | app defaults |
| Transcript/inspect lengths & upload limits | app defaults |

When `maxAttempts` reached: node stops with `needs-user` status, desktop notification fires, node is raised. Automatic resume after crash/rate-limit stays active.

---

## 5. Git Flow and Milestones

### Lane model

- **Every node commits its work** to its lane branch when finished (`afterNodeAccepted`).
- **Sequential nodes share a lane branch**: each rebases onto the previous node's latest commit.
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
  "maxAttempts": 10, "raiseAfter": 3, "parallelCap": 2, "mergeNeedsApproval": true,
  "resumeDelays": [10000, 30000, 60000, 120000, 300000],
  "publishedPorts": [3000, 3001, 4000, 4173, 5000, 5173, 8000, 8080, 8888],
  "fileToolLimits": { "readBytes": 65536, "readLines": 2000, "listMaxFiles": 500,
                      "searchMaxMatches": 200, "maxFileSize": 1048576 },
  "transcriptLength": 50000, "inspectOutputLength": 10000, "uploadLimitBytes": 10485760
}
```
Removed settings: `reviewRounds`, `reviewModel`.

---

## 7. Legacy Compatibility

Existing `graph.json` files open normally:
- Fields `parallelCap`, `maxAttempts`, `review`, `milestone.approve`, `milestone.scope` are **silently ignored** on load. In-progress graphs honor stored values from run doc.
- Graphs containing a `command` node, `timeoutSec`, `exitCodes` or `match` are marked **LEGACY**: displayed read-only with persistent note; **never runnable** under new model.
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
