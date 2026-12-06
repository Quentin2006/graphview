# Deterministic Architect tool-call fixtures

`architect.ts` exposes explicit typed verbs and a `ArchitectToolPort` adapter for deterministic control tests. Tests pass the adapter backed by real app tool calls; this module performs no chat parsing and no shell execution. `propose`/`edit` select only named members of `VALID_SCENARIOS`, so legacy and invalid graph contracts are never runnable.

## Calls and expected results

| Verb | Required args | Underlying tool / expected result |
|---|---|---|
| `propose` | `scenario` | `propose_graph(graph)`; wraps its result unchanged in `value`; unknown scenario fails without a tool call. |
| `pause`, `resume` | active context `runId` | `pause_run(runId, reasoning)`, `resume_run(runId, reasoning)`; wraps tool result. |
| `edit` | active `runId`, fixture `scenario`, complete `node`, optional `edges` | `edit_graph(runId, updatedGraph, reasoning)`; retains goal and appends node/edges. Rejects existing IDs and IDs listed in `liveNodeIds`. |
| `restart` | active `runId`, `nodeId` | `restart_node(runId, node, reasoning)`; tool result preserved. |
| `message` | active `runId`, `nodeId`, `message` | `message_node(runId, node, text, reasoning)`; tool result preserved. |
| `release` | active `runId`, `nodeId` | `release_node(runId, node, reasoning)`; tool result preserved. |
| `notify` | `message` | `notify_user(message, reasoning)`; reserved for an issue that cannot be fixed. |
| `propose_skill` | `skill` | `propose_skill(skill, reasoning)`; tool result preserved. |

`ArchitectResult` contains `ok`, verb, forwarded reason, and underlying result in `value`, or `ok: false` and a readable `error`. Reason arguments are called `reasoning` at the app tool boundary and default to `Deterministic <verb> fixture action`; user-supplied text is trimmed before forwarding. Required arguments and active run IDs are checked before invoking tools.

## Live edit and hidden raise wake-up

A live edit retains the fixture goal unconditionally (the actual `edit_graph` tool rejects changing it), preserves all base nodes and edges, and appends the supplied runnable node and edges. Supply complete valid node/edge data; app graph validation remains authoritative. Keep edits aligned with the current goal. Never run `qa-legacy` or `qa-invalid`; they are rejection/read-only contracts, not fixtures.

`handleRaiseWakeup` is the hidden wake-up entry point. A raise is context, not a user instruction; inspect the run first, then choose one explicit recovery verb from `edit`, `restart`, `message`, `release`, or `resume`. Fix the cause with a small goal-aligned edit, restart/message as appropriate, and release a held node once resolved. Notify the user only if the problem cannot be fixed.

## `architect-control.test.ts` coverage

Use spies for each real tool adapter. Test dispatch for all nine verbs, exact `reasoning` forwarding and underlying result preservation, required-argument/run-ID failure without tool calls, rejection of unknown/raw scenarios, live edit goal retention and appended runnable node, duplicate/live ID rejection, and the hidden wake-up allowlist. Exercise expected app behavior with deterministic fixtures only: `qa-handoff` for proposal, `qa-stable-run` for pause/resume, `qa-retry` for restart/release, and `qa-milestone` or `qa-handoff` for edit. A successful adapter payload is expected to appear unchanged in `value`; invalid calls return `ok: false`. Existing control integration tests additionally expect successful calls to be logged with the supplied reasoning and refused calls not to be logged.
