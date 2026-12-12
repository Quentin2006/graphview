import type { Graph } from "./types.ts";

export interface SpecRequirement { id: string; text: string }
export interface SpecTask { id: string; title: string; description: string; requirements: string[]; dependsOn: string[]; outputs: string[] }
export interface ProjectSpec { requirements: SpecRequirement[]; design: string[]; tasks: SpecTask[] }
export interface RequirementCoverage { requirement: string; tasks: string[]; nodes: string[]; result: "uncovered" | "pending" | "pass" | "fail" }

/** Parse requirement outcomes from a milestone report, keeping each status scoped to its requirement ID. */
export function parseRequirementResults(summary: string): { passed: string[]; evaluated: boolean } {
  const passed = new Set<string>();
  let evaluated = false;
  const ids = [...summary.matchAll(/\b(R[0-9]+)\b/gi)];
  for (let i = 0; i < ids.length; i++) {
    const match = ids[i]!;
    const start = match.index! + match[0].length;
    const end = ids[i + 1]?.index ?? summary.length;
    const status = summary.slice(start, end).match(/\b(PASS|FAIL)\b/i)?.[1]?.toUpperCase();
    if (!status) continue;
    evaluated = true;
    if (status === "PASS") passed.add(match[1]!.toUpperCase());
  }
  return { passed: [...passed], evaluated };
}

/** Pending proposals describe future coverage; live outcomes always refer to the applied graph. */
export function specCoverageGraph(applied: Graph, proposed: Graph | null, hasLiveRun: boolean): Graph {
  return hasLiveRun ? applied : proposed ?? applied;
}

const ID = /^[A-Z]\d+$/;

/** Validate a spec and its task dependency DAG before it is persisted or compiled. */
export function validateSpec(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["spec must be an object"];
  const s = value as Partial<ProjectSpec>;
  const errors: string[] = [];
  if (!Array.isArray(s.requirements) || !s.requirements.length) errors.push("requirements must be a non-empty array");
  if (!Array.isArray(s.design) || !s.design.length || s.design.some((x) => typeof x !== "string" || !x.trim())) errors.push("design must be a non-empty array of notes");
  if (!Array.isArray(s.tasks) || !s.tasks.length) errors.push("tasks must be a non-empty array");
  const reqs = new Set<string>();
  for (const [i, r] of (Array.isArray(s.requirements) ? s.requirements : []).entries()) {
    if (!r || typeof r.id !== "string" || !ID.test(r.id) || !r.id.startsWith("R")) errors.push(`requirements[${i}].id must look like R1`);
    else if (reqs.has(r.id)) errors.push(`duplicate requirement ${r.id}`);
    else reqs.add(r.id);
    if (typeof r?.text !== "string" || !r.text.trim()) errors.push(`requirements[${i}].text must be non-empty`);
  }
  const tasks = new Map<string, SpecTask>();
  for (const [i, t] of (Array.isArray(s.tasks) ? s.tasks : []).entries()) {
    if (!t || typeof t.id !== "string" || !ID.test(t.id) || !t.id.startsWith("T")) errors.push(`tasks[${i}].id must look like T1`);
    else if (tasks.has(t.id)) errors.push(`duplicate task ${t.id}`);
    else tasks.set(t.id, t);
    if (typeof t?.title !== "string" || !t.title.trim()) errors.push(`tasks[${i}].title must be non-empty`);
    if (typeof t?.description !== "string" || !t.description.trim()) errors.push(`tasks[${i}].description must be non-empty`);
    if (!Array.isArray(t?.requirements) || !t.requirements.length || t.requirements.some((id) => !reqs.has(id))) errors.push(`tasks[${i}].requirements must cite at least one known requirement ID`);
    if (!Array.isArray(t?.dependsOn) || t.dependsOn.some((id) => typeof id !== "string")) errors.push(`tasks[${i}].dependsOn must be an array of task IDs`);
    if (!Array.isArray(t?.outputs) || !t.outputs.length || t.outputs.some((p) => typeof p !== "string" || !p.trim())) errors.push(`tasks[${i}].outputs must contain at least one file path`);
  }
  // Malformed dependsOn already recorded an error above; never iterate it unchecked (raw/corrupt input).
  const depsOf = (t: SpecTask | undefined): string[] => (Array.isArray(t?.dependsOn) ? t.dependsOn.filter((d) => typeof d === "string") : []);
  for (const task of tasks.values()) {
    const deps = depsOf(task);
    for (const dep of deps) if (!tasks.has(dep)) errors.push(`${task.id} depends on unknown task ${dep}`);
    if (deps.includes(task.id)) errors.push(`${task.id} cannot depend on itself`);
  }
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) { errors.push(`task dependency cycle includes ${id}`); return; }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of depsOf(tasks.get(id))) if (tasks.has(dep)) visit(dep);
    visiting.delete(id); visited.add(id);
  };
  for (const id of tasks.keys()) visit(id);
  return [...new Set(errors)];
}

/** Compile each task to one stable graph node; task IDs are retained on the node for traceability. */
export function compileSpec(name: string, goal: string, spec: ProjectSpec): Graph {
  const tasks = spec.tasks;
  return {
    name, goal, version: 1,
    nodes: [...tasks.map((task) => ({
      id: task.id.toLowerCase(), title: `${task.id}: ${task.title}`,
      prompt: `Approved design notes:\n${spec.design.map((note) => `- ${note}`).join("\n")}\n\n${task.description}\n\nSpec task: ${task.id}\nRequirements covered: ${task.requirements.join(", ")}`,
      taskIds: [task.id], input: { files: task.dependsOn.flatMap((dep) => tasks.find((t) => t.id === dep)?.outputs ?? []) }, output: { files: task.outputs, summary: true as const },
    })), {
      id: "spec-coverage", title: "Spec coverage review", kind: "milestone" as const,
      prompt: `Review the completed graph against the approved requirements. For each requirement, inspect its linked tasks and outputs, then report a coverage table with requirement ID, task IDs, node IDs, and PASS or FAIL. Requirements: ${spec.requirements.map((r) => `${r.id}: ${r.text}`).join("; ")}`,
      input: { files: [] }, output: { files: [], summary: true as const },
    }],
    edges: [
      ...tasks.flatMap((task) => [...new Set(task.dependsOn)].map((from) => ({ from: from.toLowerCase(), to: task.id.toLowerCase(), label: task.outputs.join(", ") }))),
      ...tasks.filter((task) => !tasks.some((other) => other.dependsOn.includes(task.id))).map((task) => ({ from: task.id.toLowerCase(), to: "spec-coverage", label: task.outputs.join(", ") })),
    ],
  };
}

/** Requirement traceability for a compiled graph. Missing task/node links are explicitly uncovered. */
export function specCoverage(spec: ProjectSpec, graph: Graph, passedRequirements: readonly string[] = [], evaluated = false): RequirementCoverage[] {
  return spec.requirements.map((r) => {
    const tasks = spec.tasks.filter((t) => t.requirements.includes(r.id));
    const nodes = tasks.map((t) => graph.nodes.find((n) => n.taskIds?.includes(t.id))?.id).filter((id): id is string => !!id);
    const covered = tasks.length > 0 && nodes.length === tasks.length;
    return { requirement: r.id, tasks: tasks.map((t) => t.id), nodes, result: !covered ? "uncovered" : passedRequirements.includes(r.id) ? "pass" : evaluated ? "fail" : "pending" };
  });
}
