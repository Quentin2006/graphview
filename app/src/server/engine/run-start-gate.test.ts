// B9: a node can hold before it starts (step mode or a breakpoint) until the user approves it.
import { afterEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { agent, deliveryFixture, edge, graphOf, until } from "../testing/delivery.ts";
import { FileCredentialStore, writeNotifyWebhookUrl } from "./credentials.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => {
  await fixture?.dispose();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const slowAgent = (id: string, file: string) =>
  agent(id, `WRITE ${file}|${id}; SUBMIT`, [file], { output: { files: [file], summary: true, check: "sleep 1" } });

it("step mode holds each node before it starts until approved", async () => {
  fixture = deliveryFixture(graphOf([slowAgent("a", "a.txt"), agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"])], [edge("a", "b")]));
  await fixture.open();
  await fixture.start();
  await until("a running", async () => (await fixture.view())?.nodes.a?.status === "running");

  // Pause first so the gate is set deterministically before the next start.
  expect((await fixture.post("/run/pause")).status).toBe(200);
  expect((await fixture.post("/run/gate", { stepMode: true })).status).toBe(200);
  expect((await fixture.view())?.stepMode).toBe(true);
  await fixture.start();

  const heldA = await fixture.inbox("a", "held");
  expect(heldA.taskId).toBeNull();
  expect((await fixture.view())?.nodes.a?.status).toBe("held");
  expect((await fixture.post("/nodes/a/retry")).status).toBe(200);

  const heldB = await fixture.inbox("b", "held");
  expect(heldB.taskId).toBeNull();
  expect((await fixture.post("/nodes/b/retry")).status).toBe(200);

  expect((await fixture.done()).status).toBe("done");
}, 60_000);

it("a breakpoint holds only that node", async () => {
  fixture = deliveryFixture(graphOf([slowAgent("a", "a.txt"), agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"])], [edge("a", "b")]));
  await fixture.open();
  await fixture.start();
  expect((await fixture.post("/run/gate", { breakpoints: ["b"] })).status).toBe(200);

  const heldB = await fixture.inbox("b", "held");
  expect(heldB.taskId).toBeNull();
  expect((await fixture.view())?.nodes.a?.status).toBe("done");
  // Approving the gate clears the breakpoint and starts the node.
  expect((await fixture.post("/nodes/b/retry")).status).toBe(200);
  expect((await fixture.done()).status).toBe("done");
  expect((await fixture.view())?.breakpoints).toBeUndefined();
}, 60_000);

it("re-adding a breakpoint after the first gate was approved holds the node again with a new card", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])]));
  await fixture.open();
  await fixture.start();
  expect((await fixture.post("/run/gate", { breakpoints: ["a"] })).status).toBe(200);

  const first = await fixture.inbox("a", "held");
  expect(first.taskId).toBeNull();
  expect((await fixture.post("/nodes/a/retry")).status).toBe(200);
  expect((await fixture.done()).status).toBe("done");

  // Re-adding the breakpoint gates the node again on its next start: a fresh open card, not the resolved one.
  expect((await fixture.post("/run/gate", { breakpoints: ["a"] })).status).toBe(200);
  expect((await fixture.post("/nodes/a/retry")).status).toBe(200);
  const again = await fixture.inbox("a", "held");
  expect(again.id).not.toBe(first.id);
  expect((await fixture.view())?.nodes.a?.status).toBe("held");
}, 60_000);

it("a start-gate hold sends a needs-you push", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])]));
  const configDir = join(fixture.root, "config");
  vi.stubEnv("GRAPHVIEW_CONFIG_DIR", configDir);
  const posts: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    posts.push({ url: String(input), init });
    return new Response("ok", { status: 200 });
  }));
  await writeNotifyWebhookUrl(new FileCredentialStore(join(configDir, "credentials.json")), "https://ntf.sh/start-gate");
  await fixture.open();
  await fixture.start();
  expect((await fixture.post("/run/gate", { breakpoints: ["a"] })).status).toBe(200);

  const held = await fixture.inbox("a", "held");
  const pushed = await until("start gate push", async () => posts
    .flatMap((p) => { try { return [JSON.parse(String(p.init?.body))]; } catch { return []; } })
    .find((b) => b.id === held.id));
  expect(pushed).toMatchObject({ event: "needs-you", graph: "delivery", node: "a", itemId: held.id });
  expect(pushed.taskId).toBeUndefined();
}, 60_000);

it("rejects a breakpoint for an unknown node", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "SUBMIT", [])]));
  await fixture.open();
  await fixture.start();
  expect((await fixture.post("/run/gate", { breakpoints: ["nope"] })).status).toBe(409);
}, 60_000);

it("rejects a breakpoint on a subgraph container but accepts its flattened children", async () => {
  const child = { ...graphOf([agent("leaf", "SUBMIT", [])]), name: "child" };
  const sub = agent("sub", "", [], { kind: "subgraph", subgraph: { graph: child, exits: [{ node: "leaf" }] } });
  fixture = deliveryFixture(graphOf([sub]));
  await fixture.open();
  await fixture.start();

  const rejected = await fixture.post("/run/gate", { breakpoints: ["sub"] });
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toMatchObject({ errors: [expect.stringContaining("subgraph container")] });

  // The scheduler visits the expanded child id, so a breakpoint there is valid.
  expect((await fixture.post("/run/gate", { breakpoints: ["sub--leaf"] })).status).toBe(200);
}, 60_000);
