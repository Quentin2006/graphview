// Benchmark case definitions: a goal, a graph reference, and checks.
// Three graph sources: deterministic inline graphs (DIRECTIVE prompts, runnable offline
// against the faux provider), library templates, and the repo's own .graph/* graphs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadGraph, validateGraph } from "../src/shared/validate.ts";
import type { Graph, GraphEdge, GraphNode } from "../src/shared/types.ts";

export type GraphRef =
  | { kind: "inline"; graph: Graph }
  | { kind: "library"; name: string }
  | { kind: "repo"; name: string };

export interface BenchChecks {
  runStatus?: string[];
  nodes?: Record<string, string>;
  files?: string[];
  command?: string;
}

export interface BenchCase {
  id: string;
  title: string;
  goal?: string;
  graph: GraphRef;
  /** Runnable against the faux provider (deterministic inline graphs only). */
  faux?: boolean;
  checks: BenchChecks;
  timeoutMs?: number;
}

const appDir = fileURLToPath(new URL("..", import.meta.url));
const repoDir = fileURLToPath(new URL("../..", import.meta.url));

/** Resolve a case's graph, normalized the way the server loads it (loadGraph migrates old graphs). */
export function resolveGraph(c: BenchCase, repoGraphsDir: string = join(repoDir, ".graph")): Graph {
  if (c.graph.kind === "inline") return structuredClone(c.graph.graph);
  if (c.graph.kind === "library") {
    const path = join(appDir, "library", "templates", `${c.graph.name}.json`);
    const raw = JSON.parse(readFileSync(path, "utf8")) as { graph: Graph };
    return raw.graph;
  }
  const path = join(repoGraphsDir, c.graph.name, "graph.json");
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const loaded = loadGraph(raw);
  // loadGraph always returns a graph object; un-runnable legacy graphs are flagged via `legacy`.
  if (loaded.legacy) throw new Error(`graph "${c.graph.name}" is legacy and cannot be run: ${loaded.legacy}`);
  return loaded.graph;
}

/** True when at least one check would actually be evaluated. */
export function hasAnyCheck(checks: BenchChecks): boolean {
  return Boolean(
    checks.runStatus?.length ||
    Object.keys(checks.nodes ?? {}).length ||
    checks.files?.length ||
    checks.command?.trim(),
  );
}

export const CASE_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Field-level validation of one case against its resolved graph. Returns human-readable errors. */
export function validateBenchCase(c: BenchCase, graph: Graph): string[] {
  const errors: string[] = [];
  if (!CASE_ID_RE.test(c.id)) errors.push(`case id "${c.id}" must match ${CASE_ID_RE}`);
  if (!c.title.trim()) errors.push(`case "${c.id}": title is required`);
  if (!hasAnyCheck(c.checks)) errors.push(`case "${c.id}": at least one check is required (checks is empty)`);
  const goal = c.goal ?? graph.goal;
  if (!goal?.trim()) errors.push(`case "${c.id}": goal is required (set case.goal or graph.goal)`);
  const checked = validateGraph(graph);
  if (!checked.ok) errors.push(`case "${c.id}": graph is invalid: ${checked.errors.join("; ")}`);
  const nodeIds = new Set(graph.nodes.map((n) => n.id));
  for (const id of Object.keys(c.checks.nodes ?? {})) {
    if (!nodeIds.has(id)) errors.push(`case "${c.id}": checks.nodes references unknown node "${id}"`);
  }
  return errors;
}

// --- deterministic inline graphs (DIRECTIVE prompts drive the faux provider) -----------------

