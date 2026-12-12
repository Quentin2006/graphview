# Spec-first planning

Graphview's spec model supports a requirements-first workflow. A spec contains requirement IDs (`R1`, `R2`, ...), design notes, and task IDs (`T1`, `T2`, ...) with requirement coverage, dependencies, and output paths. Validate the task dependency DAG before compiling it. Compiled nodes carry `taskIds` so the plan remains traceable in `graph.json`.

The shared spec helpers are in `app/src/shared/spec.ts`. `validateSpec` rejects unknown requirement references and cyclic task dependencies. `compileSpec` produces one node per task and edges for `dependsOn`. `specCoverage` maps each requirement through its tasks to node IDs and marks missing links as `uncovered`; a linked requirement stays `pending` until the coverage milestone reports a status for it, and is `fail` only once a milestone has evaluated it without recording a pass.

Enable Spec-first mode when creating a graph. The Architect submits a spec proposal, which must be approved before compilation. The approval action saves the durable spec, validates the compiled graph, and presents that graph as the usual pending proposal. The final milestone reports requirement coverage; the Architect panel maps each requirement to tasks and graph nodes and shows pending, pass, fail, or uncovered status.

## Endpoints and artifacts

| Endpoint | Description |
| --- | --- |
| `POST /graphs/:name/spec/approve` | Validates the pending spec proposal, compiles it into a graph proposal, saves the approved spec, and clears the pending proposal. Returns `422` with readable errors for a malformed or invalid proposal, `409` when there is no pending proposal or spec-first mode is off. |
| `POST /graphs/:name/spec/reject` | Discards the pending spec proposal without saving anything. Returns `409` when there is no pending proposal or spec-first mode is off. |

Artifacts under `.graph/<name>/` in the project:

- `spec-proposal.json` — the Architect's pending spec, awaiting the user's approve/reject decision. Writes are serialized per graph against approve/reject, and approve/reject only delete the exact proposal they acted on.
- `spec.json` — the approved, durable spec written by approve. `propose_graph` and `edit_graph` stay refused for spec-first graphs until this file exists.
