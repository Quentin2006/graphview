// Rich chat items (reasoning, tool kinds, diffs), queued steering messages and the node messages route.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "./app.ts";
import { writeArchitect } from "./architect.ts";
import { createEngine, type Engine } from "./engine/engine.ts";
import { runSettings } from "./engine/settings.ts";
import { buildItems, diffItems, STEER_PREFIX, type ArchItem, type EntryLike } from "./engine/items.ts";
import { nodeModels } from "./testing/nodemodels.ts";
import type { Graph, GraphNode } from "../shared/types.ts";
import type { LiveRunState } from "../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

// ---- pure: buildItems / diffItems ----------------------------------------------------------

const UUID1 = "11111111-1111-4111-8111-111111111111";
const UUID2 = "22222222-2222-4222-8222-222222222222";
let nextId = 1;
const entry = (kind: string, message: any, data?: unknown): EntryLike => ({ id: nextId++, kind, model: [message], ...(data ? { data } : {}) });
const user = (text: string, data?: unknown) => entry("pi.user", { role: "user", content: text, timestamp: 1 }, data);
const assistant = (content: any[], extra: Record<string, unknown> = {}) =>
  entry("pi.assistant", { role: "assistant", content, stopReason: "stop", timestamp: 1000, ...extra });
const result = (id: string, name: string, text: any, extra: Record<string, unknown> = {}, data?: unknown) =>
  entry("pi.tool_result", {
    role: "toolResult", toolCallId: id, toolName: name, isError: false, timestamp: 2000,
    content: typeof text === "string" ? [{ type: "text", text }] : text, ...extra,
  }, data);
const call = (id: string, name: string, args: unknown) => ({ type: "toolCall", id, name, arguments: args });

const tool = (items: ArchItem[], id: string) => {
  const it = items.find((i) => i.id === `t${id}`);
  if (!it || it.kind !== "tool") throw new Error(`no tool item ${id}`);
  return it;
};

