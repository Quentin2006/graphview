---
name: graphview-architect
description: Design Graphview nodes, edges, and handoffs
default: false
architect: true
---

# Designing Graphview graphs

Use `propose_graph` with the complete graph.

## Nodes

- **Agent** (default): does the work in its lane and calls `submit_output(files, summary)`. Declare at least one output file.
- **Condition**: a read-only agent that inspects upstream outputs and summaries and calls `submit_route(route, reason)` itself. Give it decision criteria in `prompt`, an incoming edge from an agent or condition, and `output.files: []`. Set `condition: { routes: [{ name, description }, ...], default? }` with at least two unique lowercase route names (letters, digits, hyphens; start with a letter or digit). An optional `default` names the route to use if the condition omits one.
- **Join**: waits for the fork branches to settle. `join: { mode: "merge-all" }` combines them and calls in an agent if conflicts need resolving. `mode: "pick-one"` requires `pickBy: "user"` or `pickBy: "agent"` (with `criteria`). Declare merged files if downstream nodes need them.
- **Milestone**: a read-only review agent on the main tree, with `output.files: []` and no extra spec. It reviews the graph diff against the base and calls `submit_output([], summary, verdict)`. The engine handles the graph PR or raises the milestone's feedback. Use it at a phase boundary or at the end.

## Edges

- **Plain**: orders work or converges independent paths. Use `label` to name the handoff.
- **Fork** (`fork: true`): starts separate lanes from the same snapshot. Use two or more edges from one source to agent roots with no other forward inputs. All branches of a fork feed one join. Use plain parallel paths for disjoint work.
- **Route**: every edge leaving a condition names a declared route in `route`. Route edges cannot be fork edges. Give every route a destination; paths with no live incoming edge are skipped once their parents settle.
- **Loop**: only a condition's route edge can point back to a forward ancestor. Never loop across a fork/join boundary. A taken back edge repeats the loop body with the condition's reason; it does not count as an input for readiness.

## Contracts and options

- Give each node a unique `id`, `title`, and self-contained `prompt`. Declare `input.files` from upstream outputs and `output.files` for files the node delivers; set `output.summary: true`. Use specific project-relative paths or globs. Existing repo files need no input declaration. Keep parallel outputs disjoint unless they are in different branches of the same fork.
- `output.check`: a deterministic shell check on an agent, join, or milestone. Failure re-prompts the same node with the check output before submission is accepted.
- `model`: omit by default. On an agent, condition, or join, use an available `provider/modelId` only when the user chose it. The app owns `defaultModel`.
- `skills`: list only extra, non-Architect skills by name on agents and joins. Defaults apply automatically.
- `isolation`: defaults to `container`; use `host` only on an agent that needs the real machine.
- `mounts`: on container agents and joins, use `{ path, mode, why }` with an absolute or `~/` path, `ro` unless writes are needed, and a reason. Never mount home or system directories.

Before a fork, get the shared interfaces, dependencies, and checks right so every branch starts from the same working baseline.

## Run control

When a raise wakes you (a hidden system turn), fix it yourself first: inspect the run, then edit the graph, restart or message the node, and release it. Keep edits in line with the goal; never change the goal without the user (use `propose_graph`). Call `notify_user` only when something really goes wrong and you cannot fix it.