const writer = (id: string, file: string, text: string, inputs: string[] = [], check?: string): GraphNode => ({
  id, title: id,
  prompt: `DIRECTIVE: WRITE ${file}|${text.replaceAll("\n", "\\n")}; SUBMIT`,
  input: { files: inputs },
  output: { files: [file], summary: true, ...(check ? { check } : {}) },
});
const milestone = (id: string): GraphNode => ({
  id, title: id, prompt: "DIRECTIVE: VERDICT approve|Fixture outputs verified",
  input: { files: [] }, output: { files: [], summary: true }, kind: "milestone",
});
const edge = (from: string, to: string, label: string): GraphEdge => ({ from, to, label });
const fork = (from: string, to: string, label: string): GraphEdge => ({ from, to, label, fork: true });
const route = (from: string, to: string, label: string, name: string): GraphEdge => ({ from, to, label, route: name });
const condition = (id: string, routes: Array<{ name: string; description: string }>, def: string, prompt = ""): GraphNode => ({
  id, title: id, prompt, input: { files: [] }, output: { files: [], summary: true },
  kind: "condition", condition: { routes, default: def },
});
const joinAll = (id: string, files: string[]): GraphNode => ({
  id, title: id, prompt: "", input: { files }, output: { files, summary: true },
  kind: "join", join: { mode: "merge-all" },
});
const graph = (goal: string, nodes: GraphNode[], edges: GraphEdge[]): Graph => ({ name: "bench", goal, version: 1, nodes, edges });
const done = (...ids: string[]): Record<string, string> => Object.fromEntries(ids.map((id) => [id, "done"]));

const linear = (id: string, title: string, goal: string, steps: number): BenchCase => {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  for (let i = 1; i <= steps; i++) {
    const file = `step-${i}.md`;
    nodes.push(writer(`step-${i}`, file, `# Step ${i}\n`, i > 1 ? [`step-${i - 1}.md`] : []));
    if (i > 1) edges.push(edge(`step-${i - 1}`, `step-${i}`, `step-${i - 1}.md`));
  }
  nodes.push(milestone("review"));
  edges.push(edge(`step-${steps}`, "review", `step-${steps}.md`));
  return {
    id, title, goal, graph: { kind: "inline", graph: graph(goal, nodes, edges) }, faux: true,
    checks: {
      runStatus: ["done"],
      nodes: done(...nodes.map((n) => n.id)),
      files: nodes.filter((n) => n.output.files.length).map((n) => n.output.files[0]!),
    },
  };
};

const smokeLinear: BenchCase = {
  id: "smoke-linear", title: "Smoke: linear handoff", goal: "Hand a result through a linear chain",
  graph: {
    kind: "inline", graph: graph("Hand a result through a linear chain", [
      writer("seed", "seed.md", "# Seed\nA benign deterministic seed.\n"),
      writer("draft", "draft.md", "# Draft\nBuilt from the seed.\n", ["seed.md"]),
      writer("review", "review.md", "# Review\nReviewed draft.\n", ["draft.md"]),
      milestone("gate"),
    ], [edge("seed", "draft", "seed.md"), edge("draft", "review", "draft.md"), edge("review", "gate", "review.md")]),
  },
  faux: true, timeoutMs: 60_000,
  checks: {
    runStatus: ["done"],
    nodes: done("seed", "draft", "review", "gate"),
    files: ["seed.md", "draft.md", "review.md"],
    command: "test -s seed.md && test -s draft.md && test -s review.md",
  },
};

const forkJoin = (id: string, title: string, branches: string[]): BenchCase => {
  const nodes: GraphNode[] = [writer("seed", "seed.md", "# Seed\nShared input.\n")];
  const edges: GraphEdge[] = [];
  for (const b of branches) {
    nodes.push(writer(b, `${b}.md`, `# ${b}\nBranch.\n`, ["seed.md"]));
    edges.push(fork("seed", b, "seed.md"), edge(b, "merge", `${b}.md`));
  }
  nodes.push(joinAll("merge", branches.map((b) => `${b}.md`)), milestone("review"));
  edges.push(edge("merge", "review", branches.map((b) => `${b}.md`).join(" + ")));
  return {
    id, title, goal: "Merge parallel fork branches", graph: { kind: "inline", graph: graph("Merge parallel fork branches", nodes, edges) },
    faux: true,
    checks: {
      runStatus: ["done"],
      nodes: done(...nodes.map((n) => n.id)),
      files: ["seed.md", ...branches.map((b) => `${b}.md`)],
    },
  };
};

