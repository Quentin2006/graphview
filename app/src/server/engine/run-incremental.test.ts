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
  // A fresh attempt must not reuse the discarded attempt's checkpoint: a later failure would rewind
  // to the old attempt's start and discard this attempt's work.
  expect(first.nodes.c.checkpointStartSha).toBeTruthy();
  expect(again.nodes.c.checkpointStartSha).not.toBe(first.nodes.c.checkpointStartSha);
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

it("re-run from b re-merges the join instead of reusing its discarded merge state", async () => {
  setRunSettings({ incrementalRerun: true, parallelCap: 6, maxAttempts: 5 });
  const forkJoin = graphOf([
    container("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
    container("left", "WRITE left.txt|L; SUBMIT", ["left.txt"]),
    container("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
    agent("join", "", [], { kind: "join", join: { mode: "merge-all" }, output: { files: [], summary: true } }),
  ], [
    { from: "up", to: "left", label: "base", fork: true },
    { from: "up", to: "right", label: "base", fork: true },
    edge("left", "join"), edge("right", "join"),
  ]);
  fixture = deliveryFixture(forkJoin, directiveModels() as never);
  await fixture.open();
  await fixture.start();
  const first = await fixture.done();
  expect(first.nodes.join).toMatchObject({ status: "done" });
  expect(first.nodes.join.mergedBranches).toEqual(["left", "right"]);

  editPrompt("left", "DIRECTIVE: WRITE left2.txt|L2; SUBMIT");
  expect((await fixture.post("/nodes/left/run-from-here", {})).status).toBe(200);
  await until("re-run to start", async () => (await fixture.view()).status === "running" ? true : undefined);
  const again = await fixture.done();
  // The join is not restorable: it starts fresh, so its previous merged/branchFiles state must be gone
  // or the new left head is never merged and the summary stays stale.
  expect(again.nodes.join.status).toBe("done");
  expect(again.nodes.join.summary).toContain("left2.txt");
}, 60_000);

it("an unfingerprintable spec does not invalidate a done node", async () => {
  setRunSettings({ incrementalRerun: true, parallelCap: 2, maxAttempts: 5 });
  fixture = deliveryFixture(chain());
  await fixture.open();
  await fixture.start();
  const first = await fixture.done();

  // The node's model no longer resolves: its spec cannot be fingerprinted, which is "unknown", not "changed".
  const path = join(fixture.repo, ".graph", "delivery", "graph.json");
  const graph = JSON.parse(readFileSync(path, "utf8"));
  const edited = { ...graph, nodes: graph.nodes.map((n: { id: string }) => n.id === "b" ? { ...n, model: "nope/does-not-exist" } : n) };
  writeFileSync(path, JSON.stringify(edited, null, 2));
  const synced = await fixture.engine.run.syncGraph("delivery");
  expect(synced.stale).not.toContain("b");
  expect((await fixture.view()).nodes.b.status).toBe("done");

  expect((await fixture.engine.run.startRun("delivery")).ok).toBe(true);
  const again = await fixture.done();
  expect(again.nodes.b).toMatchObject({ status: "done" });
  expect(again.nodes.b.conversationId).toBe(first.nodes.b.conversationId);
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

it("re-run from a does not restore c when a changed two hops up the shared lane", async () => {
  setRunSettings({ incrementalRerun: true, parallelCap: 2, maxAttempts: 5 });
  fixture = deliveryFixture(chain(), directiveModels() as never);
  await fixture.open();
  await fixture.start();
  const first = await fixture.done();
  // a's file changes, b rewrites the identical b.txt: only c's transitive lane input changed.
  editPrompt("a", "DIRECTIVE: WRITE a.txt|A2; SUBMIT");

  expect((await fixture.post("/nodes/a/run-from-here", {})).status).toBe(200);
  await until("re-run to start", async () => (await fixture.view()).status === "running" ? true : undefined);
  const again = await fixture.done();
  expect(again.nodes.b.conversationId).not.toBe(first.nodes.b.conversationId);
  expect(again.nodes.c.cached).toBeUndefined();
  expect(again.nodes.c.conversationId).not.toBe(first.nodes.c.conversationId);
}, 60_000);

it("with the setting off, no cache pins are created", async () => {
  setRunSettings({ incrementalRerun: false, parallelCap: 2, maxAttempts: 5 });
  fixture = deliveryFixture(chain(), directiveModels() as never);
  await fixture.open();
  await fixture.start();
  await fixture.done();
  expect(fixture.git(["for-each-ref", "refs/graphview/cache"]).trim()).toBe("");
}, 60_000);

it("pins left from an earlier run are pruned at the next Run with the setting off", async () => {
  setRunSettings({ incrementalRerun: true, parallelCap: 2, maxAttempts: 5 });
  fixture = deliveryFixture(chain(), directiveModels() as never);
  await fixture.open();
  await fixture.start();
  await fixture.done();
  expect(fixture.git(["for-each-ref", "refs/graphview/cache"]).trim()).not.toBe("");

  setRunSettings({ incrementalRerun: false, parallelCap: 2, maxAttempts: 5 });
  expect((await fixture.engine.run.startRun("delivery")).ok).toBe(true);
  // startRun prunes before the scheduler starts, so leftovers are gone even while it runs again.
  expect(fixture.git(["for-each-ref", "refs/graphview/cache"]).trim()).toBe("");
  await fixture.done();
}, 60_000);
