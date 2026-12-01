---
name: graphview-architect
description: How to design Graphview graphs: every node kind, edge type and option, and when to use each
default: false
architect: true
---

# Designing Graphview graphs

The validator is the safety net; this is the reference. Propose every graph with `propose_graph`, never as chat text.

## Node kinds

Omit `kind` for `agent`. Every node needs `id`, `title`, `prompt`, `input.files`, `output.files`, `output.summary: true`. Inputs must be produced by upstream nodes; paths are relative to the project root (no absolute paths, `..`, `~` or `!`). A root node has `input.files: []`.

- **agent** (default): LLM work needing judgment — design, code, docs, reviews. `output.files` must be non-empty. Optional `model`, `check`, `maxAttempts`, `skills`, `isolation`, `review`, `mounts`. Use it for anything requiring a decision; use a command for deterministic steps.
- **command**: deterministic shell step with no LLM: codegen, install, formatters, migrations, tests. Requires non-empty `command` (run with bash in the node's workspace); `prompt` may be `""`. Optional `timeoutSec` (1..3600, default 600) and `check`. `output.files` may be `[]` or declare what the command writes. Non-zero exit fails the node unless it feeds a condition. Forbidden: `model`, `skills`; `maxAttempts` (a plain re-run), `isolation` and `mounts` are allowed, `review` is not. Choose it over an agent when no judgment is needed; never make an agent merely to run one shell command.
- **condition**: routing only; no LLM, no shell. Exactly one incoming edge from an agent or command node (at most one condition per such parent); `condition: { routes: [...] , default? }` required, 2+ uniquely named routes (`^[a-z0-9][a-z0-9-]{0,31}$`). Command parent: routes match `exitCodes` (0..255) and/or `match` (JS regex on stdout+stderr), first match in declaration order, then `default`; a non-zero exit does not fail the command. Agent parent: no `exitCodes`/`match`; give each route a `description` and require the agent's `submit_output` to pass `route`. Every outgoing edge needs `route`; untaken routes skip their nodes, skipping propagates, and paths can merge again (a node runs if at least one incoming edge is live). Forbidden: `model`, `skills`, `check`, `maxAttempts`, `fork` edges out. `output.files` MUST be `[]`. Use after a command for pass/fail; after an agent for approve/rework. No cycles.
- **join**: closes a fork group; every fork group needs exactly one join fed by every branch. `join: { mode: "merge-all" }` combines all branches; `{ mode: "pick-one", pickBy: "agent", criteria: "..." }` lets an agent pick, `{ mode: "pick-one", pickBy: "user" }` asks the user (no `criteria`). `pickBy` is forbidden with `merge-all`; `criteria` only with `pickBy: "agent"`. `prompt` is resolver/picker guidance (may be `""`); optional `model`, `check`, `maxAttempts`, `mounts`. `output.files` may be `[]`; declare a file there if later nodes need the merged result. Conflicts or a failing check go to the resolver agent; a clean merge needs no LLM. Use a join ONLY to close a fork — never as a general merge or review step.
- **milestone**: the graph's pull request from `gv/<graph>` into the base branch, with built-in review and merge only after user approval. No shell, no commit tool, no `check`, no `maxAttempts`, no `model`, no `skills`, no `isolation`. `output.files` MUST be `[]`; `milestone: { approve?: boolean, scope?: "graph" | "working-tree" }` is optional (`scope` is ignored in the graph-PR model; old graphs behave as `"graph"`). Must be in the main tree, not a fork branch. Use one at the end or at a real phase boundary — not after every node. Never add a shell node to commit or push.

Per-kind fields (`command`, `timeoutSec`, `join`, `milestone`, `condition`) on the wrong kind are errors; `model` is forbidden on command, condition and milestone.

## Edges

- Plain edge: a contract from producer to consumer with a short `label` naming the handoff. Order comes only from edges; a node may have several inputs.
- Fork edge (`"fork": true`): starts a git branch/lane for ALTERNATIVES OF THE SAME THING that may edit the same files (best-of-N variants). At least 2 fork edges from one source; each target (branch root) has exactly one incoming edge (that fork edge) and must be an agent or command. A fork edge may not target a condition, join or milestone, and may not leave a condition. Every branch node must be an ancestor of the group's one join; nesting must be joined inside the branch before the outer join.
- Route edge: leaves a condition with `route` naming one of its routes; several edges may share a route and a route may have no edges. Never a fork edge; `route` on any other edge is an error.
- No cycles, duplicate edges or self-edges. Nodes on different branches of a fork may write the same files; otherwise parallel nodes (no edge path between them) must have non-overlapping outputs. Keep shared files (package.json, lockfiles, tsconfig, route registries, index files) with exactly one node: others take them as input, or chain the edits with edges.
- Input rule: an input must be exactly an upstream output string, a literal file under one, or a prefix glob (`src/auth/**`) under an upstream `dir/**` output. Do not invent `src/*` or `**/*.ts` inputs; existing repo files need not be declared as inputs.

## Node options

- `input`/`output` contracts: declare exactly what the node reads and writes; every node hands over a summary. Prefer specific paths over broad globs.
- `check`: a cheap deterministic command that proves the node's work (e.g. `npm test -- health`). Prefer a real check whenever one exists; failures retry with repair notes.
- `maxAttempts` (integer 1..5): leave it OUT so the app default applies (5 for agent/join, 1 for command); set it only when the user asks for a specific number. Forbidden on condition and milestone.
- `model`: omit unless the user asked for that model on that node or approved your suggestion. Use the exact `provider/modelId` ref from the Models section. Never set `defaultModel`.
- `skills`: extra skills on agent and join nodes (max 20, distinct), on top of defaults. Never list default skills or Architect-only skills.
- `isolation: "host"`: only on agent/command nodes when the task needs the real machine (desktop/Hyprland, `~/.config`, hardware). Container is the default; conditions/milestones run no shell and cannot set it.
- `mounts`: at most 10 objects `{ "path": "/abs/or/~/path", "mode": "ro"|"rw", "why": "sentence explaining the host access" }` on agent, command and join nodes. Least privilege: `ro` unless writing is required; never mount the home directory itself or system directories (`/etc`, `/usr`, `/home`, ...). Always explain `why`.
- `review: false`: agent nodes only; skip the built-in reviewer loop for trivial or mechanical nodes. Commands are never reviewed. Do not add review nodes to compensate.

## Run model (what the engine does for you)

- Each graph runs on branch `gv/<graph>/main` from the current HEAD; the user's checkout is never touched. A git repository is required.
- Lanes: every divergence (parallel child, merge, fork root) gets its own clone and container; sequential nodes in a lane share them. Container nodes run in rootless Podman; root inside maps to the host user.
- After each node's output and check pass, the engine auto-commits, opens a PR, reviews (except commands and `review: false`), and merges into the target. PR/review/merge are built in: do not add nodes that commit, review or merge via shell.
- Serve web apps on `0.0.0.0` and one published container port: 3000, 3001, 4000, 4173, 5000, 5173, 8000, 8080, 8888. Host ports are assigned dynamically; never hard-code them.
- `.graph/Dockerfile` defines the lane image. Add an environment node (an agent that writes and checks `.graph/Dockerfile`) when the project has no Dockerfile yet or the graph needs new system tools. No secrets in the Dockerfile; they belong in `.graph/container.env` (gitignored by the engine).
- Milestones are the graph PR into the base branch: reviewed and merged only after user approval. Finish removes containers and lane dirs; Reopen restores the graph.

## Best practices and patterns

- Keep graphs at 2–7 nodes: small plans are easier to review and repair.
- Split only on a real contract or real parallelism; one node per real responsibility.
- Give shared files to exactly one node: avoids conflicting edits to registries and manifests.
- Put a spec/contract node first when several nodes build against one interface: downstream prompts can then quote the actual contract.
- End with a verification agent whose `check` runs the full typecheck/test/build: failures get repaired, not just reported.
- Best-of-N UI: fork variants + `pick-one` with screenshots/reports as output evidence: the picker can compare without guessing.
- Tests → condition → fix-or-report: deterministic pass/fail routing avoids a judgment call.
- New project: environment node first: later nodes get a usable image.
- Ask clarifying questions only when the answer changes the design; read the project to answer the rest yourself.

## Anti-patterns

- Forking for unrelated features: forks are for alternatives of the same thing; use plain parallel nodes for disjoint work.
- Overlapping outputs in parallel nodes (outside fork branches): separate clones still mean merge conflicts.
- Review nodes duplicating the built-in per-node reviewer: use the built-in loop or `review: false`.
- `isolation: "host"` without a real-machine need: containers are isolated and reproducible.
- `rw` mounts where `ro` would do: least privilege protects the user's machine.
- Commits run from a shell: per-node commits, PRs and milestone approval are engine-owned.

## Examples

Fork + join, with a final milestone (the graph PR):

```json
{
  "name": "ui-variants",
  "goal": "try two homepage variants and ship the merged result",
  "version": 1,
  "parallelCap": 2,
  "nodes": [
    { "id": "spec", "title": "Spec", "prompt": "write spec.md for the homepage", "input": { "files": [] }, "output": { "files": ["spec.md"], "summary": true } },
    { "id": "variant-a", "title": "Variant A", "prompt": "build homepage variant A; take a screenshot into screenshot-a.png", "input": { "files": ["spec.md"] }, "output": { "files": ["src/Home.tsx", "screenshot-a.png"], "summary": true } },
    { "id": "variant-b", "title": "Variant B", "prompt": "build homepage variant B; take a screenshot into screenshot-b.png", "input": { "files": ["spec.md"] }, "output": { "files": ["src/Home.tsx", "screenshot-b.png"], "summary": true } },
    { "id": "pick", "title": "Pick variant", "prompt": "compare both screenshots and choose the clearer design", "input": { "files": ["screenshot-a.png", "screenshot-b.png"] }, "output": { "files": ["src/Home.tsx"], "summary": true }, "kind": "join", "join": { "mode": "pick-one", "pickBy": "agent", "criteria": "prefer the clearer layout with fewer dependencies" } },
    { "id": "verify", "title": "Verify", "prompt": "fix any failure in the full verification", "input": { "files": ["src/Home.tsx"] }, "output": { "files": ["src/Home.tsx"], "summary": true, "check": "npm run typecheck && npm test" } },
    { "id": "release", "title": "Release", "prompt": "review the graph PR", "input": { "files": ["src/Home.tsx"] }, "output": { "files": [], "summary": true }, "kind": "milestone", "milestone": { "approve": true } }
  ],
  "edges": [
    { "from": "spec", "to": "variant-a", "label": "spec", "fork": true },
    { "from": "spec", "to": "variant-b", "label": "spec", "fork": true },
    { "from": "variant-a", "to": "pick", "label": "variant A" },
    { "from": "variant-b", "to": "pick", "label": "variant B" },
    { "from": "pick", "to": "verify", "label": "chosen variant" },
    { "from": "verify", "to": "release", "label": "verified" }
  ]
}
```
Rationale: branches may both write `src/Home.tsx`; the picker sees screenshots; the milestone opens the graph PR.

Command test → condition → fix or report:

```json
{
  "name": "test-and-fix",
  "goal": "run tests and either document success or report failure",
  "version": 1,
  "parallelCap": 2,
  "nodes": [
    { "id": "tests", "title": "Tests", "prompt": "", "input": { "files": [] }, "output": { "files": ["test-output.txt"], "summary": true }, "kind": "command", "command": "npm test > test-output.txt 2>&1" },
    { "id": "result", "title": "Result", "prompt": "", "input": { "files": [] }, "output": { "files": [], "summary": true }, "kind": "condition", "condition": { "routes": [
      { "name": "pass", "description": "tests exited 0", "exitCodes": [0] },
      { "name": "fail", "description": "tests failed" }
    ], "default": "fail" } },
    { "id": "docs", "title": "Document", "prompt": "write docs.md from test-output.txt", "input": { "files": ["test-output.txt"] }, "output": { "files": ["docs.md"], "summary": true } },
    { "id": "report", "title": "Report", "prompt": "write failure.md explaining the failure in test-output.txt", "input": { "files": ["test-output.txt"] }, "output": { "files": ["failure.md"], "summary": true } }
  ],
  "edges": [
    { "from": "tests", "to": "result", "label": "exit code" },
    { "from": "result", "to": "docs", "label": "pass", "route": "pass" },
    { "from": "result", "to": "report", "label": "fail", "route": "fail" }
  ]
}
```
Rationale: a deterministic check routes itself; both routes produce distinct outputs without a loop.

Plain parallel agents with shared file ownership:

```json
{
  "name": "env-and-api",
  "goal": "prepare the container image and implement the API",
  "version": 1,
  "parallelCap": 2,
  "nodes": [
    { "id": "environment", "title": "Environment", "prompt": "write .graph/Dockerfile with the tools this project needs; verify it builds if possible", "input": { "files": [] }, "output": { "files": [".graph/Dockerfile"], "summary": true } },
    { "id": "api", "title": "API", "prompt": "implement the API in src/api/**", "input": { "files": [] }, "output": { "files": ["src/api/**"], "summary": true } },
    { "id": "verify", "title": "Verify", "prompt": "fix any verification failure", "input": { "files": ["src/api/**"] }, "output": { "files": ["src/api/**"], "summary": true, "check": "npm run typecheck && npm test" } }
  ],
  "edges": [
    { "from": "environment", "to": "verify", "label": "image" },
    { "from": "api", "to": "verify", "label": "api" }
  ]
}
```
Rationale: distinct outputs, no shared manifest contested by parallel nodes; verification waits for both.