describe("buildItems: reasoning and tool items", () => {
  const transcript = (): EntryLike[] => [
    user("do it"),
    assistant([
      { type: "thinking", thinking: "let me think" },
      { type: "text", text: "First I look." },
      call("c1", "read", { path: "src/a.ts" }),
      call("c2", "bash", { command: "npm test\necho more" }),
      call("c3", "edit", { path: "src/a.ts", edits: [{ oldText: "a\nb\nc\n", newText: "a\nB\nc\nd\n" }] }),
      call("c4", "write", { path: "src/new.ts", content: "x\ny\n" }),
      call("c5", "bash", { command: "exit 3" }),
      { type: "thinking", thinking: "", redacted: true },
    ], { timestamp: 1000, durationMs: 500 }),
    result("c1", "read", "1\ta\n2\tb", { timestamp: 1600 }),
    result("c2", "bash", "all green", { timestamp: 2500, durationMs: 900 }),
    result("c3", "edit", "edited", { timestamp: 2600 }),
    result("c4", "write", "wrote", { timestamp: 2700 }),
    result("c5", "bash", "boom\n\n<harness>\nCommand exited with code 3\n</harness>", { isError: true, timestamp: 2800 },
      { diagnostics: [{ severity: "error", code: "exit_code", message: "Command exited with code 3" }] }),
  ];

  it("places reasoning in order with text and tool calls and fills the tool kinds", () => {
    const items = buildItems(transcript(), undefined);
    expect(items.map((i) => i.kind)).toEqual(["user", "reasoning", "ai", "tool", "tool", "tool", "tool", "tool", "reasoning"]);
    expect(items[1]).toMatchObject({ kind: "reasoning", text: "let me think", status: "done" });
    expect(items[8]).toMatchObject({ kind: "reasoning", text: "", status: "done" });

    expect(tool(items, "c1")).toMatchObject({ tool: "read", path: "src/a.ts", status: "done", output: "1\ta\n2\tb", durationMs: 100 });
    expect(tool(items, "c2")).toMatchObject({ tool: "shell", command: "npm test\necho more", output: "all green", exitCode: 0, durationMs: 900, status: "done" });
    const edit = tool(items, "c3");
    expect(edit).toMatchObject({ tool: "edit", path: "src/a.ts", status: "done" });
    expect(edit.diff).toMatchObject({ path: "src/a.ts", added: 2, removed: 1 });
    expect(edit.diff!.lines).toEqual([" a", "-b", "+B", " c", "+d"]);
    const write = tool(items, "c4");
    expect(write).toMatchObject({ tool: "write", path: "src/new.ts" });
    expect(write.diff).toEqual({ path: "src/new.ts", added: 2, removed: 0, lines: ["+x", "+y"] });
  });

  it("a failing shell tool is an error with exit code and without the harness block", () => {
    const failed = tool(buildItems(transcript(), undefined), "c5");
    expect(failed).toMatchObject({ tool: "shell", status: "error", exitCode: 3, command: "exit 3" });
    expect(failed.output).toBe("boom");
    expect(failed.diff).toBeUndefined();
  });

  it("a failed edit drops its diff (nothing changed)", () => {
    const items = buildItems([
      assistant([call("e1", "edit", { path: "p", edits: [{ oldText: "a", newText: "b" }] })]),
      result("e1", "edit", "could not find the text", { isError: true }),
    ], undefined);
    expect(tool(items, "e1")).toMatchObject({ status: "error", tool: "edit" });
    expect(tool(items, "e1").diff).toBeUndefined();
  });

  it("derives tool kinds from the tool name", () => {
    const names: Array<[string, string]> = [
      ["bash", "shell"], ["edit", "edit"], ["write", "write"], ["read", "read"], ["search", "search"], ["list_files", "list"],
      ["propose_graph", "propose"], ["ask_user", "ask"], ["submit_output", "submit"], ["whatever", "other"],
    ];
    const items = buildItems(names.map(([n], i) => assistant([call(`k${i}`, n, {})])), undefined);
    names.forEach(([, kind], i) => expect(tool(items, `k${i}`).tool).toBe(kind));
  });

  it("summarizes Architect commands and shows only non-default timeouts", () => {
    const items = buildItems([assistant([
      call("cmd1", "run_command", { command: "pwd\r\nls" }),
      call("cmd2", "run_command", { command: "pwd", timeout: 600 }),
      call("cmd3", "run_command", { command: `${"x".repeat(110)}\nignored`, timeout: 42 }),
    ])], undefined);
    expect(tool(items, "cmd1")).toMatchObject({ tool: "shell", summary: "run_command pwd", command: "pwd\r\nls" });
    expect(tool(items, "cmd2").summary).toBe("run_command pwd");
    expect(tool(items, "cmd3").summary).toBe(`run_command ${"x".repeat(99)}… (timeout 42s)`);
  });

  it("caps reasoning, shell output (keeps the TAIL), command and diff size", () => {
    const long = "x".repeat(5000);
    const out = "head-marker\n" + "y".repeat(20_000) + "\ntail-marker";
    const bigWrite = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
    const items = buildItems([
      assistant([
        { type: "thinking", thinking: long },
        call("b1", "bash", { command: "z".repeat(10_000) }),
        call("b2", "write", { path: "big.txt", content: bigWrite }),
      ]),
      result("b1", "bash", out),
      result("b2", "write", "ok"),
    ], undefined);
    const r = items.find((i) => i.kind === "reasoning");
    expect(r?.kind === "reasoning" && r.text.length).toBeLessThanOrEqual(runSettings().reasoningChars);
    const sh = tool(items, "b1");
    expect(sh.output!.length).toBeLessThanOrEqual(runSettings().toolOutputChars);
    expect(sh.output).toContain("tail-marker");
    expect(sh.output).not.toContain("head-marker");
    expect(sh.command!.length).toBeLessThanOrEqual(2000);
    const w = tool(items, "b2");
    expect(w.diff!.added).toBe(1000);
    expect(w.diff!.lines.length).toBeLessThanOrEqual(400);
    expect(w.diff!.truncated).toBe(true);
    expect(JSON.stringify(items).length).toBeLessThan(40_000);
  });

  it("never puts image data into items", () => {
    const b64 = "QUJD".repeat(50_000);
    const items = buildItems([
      assistant([call("i1", "read", { path: "shot.png" })]),
      result("i1", "read", [{ type: "image", data: b64, mimeType: "image/png" }]),
    ], undefined);
    const t = tool(items, "i1");
    expect(t.status).toBe("done");
    expect(t.result).toMatch(/^\[image image\/png, \d+ KB\]$/);
    expect(JSON.stringify(items)).not.toContain("QUJD");
  });

  it("shows the live answer's thinking as a running reasoning item", () => {
    const live = { run: { id: 1 }, generation: { message: { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] } } };
    const items = buildItems([user("hi")], live);
    expect(items.at(-1)).toMatchObject({ kind: "reasoning", text: "hmm", status: "running" });
  });

  it("strips the steering prefix and the [Graphview] note prefix for display", () => {
    const items = buildItems([
      user(`${STEER_PREFIX}use tabs`),
      entry("app.note", { role: "user", content: "[Graphview] a note", timestamp: 1 }),
    ], undefined);
    expect(items[0]).toMatchObject({ kind: "user", text: "use tabs" });
    expect(items[1]).toMatchObject({ kind: "sys", text: "a note" });
  });
});

