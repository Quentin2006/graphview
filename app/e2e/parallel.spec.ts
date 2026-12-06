import { test, expect } from "./support/test.ts";
import type { Graph } from "../src/shared/types.ts";

const concurrentGraph = (name: string, count: number): Graph => ({
  name, goal: "Exercise several graphs concurrently", version: 1, edges: [],
  nodes: Array.from({ length: count }, (_, index) => {
    const id = `worker-${index + 1}`;
    return { id, title: id, prompt: `DIRECTIVE: ASK Release ${id}?; WRITE ${id}.md|Completed.; SUBMIT`,
      input: { files: [] }, output: { files: [`${id}.md`], summary: true } };
  }),
});

test("enforces the configured parallel cap at two and four, then completes six simultaneous graph runs", async ({ api, createGraph, waitFor }) => {
  test.slow();
  const json = { "content-type": "application/json" };
  const names = ["parallel-two", "parallel-four", ...Array.from({ length: 6 }, (_, i) => `parallel-six-${i + 1}`)];
  for (const [i, name] of names.entries()) await createGraph(concurrentGraph(name, i === 0 ? 4 : i === 1 ? 6 : 2), name);
  const setCap = (parallelCap: number) => api.json("/api/settings/run", { method: "PUT", headers: json, body: JSON.stringify({ parallelCap }) });
  const start = (name: string) => api.json(`/api/graphs/${name}/run`, { method: "POST" });
  type Run = { status: string; nodes: Record<string, { status: string }>; inbox: Array<{ kind: string; resolved: boolean; node: string; taskId: number }> };
  const live = async (name: string) => (await api.json<{ live: Run }>(`/api/graphs/${name}`)).live;
  const questions = (run: Run) => run.inbox.filter((i) => i.kind === "question" && !i.resolved);
  const release = (name: string, run: Run) => Promise.all(questions(run).map(({ node, taskId }) => api.json(`/api/graphs/${name}/nodes/${node}/answer`, { method: "POST", headers: json, body: JSON.stringify({ taskId, text: "continue" }) })));
  const finish = async (name: string) => {
    const run = await waitFor(() => live(name), (r) => r.status === "done", `${name} completes`);
    expect(Object.values(run.nodes).every((node) => node.status === "done")).toBe(true);
    return run;
  };
  for (const [name, cap, remaining] of [[names[0]!, 2, 2], [names[1]!, 4, 2]] as const) {
    await setCap(cap);
    await start(name);
    const batch = await waitFor(() => live(name), (r) => questions(r).length === cap, `cap=${cap} reaches its gate`);
    expect(Object.values(batch.nodes).filter((node) => node.status === "running")).toHaveLength(cap);
    expect(Object.values(batch.nodes).filter((node) => node.status === "waiting")).toHaveLength(remaining);
    await release(name, batch);
    await release(name, await waitFor(() => live(name), (r) => questions(r).length === remaining));
    await finish(name);
  }
  const concurrent = names.slice(2);
  await Promise.all(concurrent.map(start));
  const gated = await waitFor(() => Promise.all(concurrent.map(live)), (runs) => runs.every((r) => questions(r).length === 2));
  expect(gated.every((r) => r.status === "running")).toBe(true);
  await Promise.all(concurrent.map((name, i) => release(name, gated[i]!)));
  expect(await Promise.all(concurrent.map(finish))).toHaveLength(6);
});
