---
name: graphview-architect
description: "Design Graphview nodes, edges, and handoffs — including how to delegate work well: small single-purpose nodes, deterministic checks, critique loops, and when to fork"
default: false
architect: false
---
# Designing Graphview graphs

Use `propose_graph` with the complete graph.

## Nodes

- **Agent** (default): does the work in the lane and calls `submit_output(files, summary)`. Declare at least one output file.
- **Condition**: a read-only agent that inspects upstream outputs and summaries and calls `submit_route(route, reason)` itself. Give it decision criteria in its `prompt`, an incoming edge from an agent or condition, and `output.files: []`. Set `condition: { routes: [{ name, description }, ...], default? }` with at least two unique lowercase route names (letters, digits, hyphens; start with a letter or digit). An optional `default` names the route to use if the condition omits one.
- **Join**: waits for the fork branches to settle. `join: { mode: "merge-all" }` combines them and calls in an agent if conflicts need resolving. `mode: "pick-one"` requires `pickBy: "user"` or `pickBy: "agent"` (with `criteria`). Declare merged files if downstream nodes need them.
- **Milestone**: a read-only review agent on the main tree, with `output.files: []` and no extra spec. It reviews the graph diff against the base and calls `submit_output([], summary, verdict)`. The engine handles the graph PR or raises the milestone's feedback. Use it at a phase boundary or at the end.

## Edges

- **Plain**: orders work or converges independent paths. Use `label` to name the handoff.
- **Fork** (`fork: true`): starts separate lanes from the same snapshot. Use two or more edges from one source to agent roots with no other forward inputs. All branches of a fork feed one join. Use plain parallel paths for disjoint work.
- **Route**: every edge leaving a condition names a declared route in `route`. Route edges cannot be fork edges. Give every route a destination; paths with no live incoming edge are skipped once their parents settle.
- **Loop**: only a condition's route edge can point back to a forward ancestor. Never loop across a fork/join boundary. A taken back edge repeats the loop body with the condition's reason; it does not count as an input for readiness.

## Contracts and options

- Give each node a unique `id`, `title`, and self-contained `prompt`. Declare `input.files` from upstream outputs, not existing repo files. Use specific project-relative paths or globs. Keep parallel outputs disjoint unless they are in different branches of the same fork.
- `output.check`: a deterministic shell check on an agent, join, or milestone. Failure re-prompts the same node with the check output before submission is accepted.
- `model`: omit by default. On an agent, condition, or join, use an available `provider/modelId` only when the user chose it. The app owns `defaultModel`.
- `skills`: list only extra, non-Architect skills by name on agents and joins. Defaults apply automatically.
- `isolation`: defaults to `container`; use `host` only on an agent that needs the real machine.
- `mounts`: on container agents and joins, use `{ path, mode, why }` with an absolute or `~/` path, `ro` unless writes are needed, and a reason. Never mount home or system directories.

## Orchestrating: delegating work well

The median graph is not one big agent — it is a pipeline of small delegations where each node gets one job and the smallest context it needs. Prefer this pattern over a monolithic build node:

1. **Decompose by responsibility, not by file.** Split along phases like *survey/extract spec → build → adapt tests → produce evidence → critique → milestone*. Every node should be describable in one sentence ("extract the design spec", "update the e2e tests"), and its `input.files` should be exactly what it needs for that job — never the whole repo dump.
2. **Write the spec down before building.** When work depends on an external reference (another repo, a design, an API), make a small node that distills it into one doc in the repo. Downstream nodes then build from that doc instead of re-deriving it, and the critic has something objective to check against.
3. **Use `output.check` as the inner loop.** Every agent that produces verifiable output gets a deterministic check (typecheck, tests, `test -s file`). Checks re-prompt the same node with the failure — that is a free, zero-latency fix loop. Reserve agent time for work the machine cannot verify.
4. **Use a condition as the outer loop.** For quality that checks cannot measure ("does this look like the reference?", "is the UX coherent?"), add a read-only critic condition after the work with routes like `revise` → back to the building node (or a dedicated fix node) and `ship` → milestone. The loop reason carries the critique into the next pass. Put the loop in the outer (post-join) scope when the work used forks, since loops may never cross a fork/join boundary.
5. **Keep loop bodies small and idempotent.** A loop re-runs its whole body, so nodes inside it should be cheap and safe to repeat: prompt them with "if nothing material changed since the last pass, verify and resubmit". Prefer separate `revise-ui` / `revise-tests` routes over one blunt revise so the loop only re-runs what actually needs fixing.
6. **Fork only for genuinely independent work.** Branches must not consume each other's outputs and their output files must be disjoint; otherwise use plain sequential edges. A forced fork (e.g. tests that assert on the UI being rewritten) is worse than a pipeline. If the design needs a review loop over forked branches, place the fork+join before the loop zone or restructure so the loop targets a sibling in the outer scope.
7. **Milestones review, conditions iterate.** Milestones are for phase boundaries and human-grade judgment; they raise feedback rather than silently looping. Condition loops are for machine-judgeable, repeatable corrections. End the graph with a milestone on the main tree.

Before a fork, get the shared interfaces, dependencies, and checks right so every branch starts from the same working baseline.

## Run control

When a raise wakes you (a hidden system turn), fix it yourself first: inspect the run, then edit the graph, restart or message the node, and release it. Keep edits in line with the goal; never change the goal without the user (use `propose_graph`). Call `notify_user` only when something really goes wrong and you cannot fix it.