describe("buildItems: queued messages", () => {
  const inboxOf = (...q: Array<{ id: number; token: string; text: string; mode?: string }>) => ({
    items: q.map((m) => ({ id: m.id, mode: m.mode ?? "followUp", content: m.text, entry: { kind: "app.user", data: { q: m.token } } })),
  });

  it("queued inbox messages come after the current work, in order, and flip to normal (same id) when consumed", () => {
    const base = [user("first"), assistant([{ type: "text", text: "working" }])];
    const live = { run: { id: 1 } };
    const queued = buildItems(base, live, inboxOf({ id: 10, token: UUID1, text: "second" }, { id: 11, token: UUID2, text: "third" }));
    expect(queued).toHaveLength(4);
    expect(queued.slice(2)).toEqual([
      { id: `u${UUID1}`, kind: "user", text: "second", queued: true },
      { id: `u${UUID2}`, kind: "user", text: "third", queued: true },
    ]);
    // The first queued message is placed as an entry: same id, no flag, and its place is still before "third".
    const consumed = [...base, entry("app.user", { role: "user", content: "second", timestamp: 3 }, { q: UUID1 })];
    const after = buildItems(consumed, live, inboxOf({ id: 11, token: UUID2, text: "third" }));
    expect(after.slice(2)).toEqual([
      { id: `u${UUID1}`, kind: "user", text: "second" },
      { id: `u${UUID2}`, kind: "user", text: "third", queued: true },
    ]);
    const done = buildItems([...consumed, entry("app.user", { role: "user", content: "third", timestamp: 4 }, { q: UUID2 })], live, { items: [] });
    expect(done.filter((i) => i.kind === "user").every((i) => !(i as any).queued)).toBe(true);
  });

  it("ignores notes and entry writes in the inbox, and does not duplicate a message that is in both", () => {
    const inbox = { items: [
      { id: 1, mode: "followUp", content: "[Graphview] note", entry: { kind: "app.note" } },
      { id: 2, mode: "write", entry: { kind: "x" } },
      { id: 3, mode: "steer", content: `${STEER_PREFIX}hey`, entry: { kind: "app.user", data: { q: UUID1 } } },
    ] };
    const items = buildItems([], { run: { id: 1 } }, inbox as any);
    expect(items).toEqual([{ id: `u${UUID1}`, kind: "user", text: "hey", queued: true }]);
    const both = buildItems([entry("app.user", { role: "user", content: `${STEER_PREFIX}hey`, timestamp: 1 }, { q: UUID1 })], { run: { id: 1 } }, inbox as any);
    expect(both.filter((i) => i.id === `u${UUID1}`)).toHaveLength(1);
    expect((both[0] as any).queued).toBeUndefined();
  });
});

describe("diffItems", () => {
  const events = (a: ArchItem[], b: ArchItem[]) => diffItems(a, b);

  it("a running tool becoming done is exactly one item event", () => {
    const running = buildItems([assistant([call("c1", "bash", { command: "ls" })])], undefined);
    const done = buildItems([assistant([call("c1", "bash", { command: "ls" })]), result("c1", "bash", "out")], undefined);
    const ev = events(running, done);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "item", item: { id: "tc1", status: "done", exitCode: 0 } });
  });

  it("nothing changed means no events; new items append; text growth is a delta", () => {
    const a: ArchItem[] = [{ id: "e1", kind: "user", text: "hi" }, { id: "live", kind: "ai", text: "he" }];
    expect(events(a, a)).toEqual([]);
    expect(events(a, [a[0]!, { id: "live", kind: "ai", text: "hello" }])).toEqual([{ type: "delta", id: "live", text: "llo" }]);
    expect(events(a, [...a, { id: "r", kind: "reasoning", text: "", status: "running" }])).toEqual([
      { type: "item", item: { id: "r", kind: "reasoning", text: "", status: "running" } },
    ]);
  });

  it("a queued message that is consumed is one item event, and a message queued last is one append", () => {
    const q: ArchItem = { id: "uq", kind: "user", text: "later", queued: true };
    const work: ArchItem = { id: "tc1", kind: "tool", name: "bash", summary: "bash ls", status: "running", tool: "shell" };
    expect(events([work], [work, q])).toEqual([{ type: "item", item: q }]);
    const flipped = { id: "uq", kind: "user", text: "later" } as ArchItem;
    expect(events([work, q], [work, flipped])).toEqual([{ type: "item", item: flipped }]);
  });

  it("restores the order when new work lands in front of a queued message", () => {
    const q: ArchItem = { id: "uq", kind: "user", text: "later", queued: true };
    const t1: ArchItem = { id: "t1", kind: "tool", name: "bash", summary: "s", status: "done", tool: "shell" };
    const t2: ArchItem = { id: "t2", kind: "tool", name: "bash", summary: "s", status: "running", tool: "shell" };
    // The client appends unknown ids at the end: apply the events to a client list and compare.
    const client = [t1, q].map((i) => i.id);
    for (const e of events([t1, q], [t1, t2, q])) {
      if (e.type === "remove") client.splice(client.indexOf(e.id), 1);
      else if (e.type === "item" && !client.includes(e.item.id)) client.push(e.item.id);
    }
    expect(client).toEqual(["t1", "t2", "uq"]);
  });
});

