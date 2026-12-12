// Graph revision history (B13): types shared by server storage and the client panel.
// Follow-ups out of scope: seal, patch-based edits.
import type { Graph } from "./types.ts";

/** Kept revisions per graph; older ones are dropped when a new one lands. */
export const MAX_GRAPH_REVISIONS = 100;

export type GraphRevisionSource = "user" | "architect" | "apply" | "restore";

export interface GraphRevisionMeta {
  /** Content hash (sha256 of the canonical graph JSON); also the revision id. */
  id: string;
  hash: string;
  version: number;
  /** ISO time the revision was recorded. */
  at: string;
  source: GraphRevisionSource;
  /** Revision id this one restored, when source is "restore". */
  restoredFrom?: string;
}

export interface GraphRevision extends GraphRevisionMeta {
  graph: Graph;
}

/** The revision a run started from, stored on the run record. Absent on old runs. */
export type GraphRevisionPin = {
  hash: string;
  revisionId: string;
  version: number;
  /** ISO time the run pinned it. */
  at: string;
};
