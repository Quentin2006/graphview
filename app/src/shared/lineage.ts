// Continue-from-graph lineage and grafts: shapes stored on run docs and projected into the live view.
// Browser-safe: types only, no node: imports. Type aliases (not interfaces) so they stay JsonObject-compatible
// for the durable doc families.

/** Where a node's result came from: a seeded continuation or a grafted donor. Ids only, never paths. */
export type NodeOrigin = {
  kind: "continued" | "grafted";
  graph: string;
  runId: string;
  node: string;
  sha: string;
};

/** The child run's parent: which graph/run it was continued from, and the node it seeded up to. */
export type RunLineage = { parent?: { graph: string; runId: string; fromNode?: string } };
