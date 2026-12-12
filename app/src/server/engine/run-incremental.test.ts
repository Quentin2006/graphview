// B12 PR2: selective re-run keeps downstream results as restore candidates and reuses an
// unchanged result at dispatch instead of starting a conversation.
import { afterEach, expect, it } from "vitest";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { agent, deliveryFixture, edge, graphOf, until } from "../testing/delivery.ts";
import { directiveModels } from "./directive-model.ts";
import { resetRunSettings, setRunSettings } from "./settings.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => {
  resetRunSettings();
  await fixture?.dispose();
});

const container = (id: string, directive: string, files: string[]) =>
  agent(id, directive, files, { isolation: "container" });

const chain = () => graphOf([
  container("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
  container("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
  container("c", "WRITE c.txt|C; SUBMIT", ["c.txt"]),
], [edge("a", "b"), edge("b", "c")]);

const editPrompt = (node: string, prompt: string) => {
  const path = join(fixture.repo, ".graph", "delivery", "graph.json");
  const graph = JSON.parse(readFileSync(path, "utf8"));
  const edited = { ...graph, nodes: graph.nodes.map((n: { id: string }) => n.id === node ? { ...n, prompt } : n) };
  writeFileSync(path, JSON.stringify(edited, null, 2));
};

it("re-run from b reuses c when b's output is unchanged", async () => {
  setRunSettings({ incrementalRerun: true, parallelCap: 2, maxAttempts: 5 });
  const built = directiveModels();
  fixture = deliveryFixture(chain(), built as never);
  await fixture.open();
  await fixture.start();
  const first = await fixture.done();
  expect(first.nodes.c).toMatchObject({ status: "done" });

  const res = await fixture.post("/nodes/b/run-from-here", {});
  expect(res.status).toBe(200);
  await until("re-run to start", async () => (await fixture.view()).status === "running" ? true : undefined);
  const again = await fixture.done();
  // b really re-ran in a new conversation; c was restored, not run.
  expect(again.nodes.b.conversationId).not.toBe(first.nodes.b.conversationId);
  expect(again.nodes.c).toMatchObject({ status: "done", cached: true });
  expect(again.nodes.c.conversationId).toBe(first.nodes.c.conversationId);
  expect(again.nodes.a.conversationId).toBe(first.nodes.a.conversationId);
}, 60_000);

it("re-run from b runs c again when b writes a different byte", async () => {
  setRunSettings({ incrementalRerun: true, parallelCap: 2, maxAttempts: 5 });
  const built = directiveModels();
  fixture = deliveryFixture(chain(), built as never);
  await fixture.open();
  await fixture.start();
  const first = await fixture.done();
  editPrompt("b", "DIRECTIVE: WRITE b.txt|B2; SUBMIT");

  expect((await fixture.post("/nodes/b/run-from-here", {})).status).toBe(200);
  await until("re-run to start", async () => (await fixture.view()).status === "running" ? true : undefined);
  const again = await fixture.done();
  expect(again.nodes.c.cached).toBeUndefined();
  expect(again.nodes.c.conversationId).not.toBe(first.nodes.c.conversationId);
}, 60_000);

it("with the setting off, run-from-here behaves exactly as before", async () => {
  setRunSettings({ incrementalRerun: false, parallelCap: 2, maxAttempts: 5 });
  const built = directiveModels();
  fixture = deliveryFixture(chain(), built as never);
  await fixture.open();
  await fixture.start();
  const first = await fixture.done();

  expect((await fixture.post("/nodes/b/run-from-here", {})).status).toBe(200);
  await until("re-run to start", async () => (await fixture.view()).status === "running" ? true : undefined);
  const again = await fixture.done();
  expect(again.nodes.c.cached).toBeUndefined();
  expect(again.nodes.c.conversationId).not.toBe(first.nodes.c.conversationId);
}, 60_000);

it("Retry on a done node keeps its downstream as a restore candidate", async () => {
  setRunSettings({ incrementalRerun: true, parallelCap: 2, maxAttempts: 5 });
  fixture = deliveryFixture(chain());
  await fixture.open();
  await fixture.start();
  const first = await fixture.done();
  expect((await fixture.engine.run.retryNode("delivery", "b", { fresh: true })).ok).toBe(true);
  await until("retry to start", async () => (await fixture.view()).status === "running" ? true : undefined);
  const again = await fixture.done();
  expect(again.nodes.c).toMatchObject({ status: "done", cached: true });
  expect(again.nodes.c.conversationId).toBe(first.nodes.c.conversationId);
}, 60_000);

it("syncGraph marks a changed spec stale without restarting it, and Run invalidates it", async () => {
  setRunSettings({ incrementalRerun: true, parallelCap: 2, maxAttempts: 5 });
  fixture = deliveryFixture(chain());
  await fixture.open();
  await fixture.start();
  const first = await fixture.done();
  editPrompt("b", "DIRECTIVE: WRITE b.txt|B2; SUBMIT");

  const synced = await fixture.engine.run.syncGraph("delivery");
  expect(synced.stale).toContain("b");
  const marked = await fixture.view();
  expect(marked.nodes.b).toMatchObject({ status: "done" });
  expect(marked.nodes.b.staleReasons).toContain("spec-changed");

  expect((await fixture.engine.run.startRun("delivery")).ok).toBe(true);
  await until("run to start", async () => (await fixture.view()).status === "running" ? true : undefined);
  const again = await fixture.done();
  expect(again.nodes.b.conversationId).not.toBe(first.nodes.b.conversationId);
  expect(again.nodes.c.conversationId).not.toBe(first.nodes.c.conversationId);
}, 60_000);

it("Reset removes the cache pins", async () => {
  setRunSettings({ incrementalRerun: true, parallelCap: 2, maxAttempts: 5 });
  const built = directiveModels();
  fixture = deliveryFixture(chain(), built as never);
  await fixture.open();
  await fixture.start();
  await fixture.done();
  expect(fixture.git(["for-each-ref", "refs/graphview/cache"]).trim()).not.toBe("");

  expect((await fixture.engine.run.resetRun("delivery", true)).ok).toBe(true);
  expect(fixture.git(["for-each-ref", "refs/graphview/cache"]).trim()).toBe("");
}, 60_000);
