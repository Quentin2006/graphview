// Typed client for the project knowledge REST routes. They are mounted on the per-project API
// base (see api.ts), so they work through the /api/projects/:pid forwarder.
import type { KnowledgeEntry, KnowledgeProposal } from "../shared/knowledge.ts";
import { knowledgeId } from "../shared/knowledge.ts";

export type { KnowledgeEntry, KnowledgeProposal };

/** Error body of a knowledge route: the server reports validation problems as `{errors: [...]}`. */
export class KnowledgeApiError extends Error {
  status: number;
  errors: string[];
  constructor(status: number, errors: string[]) {
    super(errors.join("; "));
    this.status = status;
    this.errors = errors;
  }
}

export const knowledgeErrText = (e: unknown): string =>
  e instanceof KnowledgeApiError ? e.errors.join("; ") : e instanceof Error ? e.message : String(e);

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errors = (body as { errors?: unknown }).errors;
    throw new KnowledgeApiError(res.status, Array.isArray(errors) && errors.length ? errors.map(String) : [res.statusText || `HTTP ${res.status}`]);
  }
  return body as T;
}

const send = (method: string, path: string, body?: unknown, signal?: AbortSignal) =>
  fetch(path, {
    method, signal,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });

const enc = encodeURIComponent;

/** A new entry from the form: the server derives the id from the title. */
export type KnowledgeInput = Pick<KnowledgeEntry, "kind" | "title" | "body">;

export interface ProjectKnowledgeApi {
  list: (signal?: AbortSignal) => Promise<KnowledgeEntry[]>;
  save: (input: KnowledgeInput) => Promise<KnowledgeEntry>;
  remove: (id: string) => Promise<{ ok: true }>;
  listProposals: (graph: string) => Promise<KnowledgeProposal[]>;
  approveProposal: (graph: string, id: string) => Promise<{ ok: true; proposal: KnowledgeProposal }>;
  rejectProposal: (graph: string, id: string) => Promise<{ ok: true; proposal: KnowledgeProposal }>;
  /** Ask the graph's Architect to turn AGENTS.md/CLAUDE.md into knowledge proposals. */
  importFiles: (graph: string) => Promise<{ ok: true; files: string[] }>;
}

/** Build the knowledge calls for one project, given its API base (e.g. `/api/projects/:pid`). */
export function projectKnowledge(base: string): ProjectKnowledgeApi {
  const path = (p: string) => `${base}${p}`;
  return {
    list: (signal) => send("GET", path("/knowledge"), undefined, signal).then((r) => json<KnowledgeEntry[]>(r)),
    save: (input) => send("PUT", path(`/knowledge/${enc(knowledgeId(input.title))}`), input).then((r) => json<KnowledgeEntry>(r)),
    remove: (entryId) => send("DELETE", path(`/knowledge/${enc(entryId)}`)).then((r) => json<{ ok: true }>(r)),
    listProposals: (graph) => send("GET", path(`/graphs/${enc(graph)}/knowledge-proposals`)).then((r) => json<KnowledgeProposal[]>(r)),
    approveProposal: (graph, proposalId) => send("POST", path(`/graphs/${enc(graph)}/knowledge-proposals/${enc(proposalId)}/approve`))
      .then((r) => json<{ ok: true; proposal: KnowledgeProposal }>(r)),
    rejectProposal: (graph, proposalId) => send("POST", path(`/graphs/${enc(graph)}/knowledge-proposals/${enc(proposalId)}/reject`))
      .then((r) => json<{ ok: true; proposal: KnowledgeProposal }>(r)),
    importFiles: (graph) => send("POST", path("/knowledge/import"), { graph }).then((r) => json<{ ok: true; files: string[] }>(r)),
  };
}