const deterministicCases: BenchCase[] = [
  smokeLinear,
  linear("linear-single", "Linear: single step", "Produce one artifact", 1),
  linear("linear-long", "Linear: five steps", "Produce a five-step chain", 5),
  forkJoin("fork-join-two", "Fork-join: two branches", ["left", "right"]),
  forkJoin("fork-join-three", "Fork-join: three branches", ["alpha", "beta", "gamma"]),
  {
    id: "condition-skip", title: "Condition: skip route converges", goal: "Exercise conditional skip and convergence",
    graph: {
      kind: "inline", graph: graph("Exercise conditional skip and convergence", [
        writer("seed", "seed.md", "# Seed\nBase note.\n"),
        condition("gate", [{ name: "pass", description: "continue" }, { name: "skip", description: "skip the optional step" }], "pass", "DIRECTIVE: ROUTE skip|Optional work not needed"),
        writer("finish", "finish.md", "# Finish\nOptional step complete.\n", ["seed.md"]),
        writer("converge", "converge.md", "# Converged\nSeed and optional result combined.\n", ["seed.md"]),
        milestone("review"),
      ], [edge("seed", "gate", "seed.md"), route("gate", "finish", "continue", "pass"), route("gate", "converge", "skip", "skip"), edge("finish", "converge", "finish.md"), edge("seed", "converge", "seed.md"), edge("converge", "review", "converge.md")]),
    },
    faux: true,
    checks: {
      runStatus: ["done"],
      nodes: { seed: "done", gate: "done", finish: "skipped", converge: "done", review: "done" },
      files: ["seed.md", "converge.md"],
    },
  },
  {
    id: "condition-pass", title: "Condition: default route passes", goal: "Route an approval gate by its default",
    graph: {
      kind: "inline", graph: graph("Route an approval gate", [
        writer("inspect", "inspect.md", "# Inspection\nHarmless inspection.\n"),
        condition("gate", [{ name: "approved", description: "approve the result" }, { name: "changes", description: "request a change" }], "approved", "DIRECTIVE: ROUTE approved|Inspection looks good"),
        writer("fix", "fix.md", "# Change\nA requested adjustment.\n", ["inspect.md"]),
        milestone("review"),
      ], [edge("inspect", "gate", "inspect.md"), route("gate", "review", "approved", "approved"), route("gate", "fix", "changes", "changes"), edge("fix", "review", "fix.md")]),
    },
    faux: true,
    checks: {
      runStatus: ["done"],
      nodes: { inspect: "done", gate: "done", fix: "skipped", review: "done" },
      files: ["inspect.md"],
    },
  },
  {
    id: "milestone-gate", title: "Milestone gates a later stage", goal: "Gate a later stage on a milestone",
    graph: {
      kind: "inline", graph: graph("Gate a later stage on a milestone", [
        writer("seed", "seed.md", "# Seed\nApproved seed.\n"),
        milestone("review-gate"),
        writer("finish", "finish.md", "# Finish\nDone after review.\n", ["seed.md"]),
      ], [edge("seed", "review-gate", "seed.md"), edge("review-gate", "finish", "seed.md")]),
    },
    faux: true,
    checks: { runStatus: ["done"], nodes: done("seed", "review-gate", "finish"), files: ["seed.md", "finish.md"] },
  },
  {
    id: "parallel-roots", title: "Parallel independent roots", goal: "Run independent roots to one review",
    graph: {
      kind: "inline", graph: graph("Run independent roots to one review", [
        writer("left", "left.md", "# Left\nIndependent.\n"),
        writer("right", "right.md", "# Right\nIndependent.\n"),
        milestone("review"),
      ], [edge("left", "review", "left.md"), edge("right", "review", "right.md")]),
    },
    faux: true,
    checks: { runStatus: ["done"], nodes: done("left", "right", "review"), files: ["left.md", "right.md"] },
  },
  {
    id: "checked-output", title: "Output check passes", goal: "Produce output that passes its check",
    graph: {
      kind: "inline", graph: graph("Produce output that passes its check", [
        writer("checked", "checked.md", "# Checked\nPasses its check.\n", [], "test -s checked.md"),
        milestone("review"),
      ], [edge("checked", "review", "checked.md")]),
    },
    faux: true,
    checks: {
      runStatus: ["done"], nodes: done("checked", "review"), files: ["checked.md"],
      command: "test -s checked.md && grep -q Checked checked.md",
    },
  },
];

// --- library templates -----------------------------------------------------------------------

const libraryCases: BenchCase[] = [
  {
    id: "library-linear-handoff", title: "Library: linear handoff", goal: "Write a short user guide",
    graph: { kind: "library", name: "linear-handoff" },
    checks: { runStatus: ["done", "finished"], nodes: done("outline", "draft", "review"), files: ["docs/outline.md", "docs/guide.md"] },
  },
  {
    id: "library-fork-join", title: "Library: fork and join", goal: "Build the API and UI from one spec",
    graph: { kind: "library", name: "fork-join" },
    checks: { runStatus: ["done", "finished"], nodes: done("spec", "api", "ui", "merge"), files: ["spec.md", "src/api.ts", "src/ui.ts"] },
  },
];

