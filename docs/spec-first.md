# Spec-first planning

Graphview's spec model supports a requirements-first workflow. A spec contains requirement IDs (`R1`, `R2`, ...), design notes, and task IDs (`T1`, `T2`, ...) with requirement coverage, dependencies, and output paths. Validate the task dependency DAG before compiling it. Compiled nodes carry `taskIds` so the plan remains traceable in `graph.json`.

The shared spec helpers are in `app/src/shared/spec.ts`. `validateSpec` rejects unknown requirement references and cyclic task dependencies. `compileSpec` produces one node per task and edges for `dependsOn`. `specCoverage` maps each requirement through its tasks to node IDs and marks missing links as `uncovered`; linked requirements remain `fail` until a milestone records them as passed.

Enable Spec-first mode when creating a graph. The Architect submits a spec proposal, which must be approved before compilation. The approval action saves the durable spec, validates the compiled graph, and presents that graph as the usual pending proposal. The final milestone reports requirement coverage; the Architect panel maps each requirement to tasks and graph nodes and shows pending, pass, fail, or uncovered status.
