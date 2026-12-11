// Typed client for the skills REST routes. Global routes live at /api/global/skills;
// project routes are mounted on the per-project API base (see api.ts) so they work
// through the /api/projects/:pid forwarder.

import type { Skill, SkillInput, SkillProposal, SkillScope, SkillSummary } from "../shared/skills.ts";

export type { Skill, SkillInput, SkillProposal, SkillScope, SkillSummary };

/** A skill's `source` is "agents" for read-only skills from .agents/skills, "builtin" for skills shipped with the app; managed skills use "graphview". */

/** Error body of a skills route: the server reports validation problems as `{errors: [...]}`. */
export class SkillsApiError extends Error {
  status: number;
  errors: string[];
  constructor(status: number, errors: string[]) {
    super(errors.join("; "));
    this.status = status;
    this.errors = errors;
  }
}

export const skillsErrText = (e: unknown): string =>
  e instanceof SkillsApiError ? e.errors.join("; ") : e instanceof Error ? e.message : String(e);

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errors = (body as { errors?: unknown }).errors;
    throw new SkillsApiError(res.status, Array.isArray(errors) && errors.length ? errors.map(String) : [res.statusText || `HTTP ${res.status}`]);
  }
  return body as T;
}

const send = (method: string, path: string, body?: unknown, signal?: AbortSignal) =>
  fetch(path, {
    method, signal,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });

const enc = encodeURIComponent;

/** Functions bound to a project API base (see api.ts). */
export interface ProjectSkillsApi {
  /** Effective skills (project overrides global), with markdown content. */
  list: (signal?: AbortSignal) => Promise<Skill[]>;
  /** Project skills only, with markdown content. */
  listProject: (signal?: AbortSignal) => Promise<Skill[]>;
  save: (input: SkillInput) => Promise<Skill>;
  setDefault: (name: string, value: boolean) => Promise<Skill>;
  setArchitect: (name: string, value: boolean) => Promise<Skill>;
  remove: (name: string) => Promise<{ ok: true }>;
  reset: (name: string) => Promise<{ ok: true }>;
  approveProposal: (graph: string, id: string) => Promise<{ ok: true; proposal: SkillProposal }>;
  rejectProposal: (graph: string, id: string) => Promise<{ ok: true; proposal: SkillProposal }>;
}

/** Global skills: all projects. */
export const globalSkills = {
  list: (signal?: AbortSignal) => send("GET", "/api/global/skills", undefined, signal).then((r) => json<Skill[]>(r)),
  save: (input: SkillInput) => send("PUT", `/api/global/skills/${enc(input.name)}`, input).then((r) => json<Skill>(r)),
  setDefault: (name: string, value: boolean) => send("PATCH", `/api/global/skills/${enc(name)}`, { default: value }).then((r) => json<Skill>(r)),
  setArchitect: (name: string, value: boolean) => send("PATCH", `/api/global/skills/${enc(name)}`, { architect: value }).then((r) => json<Skill>(r)),
  remove: (name: string) => send("DELETE", `/api/global/skills/${enc(name)}`).then((r) => json<{ ok: true }>(r)),
  reset: (name: string) => send("POST", `/api/global/skills/${enc(name)}/reset`).then((r) => json<{ ok: true }>(r)),
};

/** Build the skills calls for one project, given its API base (e.g. `/api/projects/:pid`). */
export function projectSkills(base: string): ProjectSkillsApi {
  const path = (p: string) => `${base}${p}`;
  return {
    list: (signal) => send("GET", path("/skills"), undefined, signal).then((r) => json<Skill[]>(r)),
    listProject: (signal) => send("GET", path("/skills/project"), undefined, signal).then((r) => json<Skill[]>(r)),
    save: (input) => send("PUT", path(`/skills/${enc(input.name)}`), input).then((r) => json<Skill>(r)),
    setDefault: (name, value) => send("PATCH", path(`/skills/${enc(name)}`), { default: value }).then((r) => json<Skill>(r)),
    setArchitect: (name, value) => send("PATCH", path(`/skills/${enc(name)}`), { architect: value }).then((r) => json<Skill>(r)),
    remove: (name) => send("DELETE", path(`/skills/${enc(name)}`)).then((r) => json<{ ok: true }>(r)),
    reset: (name) => send("POST", path(`/skills/${enc(name)}/reset`)).then((r) => json<{ ok: true }>(r)),
    approveProposal: (graph, id) => send("POST", path(`/graphs/${enc(graph)}/skill-proposals/${enc(id)}/approve`))
      .then((r) => json<{ ok: true; proposal: SkillProposal }>(r)),
    rejectProposal: (graph, id) => send("POST", path(`/graphs/${enc(graph)}/skill-proposals/${enc(id)}/reject`))
      .then((r) => json<{ ok: true; proposal: SkillProposal }>(r)),
  };
}

