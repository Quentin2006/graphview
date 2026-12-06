import { test, expect } from "./support/test.ts";
import type { Graph, GraphNode } from "../src/shared/types.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

const concurrentGraph = (name: string, nodeCount: number): Graph => {
  const nodes: GraphNode[] = Array.from({ length: nodeCount }, (_, index) => {
    const id = `worker-${index + 1}`;
    return {
      id, title: id,
      // Fixed directive fixture writes harmless output and waits for a test-controlled filesystem gate.
      prompt: `DIRECTIVE: WRITE ${id}.md|# ${id}\nCompleted.\n`,
      input: { files: [] },
      output: { files: [`${id}.md`], summary: true, check: `test -f .e2e-gates/${id} || { sleep 1; exit 1; }` },
    };
  });
  return { name, goal: "Exercise several graphs concurrently", version: 1, nodes, edges: [] };
};

type RunSnapshot = { status: string; nodes: Record<string, { status: string }> };

async function snapshots(api: { json<T>(path: string): Promise<T> }, projectId: string, names: string[]) {
  return Promise.all(names.map((name) => api.json<{ live: RunSnapshot | null }>(`/api/projects/${projectId}/graphs/${name}`).then((result) => result.live)));
}

async function releaseGates(root: string, count: number) {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const gateDir = join(root, "server", "project", ".e2e-gates");
  await mkdir(gateDir, { recursive: true });
  await Promise.all(Array.from({ length: count }, (_, i) => writeFile(join(gateDir, `worker-${i + 1}`), "go\n")));
}

test("enforces the configured parallel cap at two and four, then completes six simultaneous graph runs", async ({ api, scratchRoot, waitFor }) => {
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const names = ["parallel-two", "parallel-four", ...Array.from({ length: 6 }, (_, i) => `parallel-six-${i + 1}`)];

  // A graph-wide live snapshot includes actual node states; gate files keep started workers busy
  // until the test has observed the precise running count.
  for (const name of names) {
    const graph = concurrentGraph(name, name === "parallel-two" ? 4 : name === "parallel-four" ? 6 : 2);
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = join(scratchRoot, "server", "project", ".graph", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "graph.json"), `${JSON.stringify(graph, null, 2)}\n`);
    await writeFile(join(dir, "meta.json"), `${JSON.stringify({ name, goal: graph.goal, title: name, model: "fixture/directive" }, null, 2)}\n`);
    const created = await api.request(`/api/projects/${project.id}/graphs/${name}`);
    expect(created.ok, `fixture graph ${name} should be registered`).toBeTruthy();
  }

  const setCap = async (parallelCap: number) => {
    const response = await api.request("/api/settings/run", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ parallelCap }) });
    expect(response.ok, `set parallel cap ${parallelCap}`).toBeTruthy();
  };
  const start = async (name: string) => {
    const response = await api.request(`/api/projects/${project.id}/graphs/${name}/run`, { method: "POST" });
    expect(response.ok, `start ${name}: ${await response.clone().text()}`).toBeTruthy();
  };
  const runningCount = (snapshot: RunSnapshot | null, count: number) => snapshot ? Object.values(snapshot.nodes).filter((node) => node.status === "running").length === count : false;

  try {
    // The isolated fixture starts with ordinary files but no repository metadata; initialize its
    // project before graph runs so the production run engine can create branches and commits.
    await exec("git", ["init", "-q"], { cwd: `${scratchRoot}/server/project` });
    await exec("git", ["-C", `${scratchRoot}/server/project`, "add", "."]);
    await exec("git", ["-C", `${scratchRoot}/server/project`, "-c", "user.name=E2E", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "fixture seed"]);
    // The production fixture runner normally uses Podman. Force its documented host-test mode
    // for this isolated E2E server (the fixed test directive and checks need no shell from users).

    await setCap(2);
    await start("parallel-two");
    const two = await waitFor(async () => (await snapshots(api, project.id, ["parallel-two"]))[0]!, (run) => runningCount(run, 2), "cap=2 must start exactly two gated workers");
    expect(Object.values(two!.nodes).filter((node) => node.status === "running")).toHaveLength(2);
    await releaseGates(scratchRoot, 4);
    await waitFor(async () => (await snapshots(api, project.id, ["parallel-two"]))[0]!, (run) => run?.status === "finished", "cap=2 graph should finish after gate release");

    await setCap(4);
    await start("parallel-four");
    const four = await waitFor(async () => (await snapshots(api, project.id, ["parallel-four"]))[0]!, (run) => runningCount(run, 4), "cap=4 must start exactly four gated workers");
    expect(Object.values(four!.nodes).filter((node) => node.status === "running")).toHaveLength(4);
    await releaseGates(scratchRoot, 6);
    await waitFor(async () => (await snapshots(api, project.id, ["parallel-four"]))[0]!, (run) => run?.status === "finished", "cap=4 graph should finish after gate release");

    // Six independent runs are launched together. The per-graph gate holds each run in a real
    // running state; poll all six live API states, release only after all have started, then verify
    // every graph reaches a terminal successful state and every worker is done.
    await setCap(4);
    await Promise.all(names.slice(2).map(start));
    await waitFor(async () => snapshots(api, project.id, names.slice(2)), (runs) => runs.every((run) => run && Object.values(run.nodes).some((node) => node.status === "running")), "all six graphs must enter running state");
    await releaseGates(scratchRoot, 2);
    const completed = await waitFor(async () => snapshots(api, project.id, names.slice(2)), (runs) => runs.every((run) => run?.status === "finished" && Object.values(run.nodes).every((node) => node.status === "done")), "all six concurrent graph runs must finish successfully");
    expect(completed).toHaveLength(6);
    for (const run of completed) {
      expect(run?.status).toBe("finished");
      expect(Object.values(run!.nodes).every((node) => node.status === "done")).toBe(true);
    }
  } finally {
    // Avoid leaving any run blocked if an assertion fails before its gate release.
    await releaseGates(scratchRoot, 6);
  }
});