// ---- integration: node steering route ----------------------------------------------------------

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-chat-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
});

const node = (id: string, directive: string, outputs: string[], inputs: string[] = []): GraphNode => ({
  id, title: id.toUpperCase(), prompt: `DIRECTIVE: ${directive}`, input: { files: inputs }, output: { files: outputs, summary: true },
});
const json = async (path: string, init?: RequestInit) => {
  const res = await app!.request(path, init);
  return { status: res.status, body: (await res.json()) as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name: string) => (await json(`/api/graphs/${name}`)).body.live as LiveRunState | null;

async function setupNodes(graph: Graph) {
  const { models, model } = nodeModels();
  dir = mkdtempSync(join(tmpdir(), "graphview-chat-"));
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tiny", version: "1.0.0" }));
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${model.provider}/${model.modelId}` }, null, 2) + "\n");
  engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
}

const nodeItems = async (name: string, id: string) => {
  const cid = await engine!.run.nodeConversation(name, id);
  return (await engine!.items(cid!)).items;
};

describe("POST /graphs/:name/nodes/:node/messages", () => {
  it("accepts a message for a running node (queued, then normal, prefix stripped); 409 for every other state", async () => {
    await setupNodes({
      name: "g", goal: "steer", version: 1,  nodes: [
        node("run", "BASH sleep 5; WRITE src/run.ts|x; SUBMIT", ["src/run.ts"]),
        node("done", "WRITE src/done.ts|x; SUBMIT", ["src/done.ts"]),
        node("fail", "BASH exit 3", ["src/fail.ts"]),
        node("ask", "ASK why?; WRITE src/ask.ts|x; SUBMIT", ["src/ask.ts"]),
        node("wait", "WRITE src/wait.ts|x; SUBMIT", ["src/wait.ts"], ["src/run.ts"]),
      ], edges: [{ from: "run", to: "wait", label: "src/run.ts" }],
    });
    const url = (n: string) => `/api/graphs/g/nodes/${n}/messages`;
    // Before the run: nothing is running.
    expect((await post(url("run"), { text: "early" })).status).toBe(409);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const live = await until("run/done/fail/ask settled", async () => {
      const v = await view("g");
      const s = (n: string) => v?.nodes[n]?.status;
      return v && s("run") === "running" && s("done") === "done" && s("ask") === "running" && s("fail") === "needs-user" && v.inbox.some((i) => i.kind === "question" && !i.resolved) ? v : null;
    }, 60_000);
    expect(live.nodes.wait?.status).not.toBe("running");

    // validation
    expect((await post(url("run"), {})).status).toBe(400);
    expect((await post(url("run"), { text: "   " })).status).toBe(400);
    expect((await post(url("nope"), { text: "hi" })).status).toBe(404);
    // not running
    for (const n of ["done", "fail", "wait"]) {
      const r = await post(url(n), { text: "hi" });
      expect([n, r.status, r.body.errors?.[0]]).toEqual([n, 409, "node is not running"]);
    }
    // an open question: the answer route applies
    const q = await post(url("ask"), { text: "hi" });
    expect(q.status).toBe(409);
    expect(q.body.errors[0]).toMatch(/question/);

    // the failing node's shell tool carries its exit code
    const failItems = await nodeItems("g", "fail");
    expect(failItems.find((i) => i.kind === "tool" && i.tool === "shell")).toMatchObject({ command: "exit 3", status: "error", exitCode: 3 });

    // accepted while running
    const sent = await post(url("run"), { text: "please use tabs" });
    expect(sent).toEqual({ status: 200, body: { ok: true } });
    const queued = (await nodeItems("g", "run")).find((i) => i.kind === "user" && i.text === "please use tabs");
    expect(queued).toMatchObject({ kind: "user", text: "please use tabs", queued: true });
    const consumed = await until("steering message consumed", async () => {
      const it = (await nodeItems("g", "run")).find((i) => i.kind === "user" && i.text === "please use tabs");
      return it && !(it as any).queued ? it : null;
    }, 30_000);
    expect(consumed.id).toBe(queued!.id); // same id: the client updates the item in place
    expect(JSON.stringify(await nodeItems("g", "run"))).not.toContain(STEER_PREFIX.trim());

    // the node still finishes through submit_output, exactly once, and the dependent node then runs
    const finished = await until("run node done", async () => {
      const v = await view("g");
      return v?.nodes.run?.status === "done" ? v : null;
    }, 60_000);
    expect(finished.nodes.run?.status).toBe("done");
    expect(existsSync(join(dir, "src/run.ts"))).toBe(true);
    // a message after completion is refused and changes nothing
    const late = await post(url("run"), { text: "too late" });
    expect([late.status, late.body.errors?.[0]]).toEqual([409, "node is not running"]);
    await sleep(500);
    expect((await view("g"))?.nodes.run?.status).toBe("done");
    expect((await nodeItems("g", "run")).some((i) => i.kind === "user" && i.text === "too late")).toBe(false);
  }, 180_000);

  it("D4: a diff comment on a finished node reopens it and lands in its conversation as the continuation note", async () => {
    await setupNodes({
      name: "g", goal: "diff comment", version: 1, nodes: [
        node("w", "WRITE src/w.ts|one; SUBMIT", ["src/w.ts"]),
      ], edges: [],
    });
    const url = (n: string) => `/api/graphs/g/nodes/${n}/diff-comments`;
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await until("w done", async () => {
      const v = await view("g");
      return v?.nodes.w?.status === "done" ? v : null;
    }, 60_000);
    expect(done.nodes.w?.attempt).toBe(1);

    const res = await post(url("w"), { file: "src/w.ts", text: "please rename this export", lineStart: 1, lineEnd: 1, hunk: "@@ -1,1 +1,1 @@\n+one" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, node: "w", delivered: "continued" });

    // The node is reopened (a new attempt) and the formatted comment reaches its conversation.
    await until("w reopened with the comment delivered", async () => {
      const v = await view("g");
      if (!v || (v.nodes.w?.attempt ?? 0) < 2) return null;
      const items = await nodeItems("g", "w");
      const hit = items.find((i) => i.kind === "user" && ((i as { text?: string }).text ?? "").includes("Diff comment on src/w.ts:1")) as { text: string } | undefined;
      return hit && hit.text.includes("please rename this export") && hit.text.includes("@@ -1,1 +1,1 @@") ? true : null;
    }, 90_000);
  }, 180_000);

  it("mode=interrupt kills the in-flight sleep, delivers the steer at once, spends no attempt; invalid mode 400; held gate refused", async () => {
    await setupNodes({
      name: "g", goal: "steer interrupt", version: 1, nodes: [
        node("int", "BASH sleep 5 && touch src/slept.txt; WRITE src/int.ts|x; SUBMIT", ["src/int.ts"]),
        node("hold", "BASH rm -rf src/holdtarget; WRITE src/hold.ts|x; SUBMIT", ["src/hold.ts"]),
      ], edges: [],
    });
    mkdirSync(join(dir, "src"), { recursive: true });
    const url = (n: string) => `/api/graphs/g/nodes/${n}/messages`;
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    // Both nodes reach their bash tool; hold parks on its held gate, int is inside the sleep.
    await until("int sleeping in bash, hold gated", async () => {
      const v = await view("g");
      const held = v?.inbox.find((i) => i.node === "hold" && i.kind === "held" && !i.resolved);
      if (!v || v.nodes.int?.status !== "running" || !held) return null;
      const shell = (await nodeItems("g", "int")).find((i) => i.kind === "tool" && i.tool === "shell");
      return (shell as { command?: string } | undefined)?.command?.includes("sleep 5") ? v : null;
    }, 60_000);
    const bashSeenAt = Date.now();

    // An open held gate refuses interrupt (allow/deny it instead); a bogus mode is a 400.
    const gated = await post(url("hold"), { text: "interrupt you", mode: "interrupt" });
    expect(gated.status).toBe(409);
    expect(gated.body.errors[0]).toMatch(/held/);
    const bad = await post(url("int"), { text: "hi", mode: "bogus" });
    expect(bad.status).toBe(400);
    expect(bad.body.errors[0]).toMatch(/mode/);

    const attempt = (await view("g"))?.nodes.int?.attempt;
    expect(attempt).toBe(1);
    const t0 = Date.now();
    const sent = await post(url("int"), { text: "stop sleeping and finish", mode: "interrupt" });
    expect(sent).toEqual({ status: 200, body: { ok: true } });
    const consumed = await until("interrupt steer consumed", async () => {
      const it = (await nodeItems("g", "int")).find((i) => i.kind === "user" && i.text === "stop sleeping and finish");
      return it && !(it as any).queued ? it : null;
    }, 30_000);
    // Consumed and done well before the 5s sleep would have elapsed on its own.
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(consumed.id).toBeDefined();
    const finished = await until("int done", async () => {
      const v = await view("g");
      return v?.nodes.int?.status === "done" ? v : null;
    }, 60_000);
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(finished.nodes.int?.attempt).toBe(attempt); // the abort spent no attempt
    expect(finished.nodes.int?.failure).toBeUndefined();
    expect(finished.inbox.some((i) => i.node === "int" && i.kind === "failed")).toBe(false);
    expect(existsSync(join(dir, "src/int.ts"))).toBe(true);
    // The sleep actually died: past its original deadline the chained touch still never ran.
    expect(existsSync(join(dir, "src/slept.txt"))).toBe(false);
    const waitMs = bashSeenAt + 6500 - Date.now();
    if (waitMs > 0) await sleep(waitMs);
    expect(existsSync(join(dir, "src/slept.txt"))).toBe(false);

    // A late interrupt after completion is refused and resurrects nothing.
    const late = await post(url("int"), { text: "too late", mode: "interrupt" });
    expect([late.status, late.body.errors?.[0]]).toEqual([409, "node is not running"]);

    // Release the held gate so the graph finishes cleanly.
    const heldItem = (await view("g"))?.inbox.find((i) => i.node === "hold" && i.kind === "held" && !i.resolved);
    expect(heldItem).toBeDefined();
    expect((await post("/api/graphs/g/nodes/hold/held", { taskId: heldItem!.taskId, allow: true })).status).toBe(200);
    await until("hold done", async () => (await view("g"))?.nodes.hold?.status === "done" ? true : null);
  }, 180_000);

  it("a queued steer survives a restart mid-flight: the node is healed and completes with it consumed", async () => {
    await setupNodes({
      name: "g", goal: "steer crash window", version: 1, nodes: [
        node("int", "BASH sleep 3 && touch src/slept.txt; WRITE src/int.ts|x; SUBMIT", ["src/int.ts"]),
      ], edges: [],
    });
    mkdirSync(join(dir, "src"), { recursive: true });
    const url = (n: string) => `/api/graphs/g/nodes/${n}/messages`;
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("int sleeping in bash", async () => {
      if ((await engine!.run.nodeConversation("g", "int")) === null) return null;
      const shell = (await nodeItems("g", "int")).find((i) => i.kind === "tool" && i.tool === "shell");
      return (shell as { command?: string } | undefined)?.command?.includes("sleep 3") ? true : null;
    }, 60_000);
    // Queue the steer, then "crash" (close the engine) before the sleep ends: no live run survives,
    // the node record stays running+submitted with the steer kept — the interrupt crash window.
    expect((await post(url("int"), { text: "finish after restart" })).status).toBe(200);
    expect((await nodeItems("g", "int")).some((i) => i.kind === "user" && i.text === "finish after restart" && (i as any).queued)).toBe(true);
    const attempt = (await view("g"))?.nodes.int?.attempt;
    await engine!.close();
    const { models, model } = nodeModels();
    engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: model });
    const finished = await until("int done after restart", async () => {
      const v = await view("g");
      return v?.nodes.int?.status === "done" ? v : null;
    }, 90_000);
    expect(finished.nodes.int?.attempt).toBe(attempt);
    const item = (await nodeItems("g", "int")).find((i) => i.kind === "user" && i.text === "finish after restart");
    expect(item).toBeDefined();
    expect((item as any).queued).toBeUndefined();
    expect(existsSync(join(dir, "src/int.ts"))).toBe(true);
  }, 180_000);

  it("queued steers survive a pause (abort) and are delivered on resume", async () => {
    await setupNodes({
      name: "g", goal: "steer pause", version: 1, nodes: [
        node("run", "BASH sleep 5 && touch src/slept.txt; WRITE src/run.ts|x; SUBMIT", ["src/run.ts"]),
      ], edges: [],
    });
    mkdirSync(join(dir, "src"), { recursive: true });
    const url = (n: string) => `/api/graphs/g/nodes/${n}/messages`;
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("run sleeping in bash", async () => {
      if ((await engine!.run.nodeConversation("g", "run")) === null) return null;
      const shell = (await nodeItems("g", "run")).find((i) => i.kind === "tool" && i.tool === "shell");
      return (shell as { command?: string } | undefined)?.command?.includes("sleep 5") ? true : null;
    }, 60_000);
    // Queue two steers behind the sleep, then pause: the abort must not withdraw them.
    for (const text of ["first kept steer", "second kept steer"])
      expect((await post(url("run"), { text })).status).toBe(200);
    const steers = () => nodeItems("g", "run").then((items) => items.filter((i) => i.kind === "user"));
    expect((await steers()).filter((i) => (i as any).queued).map((i) => (i as any).text))
      .toEqual(["first kept steer", "second kept steer"]);

    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    expect((await post("/api/graphs/g/run")).status).toBe(200);

    const finished = await until("run done after resume", async () => {
      const v = await view("g");
      return v?.nodes.run?.status === "done" ? v : null;
    }, 90_000);
    expect(finished.nodes.run?.status).toBe("done");
    expect(existsSync(join(dir, "src/run.ts"))).toBe(true);
    // Both pre-pause steers were delivered (consumed, no longer queued) after the resume.
    await until("both kept steers consumed", async () => {
      const users = await steers();
      return ["first kept steer", "second kept steer"].every((t) => {
        const item = users.find((i) => (i as any).text === t);
        return item !== undefined && !(item as any).queued;
      }) ? true : null;
    }, 60_000);
  }, 180_000);

  it("a fake engine without sendNodeMessage answers 409", async () => {
    const fake: any = { run: {}, items: async () => ({ items: [], busy: false }) };
    dir = mkdtempSync(join(tmpdir(), "graphview-chat-"));
    mkdirSync(join(dir, ".graph"), { recursive: true });
    const a = createApp({ projectDir: dir, engine: fake, defaultModel: { provider: "faux", modelId: "m" } });
    const res = await a.request("/api/graphs/g/nodes/n/messages", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hi" }),
    });
    expect(res.status).toBe(409);
  });
});

// ---- integration: Architect follow-up while busy ---------------------------------------------

describe("Architect: a message sent while busy", () => {
  it("shows as queued behind the current work, then turns normal with the same id", async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    faux.appendResponses(Array.from({ length: 20 }, () => (async () => {
      const n = ++calls;
      if (n === 1) await gate;
      return fauxAssistantMessage(`answer ${n}`);
    }) as any));
    const m = faux.getModel();
    const model = { provider: m.provider, modelId: m.id };
    dir = mkdtempSync(join(tmpdir(), "graphview-chat-"));
    mkdirSync(join(dir, ".graph"), { recursive: true });
    engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    const cid = await engine.createArchitect({ graphName: "g", model });

    const streamed: any[] = [];
    const stop = await engine.watch(cid, (e) => streamed.push(e));
    try {
      await engine.sendMessage(cid, "first");
      await until("busy", async () => (await engine!.items(cid)).busy);
      await engine.sendMessage(cid, "second");
      const during = (await engine.items(cid)).items.filter((i) => i.kind === "user");
      expect(during.map((i) => [i.kind === "user" && i.text, (i as any).queued])).toEqual([["first", undefined], ["second", true]]);
      const secondId = during[1]!.id;
      await until("queued item streamed", () => streamed.some((e) => e.type === "item" && e.item.id === secondId && e.item.queued === true));

      release();
      const final = await until("both answers", async () => {
        const r = await engine!.items(cid);
        return !r.busy && r.items.filter((i) => i.kind === "ai").length === 2 ? r.items : null;
      });
      const users = final.filter((i) => i.kind === "user");
      expect(users.map((i) => [i.id, (i as any).queued])).toEqual([[during[0]!.id, undefined], [secondId, undefined]]);
      expect(final.map((i) => i.kind === "ai" ? i.text : i.kind)).toEqual(["user", "answer 1", "user", "answer 2"]);
      // the stream flipped the same id to a normal item
      const flips = streamed.filter((e) => e.type === "item" && e.item.id === secondId);
      expect(flips.at(-1).item.queued).toBeUndefined();
    } finally {
      await stop();
    }
  }, 60_000);

  it("mode=interrupt kills the in-flight sleep tool, delivers the steer at once; idle degrades to a normal send", async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("run_command", { command: "sleep 4 && touch slept.txt; echo slept-done" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("after interrupt"),
      fauxAssistantMessage("idle answer"),
    ]);
    const m = faux.getModel();
    const model = { provider: m.provider, modelId: m.id };
    dir = mkdtempSync(join(tmpdir(), "graphview-chat-"));
    mkdirSync(join(dir, ".graph"), { recursive: true });
    engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    const cid = await engine.createArchitect({ graphName: "g", model });

    await engine.sendMessage(cid, "first");
    const toolSeenAt = await until("run_command sleeping", async () => {
      const shell = (await engine!.items(cid)).items.find((i) => i.kind === "tool" && i.name === "run_command");
      return (shell as { command?: string; status?: string } | undefined)?.status === "running"
        && (shell as { command?: string } | undefined)?.command?.includes("sleep 4") ? Date.now() : null;
    });

    const t0 = Date.now();
    expect(await engine.sendMessage(cid, "second stop", undefined, "interrupt")).toEqual({ ok: true });
    const consumed = await until("interrupt steer consumed", async () => {
      const it = (await engine!.items(cid)).items.find((i) => i.kind === "user" && i.text === "second stop");
      return it && !(it as any).queued ? it : null;
    });
    expect(consumed).toBeDefined();
    // Consumed well before the 4s sleep would have elapsed on its own.
    expect(Date.now() - t0).toBeLessThan(3500);
    await until("answer after interrupt, then idle", async () => {
      const r = await engine!.items(cid);
      return !r.busy && r.items.some((i) => i.kind === "ai" && i.text === "after interrupt") ? r.items : null;
    });
    // The sleep actually died: past its original deadline the chained touch still never ran.
    const waitMs = toolSeenAt + 4600 - Date.now();
    if (waitMs > 0) await sleep(waitMs);
    expect(existsSync(join(dir, "slept.txt"))).toBe(false);

    // Idle: interrupt degrades to a normal send, no abort needed.
    expect(await engine.sendMessage(cid, "third idle", undefined, "interrupt")).toEqual({ ok: true });
    const final = await until("idle answer", async () => {
      const r = await engine!.items(cid);
      return !r.busy && r.items.some((i) => i.kind === "ai" && i.text === "idle answer") ? r.items : null;
    });
    expect(final.filter((i) => i.kind === "user").map((i) => [i.kind === "user" && i.text, (i as any).queued]))
      .toEqual([["first", undefined], ["second stop", undefined], ["third idle", undefined]]);
  }, 60_000);

  it("the messages route rejects a bogus mode without sending, and accepts mode=interrupt (idle)", async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage("route idle answer")]);
    const m = faux.getModel();
    const model = { provider: m.provider, modelId: m.id };
    dir = mkdtempSync(join(tmpdir(), "graphview-chat-"));
    mkdirSync(join(dir, ".graph"), { recursive: true });
    engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    const cid = await engine.createArchitect({ graphName: "g", model });
    await writeArchitect(dir, "g", { conversationId: cid, goal: "g", model: `${model.provider}/${model.modelId}` });
    app = createApp({ projectDir: dir, engine, defaultModel: model });

    const bad = await post("/api/graphs/g/architect/messages", { text: "hi", mode: "bogus" });
    expect(bad.status).toBe(400);
    expect(bad.body.errors[0]).toMatch(/mode/);
    expect((await engine.items(cid)).items.filter((i) => i.kind === "user")).toEqual([]);

    const ok = await post("/api/graphs/g/architect/messages", { text: "hello interrupt idle", mode: "interrupt" });
    expect(ok).toEqual({ status: 200, body: { ok: true } });
    await until("route answer", async () => {
      const r = await engine!.items(cid);
      return !r.busy && r.items.some((i) => i.kind === "ai" && i.text === "route idle answer") ? r.items : null;
    });
  }, 60_000);
});
