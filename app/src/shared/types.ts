// Design (graph.json) types. Run state lives separately (see runstate.ts).

export interface InputContract {
  /** File paths / globs this node reads. Each must be produced by an upstream node. */
  files: string[];
}

export interface OutputContract {
  /** File paths / globs this node writes. */
  files: string[];
  /** Every node also hands over a written summary. */
  summary: true;
  /** Optional check command, e.g. `npm test -- auth`. */
  check?: string;
}

export interface GraphNode {
  id: string;
  title: string;
  prompt: string;
  input: InputContract;
  output: OutputContract;
  checkpoint: boolean;
  model?: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  /** The contract handed over, shown on the edge. */
  label: string;
}

export interface Graph {
  name: string;
  goal: string;
  version: number;
  defaultModel?: string;
  parallelCap: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
}