// --- the repo's own graphs (loadGraph-migrated; verified by tests) ----------------------------
// Only graphs that still validate after migration belong here. Real-model runs only: these are
// large, expensive graphs, never run against the faux provider.

const REPO_GRAPHS = [
  "add-opencode-go-zen", "after-marker-graph-has", "agent-command-fork-join", "agent-container-isolation",
  "better-project-add", "better-ui", "can-go-ahead-expose", "commit-all-changes", "condition-route-node",
  "go-commit-all", "graph-theme-modes", "is-there-way-you", "left-sidebar-thing-can", "make-ci-green",
  "merge-openai-keys", "node-edge-styles", "omarchy-auto-theme", "resilient-node-resume",
  "skill-aware-omarchy-fix", "skill-node-architect", "ui-overhaul",
] as const;

const repoCases: BenchCase[] = REPO_GRAPHS.map((name) => ({
  id: `repo-${name}`, title: `Repo graph: ${name}`,
  graph: { kind: "repo" as const, name },
  checks: { runStatus: ["done", "finished"] },
}));

export interface LoadedCase { case: BenchCase; graph: Graph | null; errors: string[] }

/** All cases with their resolved graphs and validation errors (empty when healthy). */
export function loadCases(opts: { includeRepo?: boolean; repoGraphsDir?: string } = {}): LoadedCase[] {
  const seen = new Set<string>();
  const all = opts.includeRepo === false ? [...deterministicCases, ...libraryCases] : [...deterministicCases, ...libraryCases, ...repoCases];
  return all.map((c) => {
    const errors: string[] = [];
    if (seen.has(c.id)) errors.push(`duplicate case id "${c.id}"`);
    seen.add(c.id);
    let graph: Graph | null = null;
    try { graph = resolveGraph(c, opts.repoGraphsDir); } catch (e) { errors.push(`case "${c.id}": cannot resolve graph: ${(e as Error).message}`); }
    if (graph) errors.push(...validateBenchCase(c, graph));
    return { case: c, graph, errors };
  });
}

/**
 * Pick the cases to run. Without --server/--model (or with --faux) only faux cases
 * run — including when specific cases are requested via --case, so a real
 * (model-backed) case can never be run accidentally against the faux provider.
 * --faux combined with --server is rejected rather than silently ignored.
 */
export function selectCases<T extends LoadedCase>(loaded: T[], opts: { wanted?: string[]; server?: string; model?: string; faux?: boolean }): T[] {
  if (opts.faux && opts.server) {
    throw new Error("--faux cannot be combined with --server URL: --faux spawns its own isolated faux server and runs faux cases only. Drop --faux to run against --server (all cases, real models), or drop --server for a faux-only run.");
  }
  let selected: T[];
  if (opts.wanted?.length) {
    const unknown = opts.wanted.filter((id) => !loaded.some((e) => e.case.id === id));
    if (unknown.length) throw new Error(`unknown case id(s): ${unknown.join(", ")} (see --list)`);
    selected = loaded.filter((e) => opts.wanted!.includes(e.case.id));
  } else if (!opts.server || opts.faux) {
    selected = loaded.filter((e) => e.case.faux);
  } else {
    selected = [...loaded];
  }
  const real = selected.filter((e) => !e.case.faux);
  if (opts.faux && real.length) {
    throw new Error(
      `--faux runs faux cases only; case(s) ${real.map((e) => e.case.id).join(", ")} need a real model: pass --server URL (with optional --model provider/id) without --faux.`,
    );
  }
  if (real.length && !opts.server && !opts.model) {
    throw new Error(
      `case(s) ${real.map((e) => e.case.id).join(", ")} need a real model: pass --server URL (with optional --model provider/id). Refusing to run them against the faux provider.`,
    );
  }
  return selected;
}

export const graphRefLabel = (c: BenchCase): string =>
  c.graph.kind === "inline" ? "inline" : c.graph.kind === "library" ? `library:${c.graph.name}` : `repo:${c.graph.name}`;
