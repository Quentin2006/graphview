import { afterEach, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agent, deliveryFixture, edge, graphOf, milestone } from "../testing/delivery.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); vi.unstubAllEnvs(); });

it.each(["stopped", "missing"] as const)("recovers a %s container on engine restart and before every exec/check", async (state) => {
  fixture = deliveryFixture(graphOf([agent("a", "ASK survive?; BASH echo tool; SUBMIT", [], {
    isolation: "container", output: { files: [], summary: true, check: "echo check" },
  })]));
  await fixture.open();
  await fixture.start();
  const ask = await fixture.inbox("a", "question");
  const [name] = [...fixture.podman.containers.keys()];
  const loseContainer = () => {
    if (state === "stopped") fixture.podman.containers.get(name!)!.stopped = true;
    else fixture.podman.containers.delete(name!);
  };
  await fixture.close();
  loseContainer();
  const mark = fixture.podman.calls.length;
  await fixture.open();
  expect(fixture.podman.calls.slice(mark).some((args) => args[0] === (state === "stopped" ? "start" : "run") && args.includes(name!))).toBe(true);
  loseContainer(); // cached handles are not proof that the container still exists or is running.
  expect(await fixture.engine.run.answerQuestion("delivery", "a", ask.taskId!, "continue")).toBe(true);
  const done = await fixture.done();
  expect(done.nodes.a).toMatchObject({ status: "done", conversationId: ask.conversationId, attempt: 1 });
  expect(fixture.podman.execs.map((args) => args.at(-1))).toEqual(["echo tool", "echo check"]);
}, 30_000);

it("keeps the running lane's staged, unstaged and untracked work through reboot and Pause/Run", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "WRITE output.txt|output; ASK wait; ASK confirm preserved; SUBMIT", ["output.txt"], { isolation: "container" })]));
  await fixture.open();
  await fixture.start();
  const parked = await fixture.inbox("a", "question");
  const dir = (await fixture.view()).nodes.a.workspaceDir!;
  writeFileSync(join(dir, "tracked.txt"), "staged");
  fixture.git(["add", "tracked.txt"], dir);
  writeFileSync(join(dir, "tracked.txt"), "unstaged");
  for (let i = 0; i < 68; i++) writeFileSync(join(dir, `local-${i}`), `file ${i}`);
  const status = fixture.git(["status", "--porcelain"], dir);
  const head = fixture.git(["rev-parse", "HEAD"], dir);
  await fixture.close();
  for (const c of fixture.podman.containers.values()) c.stopped = true;
  await fixture.open();
  expect((await fixture.view()).nodes.a.conversationId).toBe(parked.conversationId);
  expect(await fixture.engine.run.pauseRun("delivery")).toEqual({ ok: true });
  await fixture.start();
  const next = await fixture.inbox("a", "question", parked.id);
  expect(next.conversationId).toBe(parked.conversationId);
  expect(fixture.git(["status", "--porcelain"], dir)).toBe(status);
  expect(fixture.git(["rev-parse", "HEAD"], dir)).toBe(head);
  expect(fixture.git(["show", ":tracked.txt"], dir)).toBe("staged");
  expect(readFileSync(join(dir, "tracked.txt"), "utf8")).toBe("unstaged");
  expect(fixture.git(["stash", "list"], dir)).toBe("");
  await fixture.engine.run.answerQuestion("delivery", "a", next.taskId!, "continue");
  expect((await fixture.done()).nodes.a.status).toBe("done");
  expect(fixture.git(["show", `${fixture.branch}:local-67`])).toBe("file 67");
}, 30_000);

it("Start fresh on a running node replaces its conversation, not its commits, and reports a recoverable stash", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "ASK wait; SUBMIT")]));
  await fixture.open();
  await fixture.start();
  const parked = await fixture.inbox("a", "question");
  const dir = (await fixture.view()).nodes.a.workspaceDir!;
  writeFileSync(join(dir, "committed.txt"), "commit");
  fixture.git(["add", "committed.txt"], dir);
  fixture.git(["commit", "-qm", "node created"], dir);
  const head = fixture.git(["rev-parse", "HEAD"], dir);
  writeFileSync(join(dir, "uncommitted.txt"), "unsaved work");
  const retry = await fixture.post("/nodes/a/retry", { fresh: true });
  expect(retry.status).toBe(200);
  const next = await fixture.inbox("a", "question", parked.id);
  expect(next.conversationId).not.toBe(parked.conversationId);
  expect(fixture.git(["rev-parse", "HEAD"], dir)).toBe(head);
  expect(fixture.git(["show", "stash@{0}^3:uncommitted.txt"], dir)).toBe("unsaved work");
  expect((await fixture.view()).notes?.join("\n")).toContain("recoverable stash");
  expect(await fixture.engine.run.answerQuestion("delivery", "a", parked.taskId!, "old")).toBe(false);
  expect(await fixture.engine.run.answerQuestion("delivery", "a", next.taskId!, "new")).toBe(true);
  expect((await fixture.done()).nodes.a.status).toBe("done");
}, 30_000);

it("replays a parked milestone approval after restart without opening a new conversation", async () => {
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]), milestone("m"),
  ], [edge("a", "m")]));
  await fixture.open(); await fixture.start();
  const held = await fixture.inbox("m", "held");
  await fixture.close();
  await fixture.open();
  expect((await fixture.view()).inbox.find((i) => !i.resolved)).toEqual(held);
  expect(await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true)).toBe(true);
  expect((await fixture.done()).nodes.m).toMatchObject({ conversationId: held.conversationId, status: "done" });
  expect(fixture.git(["show", "main:a.txt"])).toBe("A");
});
