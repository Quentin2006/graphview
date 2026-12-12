import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness, UsageDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { agent, deliveryFixture, edge, graphOf, milestone, until } from "../testing/delivery.ts";
import { directiveModels } from "./directive-model.ts";
import { RunDoc } from "./run.ts";
import { setRunSettings } from "./settings.ts";
import { systemGitRunner, type GitRunner } from "./gitflow.ts";
import type { CliRunner } from "./podman.ts";
import { mergeReadiness } from "../../shared/readiness.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); vi.unstubAllEnvs(); });

const withReview = (review = milestone("m")) => graphOf([agent("a", "WRITE a.txt|visible diff; SUBMIT", ["a.txt"]), review], [edge("a", "m")]);

/** Install a fake dependency in the host checkout (gitignored, as a real install would be). */
const installPkg = (f: typeof fixture) => {
  mkdirSync(join(f.repo, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(f.repo, "node_modules", "pkg", "index.js"), "module.exports = { value: 'pkg-loaded' };\n");
  writeFileSync(join(f.repo, ".gitignore"), "node_modules\n");
  f.git(["add", ".gitignore"]);
  f.git(["commit", "-qm", "ignore deps"]);
};

/** The next open held gate for node m after `firstId` was decided; throws fast if the run ends instead. */
const parkedAgain = (firstId: string) => until("re-parked gate for edited check", async () => {
  const v = await fixture.view();
  const item = v?.inbox.find((i) => i.kind === "held" && !i.resolved && i.node === "m" && i.id !== firstId);
  if (item) return item;
  if (v && ["done", "attention"].includes(v.status)) throw new Error(`run ended without re-parking: ${JSON.stringify(v.inbox)}`);
  return undefined;
});

/** Rewrite node m's check in graph.json, as edit_graph can while the node is parked. */
const editCheck = (check: string) => {
  const saved = JSON.parse(readFileSync(join(fixture.repo, ".graph", "delivery", "graph.json"), "utf8"));
  saved.nodes.find((n: any) => n.id === "m").output.check = check;
  writeFileSync(join(fixture.repo, ".graph", "delivery", "graph.json"), JSON.stringify(saved));
};

it("shows the full graph diff in its visible review conversation, then waits for Allow", async () => {
  fixture = deliveryFixture(withReview());
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  const run = await fixture.view();
  expect(held.conversationId).toBe(run.nodes.m.conversationId);
  expect(run.nodes.a.status).toBe("done");
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
  const items = (await fixture.engine.items(held.conversationId)).items;
  const first = items.find((i) => i.kind === "user");
  expect(first && "text" in first && first.text).toContain("+visible diff");
  expect(first && "text" in first && first.text).toContain("# Upstream handoffs");
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  expect((await fixture.done()).status).toBe("done");
  expect(fixture.git(["show", "main:a.txt"])).toBe("visible diff");
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(true);
});

it("checks the reviewed tree and re-prompts the milestone before raising at the check limit", async () => {
  setRunSettings({ raiseAfter: 2, mergeNeedsApproval: false });
  const m = milestone("m");
  m.prompt = "DIRECTIVE: VERDICT approve|First review; VERDICT approve|Second review";
  m.output.check = `grep -qx 'visible diff' a.txt && { echo 'checked the candidate'; false; }`;
  fixture = deliveryFixture(withReview(m));
  // No Podman: each host fallback needs its own held-check-host Allow before the host check may run.
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open();
  await fixture.start();
  const first = await fixture.inbox("m", "held");
  expect(first.id).toMatch(/^held-check-host-/);
  await fixture.engine.run.decideHeld("delivery", "m", first.taskId!, true);
  const second = await fixture.inbox("m", "held", first.id);
  await fixture.engine.run.decideHeld("delivery", "m", second.taskId!, true);
  const v = await fixture.done();
  expect(v.nodes.m).toMatchObject({ status: "held", attempt: 1, checkFailures: 2 });
  expect(v.inbox.find((i) => i.kind === "raise")).toMatchObject({ reason: "check-failed", text: expect.stringContaining("checked the candidate") });
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
  const items = (await fixture.engine.items(v.nodes.m.conversationId!)).items;
  expect(items.some((i) => i.kind === "user" && i.text.includes("The output check failed") && i.text.includes("checked the candidate"))).toBe(true);
});

it("raises a changes verdict once and rejects retry or Start fresh against an unchanged diff", async () => {
  fixture = deliveryFixture(withReview(milestone("m", "changes", "C2: Add the missing tests")));
  await fixture.open();
  await fixture.start();
  const raised = await fixture.inbox("m", "raise");
  expect(raised).toMatchObject({ reason: "changes-requested", text: "C2: Add the missing tests" });
  expect((await fixture.done()).nodes.m.status).toBe("held");
  for (const fresh of [false, true, false]) expect((await fixture.post("/nodes/m/retry", { fresh })).status).toBe(409);
  await fixture.close();
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.m.conversationId).toBe(raised.conversationId);
  expect(run.inbox.filter((i) => i.kind === "raise")).toEqual([raised]);
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
});

it("rejects a changes verdict that cites no review contract clause, then accepts a cited one", async () => {
  const m = milestone("m");
  m.prompt = "DIRECTIVE: VERDICT changes|missing citation; VERDICT changes|C2: cite the contract";
  fixture = deliveryFixture(withReview(m));
  await fixture.open();
  await fixture.start();
  const raised = await fixture.inbox("m", "raise");
  expect(raised).toMatchObject({ reason: "changes-requested", text: "C2: cite the contract" });
  const items = (await fixture.engine.items(raised.conversationId)).items;
  expect(items.some((i) => JSON.stringify(i).includes("must cite a review contract clause"))).toBe(true);
});

it("pausing a milestone with a parked approval cannot leave a dead verdict or approval wait", async () => {
  fixture = deliveryFixture(withReview());
  await fixture.open();
  await fixture.start();
  const first = await fixture.inbox("m", "held");
  expect(await fixture.engine.run.pauseRun("delivery")).toEqual({ ok: true });
  expect(await fixture.engine.run.decideHeld("delivery", "m", first.taskId!, true)).toBe(false);
  await fixture.start();
  const second = await fixture.inbox("m", "held", first.id);
  await fixture.engine.run.decideHeld("delivery", "m", second.taskId!, true);
  expect((await fixture.done()).nodes.m.status).toBe("done");
});

it("raises if the base moves while awaiting approval and leaves the checkout untouched", async () => {
  fixture = deliveryFixture(withReview());
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  writeFileSync(join(fixture.repo, "tracked.txt"), "user advanced base");
  fixture.git(["commit", "-qam", "User commit"]);
  const base = fixture.git(["rev-parse", "main"]);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  expect(await fixture.inbox("m", "raise")).toMatchObject({ reason: "base-moved", text: expect.stringContaining("Base main moved ahead") });
  expect(fixture.git(["rev-parse", "main"])).toBe(base);
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
});

it("delivers each stage of a graph at its milestone without an inbox gate when disabled", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]), milestone("m"), agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]), milestone("n"),
  ], [edge("a", "m"), edge("m", "b"), edge("b", "n")]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.status, JSON.stringify(run.inbox)).toBe("done");
  expect(run.inbox).toEqual([]);
  expect(fixture.git(["show", "main:a.txt"])).toBe("A");
  expect(fixture.git(["show", "main:b.txt"])).toBe("B");
  const first = (await fixture.engine.items(run.nodes.n.conversationId!)).items.find((i) => i.kind === "user");
  expect(first && "text" in first && first.text).toContain("+B");
  expect(first && "text" in first && first.text).not.toContain("diff --git a/a.txt");
});

it("waits for unrelated ungated work and reviews it in the same graph diff", async () => {
  const graph = withReview();
  graph.nodes.push(agent("parallel", "ASK ready?; WRITE side.txt|parallel contribution; SUBMIT", ["side.txt"]));
  fixture = deliveryFixture(graph);
  await fixture.open();
  await fixture.start();
  const question = await fixture.inbox("parallel", "question");
  expect((await fixture.view()).nodes.m.status).toBe("waiting");
  await fixture.engine.run.answerQuestion("delivery", "parallel", question.taskId!, "ready");
  const held = await fixture.inbox("m", "held");
  expect((await fixture.view()).graphPr).toMatchObject({ state: "open", backend: "local", head: fixture.branch });
  const user = (await fixture.engine.items(held.conversationId)).items.find((i) => i.kind === "user");
  expect(user && "text" in user && user.text).toContain("+parallel contribution");
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  expect((await fixture.done()).graphPr?.state).toBe("merged");
});

it("re-reviews only after a repaired upstream lane changes the patch", async () => {
  fixture = deliveryFixture(withReview(milestone("m", "changes", "C2: Add the missing tests")));
  await fixture.open(); await fixture.start();
  const first = await fixture.inbox("m", "raise");
  const done = await fixture.done();
  const lane = done.nodes.a.workspaceDir!;
  writeFileSync(join(lane, "test.txt"), "added tests");
  fixture.git(["add", "test.txt"], lane);
  fixture.git(["commit", "-qm", "Add tests"], lane);
  const branch = "refs/heads/gv/delivery/l/a";
  fixture.git(["fetch", lane, `${branch}:${branch}`]);
  expect((await fixture.post("/nodes/m/retry")).status).toBe(200);
  const second = await fixture.inbox("m", "raise", first.id);
  expect(second.conversationId).not.toBe(first.conversationId);
  const items = (await fixture.engine.items(second.conversationId)).items;
  const user = items.find((i) => i.kind === "user");
  expect(user && "text" in user && user.text).toContain("+added tests");

  // Round 2: repair again. The third review is told both prior rounds and escalates to the user.
  writeFileSync(join(lane, "test2.txt"), "more tests");
  fixture.git(["add", "test2.txt"], lane);
  fixture.git(["commit", "-qm", "Add more tests"], lane);
  fixture.git(["fetch", lane, `${branch}:${branch}`]);
  expect((await fixture.post("/nodes/m/retry")).status).toBe(200);
  const third = await fixture.inbox("m", "raise", second.id);
  expect(third.text).toContain("Escalated");
  expect(third.text).toContain("Round 1: C2: Add the missing tests");
  expect(third.text).toContain("Round 2: C2: Add the missing tests");
  expect(third.to).toBe("user");
  const thirdUser = (await fixture.engine.items(third.conversationId)).items.find((i) => i.kind === "user");
  expect(thirdUser && "text" in thirdUser && thirdUser.text).toContain("# Prior review rounds");
  expect(thirdUser && "text" in thirdUser && thirdUser.text).toContain("Round 2: C2: Add the missing tests");
});

it("resolves a milestone-parent merge conflict in a parked resolver worktree, then reviews", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  const m = milestone("m");
  m.prompt = "DIRECTIVE: WRITE same.txt|RESOLVED; SUBMIT; VERDICT approve|Resolved and reviewed";
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE same.txt|from-a; SUBMIT", ["same.txt"]),
    agent("b", "WRITE same.txt|from-b; SUBMIT", ["same.txt"]),
    m,
  ], [edge("a", "m"), edge("b", "m")]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(fixture.git(["show", "gv/delivery/main:same.txt"])).toBe("RESOLVED");
  expect(fixture.git(["show", "main:same.txt"])).toBe("RESOLVED");
  const items = (await fixture.engine.items(run.nodes.m.conversationId!)).items;
  const userTexts = items.filter((i) => i.kind === "user").map((i) => ("text" in i ? i.text : ""));
  expect(userTexts.some((t) => t.includes("+RESOLVED"))).toBe(true);
});

it("drops the resolver worktree when a retry lands during its parking merge", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(conflictGraph(""));
  let raced = false;
  const gitRunner: GitRunner = async (args, cwd, env, opts) => {
    if (!raced && args[0] === "merge" && cwd.includes("milestone-resolver-")) {
      raced = true;
      expect(await fixture.engine.run.retryNode("delivery", "m", { fresh: true })).toEqual({ ok: true });
    }
    return systemGitRunner(args, cwd, env, opts);
  };
  await fixture.open({ gitRunner });
  await fixture.start();
  const run = await fixture.done();
  expect(raced).toBe(true);
  expect(run.nodes.m.status).toBe("done");
  // The superseded park must not leave its worktree behind (it was never recorded on the node).
  expect(readdirSync(fixture.dataDir).filter((n) => n.startsWith("milestone-resolver-"))).toEqual([]);
});

it("drops the resolver worktree when a retry lands just after the parking commit", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(conflictGraph("", "ASK park; WRITE same.txt|RESOLVED; SUBMIT; VERDICT approve|Resolved"));
  await fixture.open();
  await fixture.start();
  await fixture.inbox("m", "question"); // the resolver is parked and its conversation is live
  const parked = (await fixture.view()).nodes.m.workspaceDir!;
  expect(parked).toContain("milestone-resolver-");
  expect((await fixture.post("/nodes/m/retry", { fresh: true })).status).toBe(200);
  // The retry clears the record and removes the worktree it superseded.
  expect((await fixture.view()).nodes.m.workspaceDir).not.toBe(parked);
  expect(existsSync(parked)).toBe(false);
}, 30_000);

it("keeps a live parked resolver and reaps an orphan resolver dir on the startup sweep", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(conflictGraph("", "ASK park; WRITE same.txt|RESOLVED; SUBMIT; VERDICT approve|Resolved"));
  await fixture.open();
  await fixture.start();
  await fixture.inbox("m", "question");
  const live = (await fixture.view()).nodes.m.workspaceDir!;
  await fixture.close();
  // An orphan from a crash between clearing the record and removing the worktree.
  const orphan = mkdtempSync(join(fixture.dataDir, "milestone-resolver-"));
  mkdirSync(join(orphan, "tree"));
  await fixture.open();
  expect(existsSync(live)).toBe(true);
  expect(existsSync(orphan)).toBe(false);
}, 30_000);

it("keeps every resolver dir when a graph's state cannot be read (fail closed)", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "SUBMIT")]));
  await fixture.open();
  await fixture.close();
  const kept = mkdtempSync(join(fixture.dataDir, "milestone-resolver-"));
  // An unreadable graph.json throws inside that graph's reconcile: nothing may be reaped after it.
  mkdirSync(join(fixture.repo, ".graph", "broken"), { recursive: true });
  writeFileSync(join(fixture.repo, ".graph", "broken", "graph.json"), "{ not json");
  await fixture.open();
  expect(existsSync(kept)).toBe(true);
}, 30_000);

it("runs the milestone check in an ephemeral networkless container, not on the host", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  const m = milestone("m");
  m.output.check = "echo checked-in-container";
  fixture = deliveryFixture(withReview(m));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(fixture.git(["show", "main:a.txt"])).toBe("visible diff");
  const exec = fixture.podman.execs.find((e) => e.includes("echo checked-in-container"));
  expect(exec).toBeTruthy();
  expect(exec![0]).toMatch(/^gv-check-/);
  const runCall = fixture.podman.calls.find((c) => c[0] === "run" && c.includes(exec![0]))!;
  expect(runCall).toContain("--network=none");
  expect(runCall.join(" ")).toContain("graphview.check=1");
  expect(runCall).not.toContain("-p");
  const mount = runCall[runCall.indexOf("-v") + 1]!;
  expect(mount).toMatch(/^(\/.+):\1:rw$/);
  expect(mount).toContain("milestone-check-");
  expect(fixture.podman.calls).toContainEqual(["rm", "-f", exec![0]]);
});

it("seeds the milestone check worktree with host node_modules, mounted read-only into the container", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  const m = milestone("m");
  m.output.check = "node -e \"require('pkg')\"";
  fixture = deliveryFixture(withReview(m));
  installPkg(fixture);
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  const exec = fixture.podman.execs.find((e) => e.join(" ").includes("require('pkg')"))!;
  const runCall = fixture.podman.calls.find((c) => c[0] === "run" && c.includes(exec[0]))!;
  const deps = join(fixture.repo, "node_modules");
  expect(runCall.join(" ")).toContain(`-v ${deps}:${deps}:ro`);
});

it("runs a dependency-using milestone check on the host fallback with seeded node_modules", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  const m = milestone("m");
  m.output.check = "node -e \"if (require('pkg').value !== 'pkg-loaded') process.exit(1)\"";
  fixture = deliveryFixture(withReview(m));
  installPkg(fixture);
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  expect(held.id).toMatch(/^held-check-host-/);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(fixture.git(["show", "main:a.txt"])).toBe("visible diff");
});

it("seeds dependencies at the canonical project path when PROJECT_DIR is a symlink", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  const m = milestone("m");
  // The worktree's node_modules link must name the path the container mounts (the real one).
  m.output.check = `test "$(readlink node_modules)" = "$GV_EXPECT_DEPS" && node -e "require('pkg')"`;
  fixture = deliveryFixture(withReview(m));
  installPkg(fixture);
  vi.stubEnv("GV_EXPECT_DEPS", realpathSync(join(fixture.repo, "node_modules")));
  const alias = join(fixture.root, "repo-alias");
  symlinkSync(fixture.repo, alias, "dir");
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open({ projectDir: alias });
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
});

it("runs the milestone check on the host only after Allow when no check container is available", async () => {
  setRunSettings({ raiseAfter: 1, mergeNeedsApproval: false });
  const m = milestone("m");
  m.output.check = "echo host-marker; false";
  fixture = deliveryFixture(withReview(m));
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  expect(held.id).toMatch(/^held-check-host-/);
  expect(held.reason).toMatch(/container unavailable/);
  // Parked at the gate: the host check has not run, so nothing has failed or raised yet.
  expect((await fixture.view())?.inbox.some((i) => i.kind === "raise")).toBe(false);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m).toMatchObject({ status: "held", checkFailures: 1 });
  expect(run.inbox.find((i) => i.kind === "raise")).toMatchObject({
    reason: "check-failed", text: expect.stringContaining("host-marker"),
  });
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
});

it("a risky-check Allow does not count for the host fallback: the fallback parks on its own gate", async () => {
  setRunSettings({ raiseAfter: 1, mergeNeedsApproval: false });
  const m = milestone("m");
  // rm -rf is a HOLD pattern, so the risky-check gate parks first; the echo proves the host run after the fallback Allow.
  m.output.check = "rm -rf scratch; echo host-fallback-ran";
  fixture = deliveryFixture(withReview(m));
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open();
  await fixture.start();
  const risky = await fixture.inbox("m", "held");
  expect(risky.id).toMatch(/^held-check-\d+-[0-9a-f]+$/);
  expect(risky.reason).toBe("risky check command");
  await fixture.engine.run.decideHeld("delivery", "m", risky.taskId!, true);
  // Container unavailable: the host fallback must park on its OWN gate, not reuse the Allow above.
  const fallback = await fixture.inbox("m", "held", risky.id);
  expect(fallback.id).toMatch(/^held-check-host-\d+-[0-9a-f]+$/);
  expect(fallback.reason).toMatch(/container unavailable/);
  // Parked at the fallback gate: the host check has not run yet (no failure raised).
  expect((await fixture.view())?.inbox.some((i) => i.kind === "raise")).toBe(false);
  await fixture.engine.run.decideHeld("delivery", "m", fallback.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(fixture.git(["show", "main:a.txt"])).toBe("visible diff");
});

it("re-parks a risky check whose command changed while its gate was open, instead of reusing the Allow", async () => {
  setRunSettings({ raiseAfter: 1, mergeNeedsApproval: false });
  const m = milestone("m");
  m.output.check = "rm -rf scratch; echo check-c1";
  fixture = deliveryFixture(withReview(m));
  await fixture.open();
  await fixture.start();
  const first = await fixture.inbox("m", "held");
  expect(first.text).toBe("rm -rf scratch; echo check-c1");
  editCheck("rm -rf scratch; echo check-c2");
  await fixture.engine.run.decideHeld("delivery", "m", first.taskId!, true);
  // The C1 Allow must not carry over: the edited command parks on its own gate, unrun.
  const second = await parkedAgain(first.id);
  expect(second.text).toBe("rm -rf scratch; echo check-c2");
  expect(fixture.podman.execs.some((e) => e.join(" ").includes("check-c2"))).toBe(false);
  await fixture.engine.run.decideHeld("delivery", "m", second.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(fixture.podman.execs.some((e) => e.join(" ").includes("echo check-c2"))).toBe(true);
  expect(fixture.podman.execs.some((e) => e.join(" ").includes("echo check-c1"))).toBe(false);
});

it("re-parks the milestone host fallback when the check changed after its gate opened", async () => {
  setRunSettings({ raiseAfter: 1, mergeNeedsApproval: false });
  const m = milestone("m");
  m.output.check = "echo host-c1; false";
  fixture = deliveryFixture(withReview(m));
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open();
  await fixture.start();
  const first = await fixture.inbox("m", "held");
  expect(first.text).toBe("echo host-c1; false");
  editCheck("echo host-c2; false");
  await fixture.engine.run.decideHeld("delivery", "m", first.taskId!, true);
  const second = await parkedAgain(first.id);
  expect(second.text).toBe("echo host-c2; false");
  await fixture.engine.run.decideHeld("delivery", "m", second.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m).toMatchObject({ status: "held", checkFailures: 1 });
  const raise = run.inbox.find((i) => i.kind === "raise");
  expect(raise).toMatchObject({ reason: "check-failed", text: expect.stringContaining("host-c2") });
  expect(raise!.text).not.toContain("host-c1");
});

it("fails the milestone check without running it on the host when the fallback is denied", async () => {
  setRunSettings({ raiseAfter: 1, mergeNeedsApproval: false });
  const m = milestone("m");
  m.output.check = "echo should-not-run";
  fixture = deliveryFixture(withReview(m));
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  expect(held.id).toMatch(/^held-check-host-/);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, false);
  const run = await fixture.done();
  expect(run.nodes.m).toMatchObject({ status: "held", checkFailures: 1 });
  expect(run.inbox.find((i) => i.kind === "raise")).toMatchObject({
    reason: "check-failed", text: expect.stringContaining("user denied running it on the host"),
  });
  // The check would have passed on the host; the milestone completing would prove it ran.
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
});

const conflictGraph = (check: string, plan = "WRITE same.txt|RESOLVED; SUBMIT; VERDICT approve|Resolved and reviewed") => {
  const m = milestone("m");
  m.prompt = `DIRECTIVE: ${plan}`;
  m.output.check = check;
  return graphOf([
    agent("a", "WRITE same.txt|from-a; SUBMIT", ["same.txt"]),
    agent("b", "WRITE same.txt|from-b; SUBMIT", ["same.txt"]),
    m,
  ], [edge("a", "m"), edge("b", "m")]);
};

it("runs the milestone-resolver check in an ephemeral container over the resolver dir, not on the host", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(conflictGraph("echo resolver-checked"));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(fixture.git(["show", "main:same.txt"])).toBe("RESOLVED");
  const execs = fixture.podman.execs.filter((e) => e.includes("echo resolver-checked"));
  expect(execs.length).toBeGreaterThan(0);
  expect(execs.every((e) => e[0]!.startsWith("gv-check-"))).toBe(true);
  const resolverRun = fixture.podman.calls.find((c) => c[0] === "run" && c.some((a) => a.includes("milestone-resolver-")))!;
  expect(resolverRun).toBeTruthy();
  expect(resolverRun).toContain("--network=none");
  expect(fixture.podman.calls).toContainEqual(["rm", "-f", execs[0]![0]]);
});

it("runs the resolver check on the host in the resolver dir only after the held-check-host Allow when no container is available", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(conflictGraph("grep -qx RESOLVED same.txt && echo resolver-host-ran"));
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open();
  await fixture.start();
  const first = await fixture.inbox("m", "held");
  expect(first.id).toMatch(/^held-check-host-/);
  expect(first.reason).toMatch(/container unavailable/);
  await fixture.engine.run.decideHeld("delivery", "m", first.taskId!, true);
  // The review-phase check is container-unavailable too: its own held-check-host Allow.
  const second = await fixture.inbox("m", "held", first.id);
  expect(second.id).toMatch(/^held-check-host-/);
  await fixture.engine.run.decideHeld("delivery", "m", second.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(fixture.git(["show", "main:same.txt"])).toBe("RESOLVED");
  // The check only reads (echo to stdout): nothing check-written rides along in the merge commit.
  expect(() => fixture.git(["show", "main:resolver-check-ran.txt"])).toThrow();
  expect(fixture.podman.execs.some((e) => e.join(" ").includes("resolver-host-ran"))).toBe(false);
});

it("never publishes the seeded node_modules symlink when the resolver check waits for the held-check-host Allow", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(conflictGraph("grep -qx RESOLVED same.txt && node -e \"require('pkg')\""));
  installPkg(fixture);
  // Match the real root .gitignore (`node_modules/`): the trailing slash does not match a symlink,
  // so a surviving seed is exactly what `git add -A` would publish.
  writeFileSync(join(fixture.repo, ".gitignore"), "node_modules/\n");
  fixture.git(["commit", "-qam", "ignore deps as a directory"]);
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open();
  await fixture.start();
  const first = await fixture.inbox("m", "held");
  expect(first.id).toMatch(/^held-check-host-/);
  await fixture.engine.run.decideHeld("delivery", "m", first.taskId!, true);
  // The resolver committed and reparked for review: the gate wait must not leave the seed behind.
  const second = await fixture.inbox("m", "held", first.id);
  expect(() => fixture.git(["show", "gv/delivery/main:node_modules"])).toThrow();
  await fixture.engine.run.decideHeld("delivery", "m", second.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(fixture.git(["show", "main:same.txt"])).toBe("RESOLVED");
  expect(() => fixture.git(["show", "main:node_modules"])).toThrow();
});

it("fails the resolver submit without running its check on the host when the container-unavailable fallback is denied", async () => {
  setRunSettings({ raiseAfter: 1, mergeNeedsApproval: false });
  fixture = deliveryFixture(conflictGraph("echo should-not-run > resolver-check-ran.txt"));
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  expect(held.id).toMatch(/^held-check-host-/);
  expect(held.reason).toMatch(/container unavailable/);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, false);
  const run = await fixture.done();
  expect(run.nodes.m).toMatchObject({ status: "held", checkFailures: 1 });
  expect(run.inbox.find((i) => i.kind === "raise")).toMatchObject({
    reason: "check-failed", text: expect.stringContaining("user denied running it on the host"),
  });
  // The resolved merge was never published and the host check never ran.
  expect(fixture.git(["show", "gv/delivery/main:same.txt"])).not.toBe("RESOLVED");
  expect(() => fixture.git(["show", "gv/delivery/main:resolver-check-ran.txt"])).toThrow();
});

it("refuses a resolver submit whose check wrote files outside the conflicted set", async () => {
  setRunSettings({ raiseAfter: 1, mergeNeedsApproval: false });
  fixture = deliveryFixture(conflictGraph("echo extra > extra-check.txt && grep -qx RESOLVED same.txt"));
  // Host fallback (no Podman): the fake container runner never executes the check, so this path is
  // the one that can actually write into the resolver dir.
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  expect(held.reason).toMatch(/container unavailable/);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m).toMatchObject({ status: "held", checkFailures: 1 });
  expect(run.inbox.find((i) => i.kind === "raise")).toMatchObject({
    reason: "check-failed",
    text: expect.stringContaining("outside the conflicted set (same.txt): extra-check.txt"),
  });
  // The check's file was not committed with the merge, and the merge was not published.
  expect(fixture.git(["show", "gv/delivery/main:same.txt"])).not.toBe("RESOLVED");
  expect(() => fixture.git(["show", "gv/delivery/main:extra-check.txt"])).toThrow();
});

const checkedAgent = (plan: string) => agent("a", plan, ["a.txt"], {
  output: { files: ["a.txt"], summary: true, check: "grep -qx good a.txt" },
});

it("re-prompts normally when a failed check follow-up actually edits files", async () => {
  setRunSettings({ raiseAfter: 10, mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    checkedAgent("WRITE a.txt|bad; SUBMIT; WRITE a.txt|bad-again; SUBMIT; WRITE a.txt|good; SUBMIT"),
  ]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.status).toBe("done");
  expect(run.nodes.a).toMatchObject({ status: "done", checkFailures: 2 });
  expect(run.nodes.a.noProgressChecks ?? 0).toBe(0);
  expect(run.inbox.filter((i) => i.kind === "raise" && !i.resolved)).toEqual([]);
  const users = (await fixture.engine.items(run.nodes.a.conversationId!)).items
    .filter((i) => i.kind === "user").map((i) => String((i as any).text ?? ""));
  expect(users.some((t) => t.includes("made no file changes"))).toBe(false);
});

it("escalates after two consecutive check failures with no file changes", async () => {
  setRunSettings({ raiseAfter: 10, mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    checkedAgent("WRITE a.txt|bad; SUBMIT; SUBMIT; SUBMIT"),
  ]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a).toMatchObject({ status: "held", checkFailures: 3, noProgressChecks: 2 });
  expect(run.nodes.a.lastCheckFailSha).toBeTruthy();
  expect(run.inbox.find((i) => i.kind === "raise")).toMatchObject({
    reason: "check-failed", text: expect.stringContaining("No progress"),
  });
  const users = (await fixture.engine.items(run.nodes.a.conversationId!)).items
    .filter((i) => i.kind === "user").map((i) => String((i as any).text ?? ""));
  expect(users.some((t) => t.includes("made no file changes"))).toBe(true);
});

it("resets the no-progress breaker after a fresh retry starts a new attempt", async () => {
  setRunSettings({ raiseAfter: 10, mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    checkedAgent("WRITE a.txt|bad; SUBMIT; SUBMIT; SUBMIT; WRITE a.txt|good; SUBMIT"),
  ]));
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("a", "raise");
  expect(held.reason).toBe("check-failed");
  // Give the new attempt a plan that succeeds on its second try (the old plan would loop again).
  fixture.graph.nodes[0].prompt = "DIRECTIVE: WRITE a.txt|bad; SUBMIT; SUBMIT; WRITE a.txt|good; SUBMIT";
  const saved = JSON.parse(readFileSync(join(fixture.repo, ".graph", "delivery", "graph.json"), "utf8"));
  saved.nodes[0].prompt = fixture.graph.nodes[0].prompt;
  writeFileSync(join(fixture.repo, ".graph", "delivery", "graph.json"), JSON.stringify(saved));
  expect((await fixture.post("/nodes/a/retry", { fresh: true })).status).toBe(200);
  // New attempt, fresh conversation: the plan replays — first submit records a fresh marker
  // (no raise), the next no-edit submit is only the first no-progress strike, then the
  // edited submit passes. Without the reset the first post-retry failure would re-raise.
  const run = await fixture.done();
  expect(run.status).toBe("done");
  expect(run.nodes.a.status).toBe("done");
  expect(run.nodes.a.noProgressChecks ?? 0).toBe(0);
  expect(run.inbox.filter((i) => i.kind === "raise" && !i.resolved)).toEqual([]);
});

it("does not hang or follow non-regular untracked entries when fingerprinting", async () => {
  setRunSettings({ raiseAfter: 10, mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    checkedAgent("WRITE a.txt|bad; BASH mkfifo pipe1 && ln -s /dev/zero zero-link && ln -s pipe1 pipe-link; SUBMIT; SUBMIT; SUBMIT"),
  ]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a).toMatchObject({ status: "held", checkFailures: 3, noProgressChecks: 2 });
});

it("never escalates on an unknown digest when git diff fails", async () => {
  setRunSettings({ raiseAfter: 10, mergeNeedsApproval: false });
  const gitRunner: GitRunner = async (args, cwd, env, o) => {
    if (args[0] === "diff" && args.includes("--binary") && args.includes("HEAD"))
      return { ok: false, code: 1, stdout: "", stderr: "injected diff failure" };
    return systemGitRunner(args, cwd, env, o);
  };
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE tracked.txt|bad; SUBMIT; WRITE tracked.txt|bad-again; SUBMIT; WRITE tracked.txt|bad-third; SUBMIT; WRITE tracked.txt|good; SUBMIT", ["tracked.txt"], {
      output: { files: ["tracked.txt"], summary: true, check: "grep -qx good tracked.txt" },
    }),
  ]));
  await fixture.open({ gitRunner });
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a).toMatchObject({ status: "done", checkFailures: 3 });
  expect(run.inbox.filter((i) => i.kind === "raise" && !i.resolved)).toEqual([]);
  const users = (await fixture.engine.items(run.nodes.a.conversationId!)).items
    .filter((i) => i.kind === "user").map((i) => String((i as any).text ?? ""));
  expect(users.some((t) => t.includes("made no file changes"))).toBe(false);
});

it("clears the no-progress counter when the workspace marker is unknown", async () => {
  setRunSettings({ raiseAfter: 10, mergeNeedsApproval: false });
  let treeCalls = 0;
  const gitRunner: GitRunner = async (args, cwd, env, o) => {
    // Fail only the third marker lookup (third failed check): marker becomes null there.
    if (args[0] === "rev-parse" && args.includes("HEAD^{tree}") && ++treeCalls === 3)
      return { ok: false, code: 1, stdout: "", stderr: "injected rev-parse failure" };
    return systemGitRunner(args, cwd, env, o);
  };
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE tracked.txt|bad; SUBMIT; SUBMIT; SUBMIT; SUBMIT; WRITE tracked.txt|good; SUBMIT", ["tracked.txt"], {
      output: { files: ["tracked.txt"], summary: true, check: "grep -qx good tracked.txt" },
    }),
  ]));
  await fixture.open({ gitRunner });
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a).toMatchObject({ status: "done", checkFailures: 4 });
  expect(run.inbox.filter((i) => i.kind === "raise" && !i.resolved)).toEqual([]);
  const users = (await fixture.engine.items(run.nodes.a.conversationId!)).items
    .filter((i) => i.kind === "user").map((i) => String((i as any).text ?? ""));
  // Only the second failure is a genuine no-progress strike; the unknown marker clears
  // the counter, so the fourth failure starts a fresh baseline instead of escalating.
  expect(users.filter((t) => t.includes("made no file changes"))).toHaveLength(1);
});

it("escalates on no progress in a container lane (the production default)", async () => {
  setRunSettings({ raiseAfter: 10, mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE a.txt|bad; SUBMIT; SUBMIT; SUBMIT", ["a.txt"], {
      isolation: "container",
      output: { files: ["a.txt"], summary: true, check: "grep -qx good a.txt" },
    }),
  ]));
  const podmanRunner: CliRunner = async (args, o) => {
    if (args[0] === "exec" && args.join(" ").includes("grep -qx good"))
      return { ok: false, code: 1, stdout: "", stderr: "check failed" };
    return fixture.podman.runner(args, o);
  };
  await fixture.open({ podmanRunner });
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a).toMatchObject({ status: "held", checkFailures: 3, noProgressChecks: 2, isolation: "container" });
  expect(run.inbox.find((i) => i.kind === "raise")).toMatchObject({
    reason: "check-failed", text: expect.stringContaining("No progress"),
  });
}, 30_000);

it("re-parks a resolver whose graph tip moved after parking, instead of publishing against the stale base", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  const m = milestone("m");
  m.prompt = "DIRECTIVE: ASK resolver ready?; WRITE same.txt|RESOLVED; SUBMIT; VERDICT approve|Resolved and reviewed";
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE same.txt|from-a; SUBMIT", ["same.txt"]),
    agent("b", "WRITE same.txt|from-b; SUBMIT", ["same.txt"]),
    m,
  ], [edge("a", "m"), edge("b", "m")]));
  await fixture.open();
  await fixture.start();
  const firstAsk = await fixture.inbox("m", "question");
  // Advance the graph branch tip while the resolver is parked on its base.
  const advanceDir = join(fixture.root, "advance-wt");
  fixture.git(["worktree", "add", "-q", advanceDir, fixture.branch]);
  writeFileSync(join(advanceDir, "same.txt"), "from-elsewhere");
  fixture.git(["add", "same.txt"], advanceDir);
  fixture.git(["commit", "-qm", "graph tip advances"], advanceDir);
  fixture.git(["worktree", "remove", "--force", advanceDir]);
  expect(await fixture.engine.run.answerQuestion("delivery", "m", firstAsk.taskId!, "go")).toBe(true);
  // The stale resolver is discarded and re-parked; answer its fresh ASK the same way.
  const run = await until("milestone done after stale re-park", async () => {
    const v = await fixture.view();
    const q = v.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "m");
    if (q) await fixture.engine.run.answerQuestion("delivery", "m", q.taskId!, "go");
    return v.status === "done" || v.status === "attention" ? v : undefined;
  }, 60_000);
  expect(run.nodes.m.status).toBe("done");
  expect(run.notes?.some((n) => n.includes("stale tip"))).toBe(true);
  expect(fixture.git(["show", "main:same.txt"])).toBe("RESOLVED");
});

it("Finish removes a parked milestone resolver worktree instead of leaking it", async () => {
  fixture = deliveryFixture(parkedResolverGraph());
  const resolverDir = await parkResolver();
  expect(fixture.git(["worktree", "list", "--porcelain"])).toContain(resolverDir);
  // Pause keeps it (it must resume), Finish must not.
  expect((await fixture.post("/run/pause")).status).toBe(200);
  expect(existsSync(join(resolverDir, ".git"))).toBe(true);
  expect((await fixture.post("/finish", { force: true })).status).toBe(200);
  expect(existsSync(join(resolverDir, ".git"))).toBe(false);
  expect(existsSync(dirname(resolverDir))).toBe(false);
  expect(fixture.git(["worktree", "list", "--porcelain"])).not.toContain(resolverDir);
});

/** A milestone whose conflicted merge parks a resolver (it asks, so the run stays parked). */
const parkedResolverGraph = () => {
  setRunSettings({ mergeNeedsApproval: false });
  const m = milestone("m");
  m.prompt = "DIRECTIVE: ASK resolver ready?; WRITE same.txt|RESOLVED; SUBMIT; VERDICT approve|Resolved and reviewed";
  return graphOf([
    agent("a", "WRITE same.txt|from-a; SUBMIT", ["same.txt"]),
    agent("b", "WRITE same.txt|from-b; SUBMIT", ["same.txt"]),
    m,
  ], [edge("a", "m"), edge("b", "m")]);
};
const parkResolver = async () => {
  await fixture.open();
  await fixture.start();
  await until("parked resolver question", async () =>
    (await fixture.view())?.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "m"));
  const dir = (await fixture.view()).nodes.m.workspaceDir!;
  expect(dir).toContain("milestone-resolver-");
  expect(existsSync(join(dir, ".git"))).toBe(true);
  return dir;
};

it("Reset removes a parked milestone resolver worktree", async () => {
  fixture = deliveryFixture(parkedResolverGraph());
  const dir = await parkResolver();
  expect((await fixture.post("/run/pause")).status).toBe(200);
  expect((await fixture.post("/run/reset", { force: true })).status).toBe(200);
  expect(existsSync(dir)).toBe(false);
  expect(fixture.git(["worktree", "list", "--porcelain"])).not.toContain(dir);
});

it("startup sweeps orphaned resolver dirs but keeps a parked one a live run references", async () => {
  fixture = deliveryFixture(parkedResolverGraph());
  const parked = await parkResolver();
  const orphan = join(fixture.dataDir, "milestone-resolver-orphan");
  mkdirSync(join(orphan, "tree"), { recursive: true });
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(orphan, old, old);
  await fixture.post("/run/pause");
  await fixture.close();
  await fixture.open();
  expect(existsSync(orphan)).toBe(false);
  expect(existsSync(join(parked, ".git"))).toBe(true);
});

it("startup sweep fails closed: an unreadable .graph deletes no resolver dir", async () => {
  fixture = deliveryFixture(parkedResolverGraph());
  await parkResolver();
  const orphan = join(fixture.dataDir, "milestone-resolver-orphan");
  mkdirSync(join(orphan, "tree"), { recursive: true });
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(orphan, old, old);
  await fixture.post("/run/pause");
  await fixture.close();
  // Without the graph list every resolver dir looks orphaned: a read error must sweep nothing.
  renameSync(join(fixture.repo, ".graph"), join(fixture.repo, ".graph-real"));
  writeFileSync(join(fixture.repo, ".graph"), "not a directory");
  await fixture.open();
  expect(existsSync(orphan)).toBe(true);
});

it("Forget removes a parked milestone resolver worktree", async () => {
  fixture = deliveryFixture(parkedResolverGraph());
  const dir = await parkResolver();
  await fixture.engine.run.forgetGraph("delivery");
  expect(existsSync(dir)).toBe(false);
  expect(existsSync(dirname(dir))).toBe(false);
  expect(fixture.git(["worktree", "list", "--porcelain"])).not.toContain(dir);
});

it("a loop reset clears a parked resolver's state, folds its usage and removes its worktree", async () => {
  fixture = deliveryFixture(loopResolverGraph());
  mkdirSync(fixture.dataDir, { recursive: true });
  const parentDir = join(fixture.dataDir, "milestone-resolver-seeded");
  const dir = join(parentDir, "tree");
  fixture.git(["worktree", "add", "-q", "--detach", dir, "HEAD"]);
  const conversationId = await seedParkedLoop(dir);
  await fixture.open();
  expect(await fixture.engine.run.retryNode("delivery", "gate")).toEqual({ ok: true });
  expect(existsSync(join(dir, ".git"))).toBe(false);
  expect(existsSync(parentDir)).toBe(false);
  expect(fixture.git(["worktree", "list", "--porcelain"])).not.toContain(dir);
  const run = await fixture.view();
  expect(run.nodes.m.workspaceDir).toBe(fixture.repo);
  expect(run.nodes.m.conversationId).toBeNull();
  expect(conversationId).toBeGreaterThan(0);
  // archived 5 + the conversation's 10: the discarded conversation still counts in graph totals.
  expect(run.nodes.m.usage?.totalTokens).toBe(15);
});

it("a loop reset aborts the parked resolver's conversation before removing its worktree", async () => {
  fixture = deliveryFixture(loopParkedResolverGraph());
  await fixture.open();
  await fixture.start();
  await fixture.inbox("m", "question");
  const parked = await fixture.view();
  const conversationId = parked.nodes.m.conversationId!;
  const dir = parked.nodes.m.workspaceDir!;
  expect(dir).toContain("milestone-resolver-");
  // Not paused: reopening a paused run aborts waiting conversations by itself, which would hide the reset's abort.
  await fixture.close();
  await seedLoopPendingGate();
  await fixture.open();
  expect(await fixture.engine.run.retryNode("delivery", "gate")).toEqual({ ok: true });
  expect(existsSync(join(dir, ".git"))).toBe(false);
  await fixture.close();
  // The parked ask task must be terminal: an un-aborted conversation would leave it waiting.
  const tasks = await storedTasks(conversationId);
  expect(tasks.length).toBeGreaterThan(0);
  expect(tasks.map((t) => t.state.status)).not.toContain("waiting");
});

/** Like parkedResolverGraph, but m feeds a gate that loops back, so a loop reset can reach the resolver. */
const loopParkedResolverGraph = () => {
  setRunSettings({ mergeNeedsApproval: false });
  const m = milestone("m");
  m.prompt = "DIRECTIVE: ASK resolver ready?; WRITE same.txt|RESOLVED; SUBMIT; VERDICT approve|Resolved and reviewed";
  return graphOf([
    agent("a", "WRITE same.txt|from-a; SUBMIT", ["same.txt"]),
    agent("b", "WRITE same.txt|from-b; SUBMIT", ["same.txt"]),
    m,
    {
      id: "gate", title: "Gate", prompt: "Role: gate", kind: "condition", input: { files: [] },
      output: { files: [], summary: true }, condition: { routes: [
        { name: "again", description: "revise" }, { name: "pass", description: "finish" },
      ] },
    },
    agent("publish", "WRITE published.txt|p; SUBMIT", ["published.txt"]),
  ], [edge("a", "m"), edge("b", "m"), edge("m", "gate"),
    { from: "gate", to: "m", label: "", route: "again" },
    { from: "gate", to: "publish", label: "", route: "pass" }]);
};

/** Seed a held gate mid-loop while no engine owns the storage: retrying it resets the loop body. */
async function seedLoopPendingGate(): Promise<void> {
  const { models } = directiveModels();
  const storage = await openNodeSqliteStorage(join(fixture.dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(RunDoc, "delivery", "delivery") as any;
      doc.nodes.gate = { kind: "condition", status: "held", seq: 1, route: "again", routeReason: "revise", loopPending: true, loopPasses: { m: 1 } };
    }, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
}

/** Every stored task of a conversation, read while no engine owns the storage. */
async function storedTasks(conversationId: number): Promise<readonly any[]> {
  const { models } = directiveModels();
  const storage = await openNodeSqliteStorage(join(fixture.dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    return await harness.commit(async (tx) => (await tx.scanTasks({ conversationId: conversationId as never }, 100)).items, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
}

/** A loop whose body is build -> m -> gate, with gate routing back to build. */
const loopResolverGraph = () => graphOf([
  agent("build", "WRITE build.txt|b; SUBMIT", ["build.txt"]),
  milestone("m"),
  {
    id: "gate", title: "Gate", prompt: "Role: gate", kind: "condition", input: { files: [] },
    output: { files: [], summary: true }, condition: { routes: [
      { name: "again", description: "revise" }, { name: "pass", description: "finish" },
    ] },
  },
  agent("publish", "WRITE published.txt|p; SUBMIT", ["published.txt"]),
], [edge("build", "m"), edge("m", "gate"),
  { from: "gate", to: "build", label: "", route: "again" },
  { from: "gate", to: "publish", label: "", route: "pass" }]);

/** Seed a paused run whose gate raised loop-exhausted and whose loop body holds a parked resolver,
 *  while no engine owns the storage. Retrying the gate resets the loop. Returns the resolver conversation. */
async function seedParkedLoop(dir: string): Promise<number> {
  const { models } = directiveModels();
  const storage = await openNodeSqliteStorage(join(fixture.dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    return await harness.commit(async (tx) => {
      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const usage = await tx.doc(UsageDoc, conversation.id);
      usage.models = { "faux/model": { input: 3, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const doc = await tx.doc(RunDoc, "delivery", "delivery") as any;
      doc.status = "paused";
      doc.nodes = {
        build: { status: "done", seq: 1 },
        m: {
          kind: "milestone", status: "waiting", seq: 1, conversationId: conversation.id, workspaceDir: dir,
          usageArchived: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5, costTotal: 0, byModel: {}, known: true },
          milestoneResolver: { dir, parentDir: dirname(dir), files: ["same.txt"], head: "HEAD", target: "main" },
        },
        gate: { kind: "condition", status: "held", seq: 1, route: "again", routeReason: "revise", loopPending: true, loopPasses: { build: 1 } },
      };
      return conversation.id as number;
    }, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
}

/** Seed an unresolved inbox finding for `node` before the engine owns the run storage. */
async function seedUnresolvedFinding(nodeId: string): Promise<void> {
  mkdirSync(fixture.dataDir, { recursive: true });
  const { models } = directiveModels();
  const storage = await openNodeSqliteStorage(join(fixture.dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(RunDoc, "delivery", "delivery") as any;
      doc.inbox = [{ id: "seed-finding", kind: "question", node: nodeId, conversationId: 0, taskId: null,
        text: "seeded unresolved finding", resolved: false }];
    }, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
}

/** Seed one node's run record (and optionally run-doc fields) before the engine owns the storage. */
async function seedRunDoc(mutate: (doc: any) => void): Promise<void> {
  mkdirSync(fixture.dataDir, { recursive: true });
  const { models } = directiveModels();
  const storage = await openNodeSqliteStorage(join(fixture.dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(RunDoc, "delivery", "delivery") as any;
      mutate(doc);
    }, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
}

it("blocks a milestone merge while an upstream node is unverified, and logs the override", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(withReview());
  await seedUnresolvedFinding("a");
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  expect(held.reason).toBe("merge readiness");
  expect(held.text).toContain("Merge blocked");
  expect(held.text).toContain("- a:");
  // Not merged yet: the graph branch holds a.txt, the checkout does not.
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(run.readinessOverrides).toHaveLength(1);
  expect(run.readinessOverrides![0]).toMatchObject({ node: "m", reason: "user override at the merge gate" });
  expect(fixture.git(["show", "main:a.txt"])).toBe("visible diff");
}, 30_000);

it("keeps the milestone merge blocked when the user denies the readiness override", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(withReview());
  await seedUnresolvedFinding("a");
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, false);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("held");
  expect(run.readinessOverrides ?? []).toEqual([]);
  expect(run.inbox.find((i) => i.kind === "raise")).toMatchObject({ reason: "merge-denied" });
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
}, 30_000);

it("runs the graph-level verify suite on the combined result before the merge", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture({ ...withReview(), verify: ["echo verify-ran"] });
  await fixture.open();
  await fixture.start();
  expect((await fixture.done()).nodes.m.status).toBe("done");
  expect(fixture.podman.execs.some((e) => e.join(" ").includes("echo verify-ran"))).toBe(true);
  expect(fixture.git(["show", "main:a.txt"])).toBe("visible diff");
}, 30_000);

it("does not block the merge on an upstream node skipped by an untaken route", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE a.txt|visible diff; SUBMIT", ["a.txt"]),
    agent("b", "WRITE b.txt|other diff; SUBMIT", ["b.txt"]),
    milestone("m"),
  ], [edge("a", "m"), edge("b", "m")]));
  await seedRunDoc((doc) => { doc.nodes = { a: { status: "skipped", summary: "skipped: upstream route was not taken" } }; });
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(run.readinessOverrides ?? []).toEqual([]);
  expect(run.inbox.some((i) => i.reason === "merge readiness")).toBe(false);
}, 30_000);

it("blocks the merge on an upstream node the user skipped", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE a.txt|visible diff; SUBMIT", ["a.txt"]),
    agent("b", "WRITE b.txt|other diff; SUBMIT", ["b.txt"]),
    milestone("m"),
  ], [edge("a", "m"), edge("b", "m")]));
  await seedRunDoc((doc) => { doc.nodes = { a: { status: "skipped", summary: "skipped: user skipped this node" } }; });
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  expect(held.reason).toBe("merge readiness");
  expect(held.text).toContain("skipped by the user");
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(run.readinessOverrides).toHaveLength(1);
}, 30_000);

it("does not apply a readiness override recorded for a different blocked set", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(withReview());
  await seedUnresolvedFinding("a");
  await seedRunDoc((doc) => {
    doc.readinessOverrides = [{ node: "m", fingerprint: "stale-other-blocked-set", at: "2026-01-01T00:00:00.000Z", reason: "old override" }];
  });
  await fixture.open();
  await fixture.start();
  // The stale override must not silently cover this blocked set: the merge parks again.
  const held = await fixture.inbox("m", "held");
  expect(held.reason).toBe("merge readiness");
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  // Recording the new override prunes the stale one for this milestone.
  expect(run.readinessOverrides).toHaveLength(1);
  expect(run.readinessOverrides![0]!.fingerprint).not.toBe("stale-other-blocked-set");
}, 30_000);

it("merges past a resolved fork join upstream with no readiness gate or override", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    agent("root", "SUBMIT"),
    agent("left", "WRITE common.txt|left; SUBMIT", ["common.txt"]),
    agent("right", "WRITE common.txt|right; SUBMIT", ["common.txt"]),
    agent("join", "WRITE common.txt|resolved; SUBMIT", ["common.txt"], {
      kind: "join", join: { mode: "merge-all" }, output: { files: ["common.txt"], summary: true, check: "grep -qx resolved common.txt" },
    }),
    milestone("m"),
  ], [{ ...edge("root", "left"), fork: true }, { ...edge("root", "right"), fork: true }, edge("left", "join"), edge("right", "join"), edge("join", "m")]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(run.nodes.join).toMatchObject({ status: "done", mergedBranches: ["left", "right"] });
  expect(run.nodes.join.conflicts).toBeUndefined();
  expect(run.readinessOverrides ?? []).toEqual([]);
  expect(run.inbox.some((i) => i.reason === "merge readiness")).toBe(false);
  expect(fixture.git(["show", "main:common.txt"])).toBe("resolved");
}, 60_000);

it("re-parks at the readiness gate when the same blocker recurs on a later attempt", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  const graph = graphOf([
    agent("a", "WRITE a.txt|visible diff; SUBMIT", ["a.txt"]),
    agent("b", "WRITE b.txt|other diff; SUBMIT", ["b.txt"]),
    milestone("m"),
  ], [edge("a", "m"), edge("b", "m")]);
  fixture = deliveryFixture(graph);
  // The override on record covers attempt 1 of this exact blocked set...
  const fingerprintAttempt1 = mergeReadiness(graph, "m", {
    a: { id: "a", title: "a", status: "skipped", hasCheck: false, failure: null, checkFailures: 0, attempt: 1, findings: 0 },
    b: { id: "b", title: "b", status: "done", hasCheck: false, failure: null, checkFailures: 0, attempt: 1, findings: 0 },
  }).fingerprint;
  await seedRunDoc((doc) => {
    // ...but the node was retried (attempt 2) and skipped by the user again, identically.
    doc.nodes = { a: { status: "skipped", summary: "skipped: user skipped this node", attempt: 2 } };
    doc.readinessOverrides = [{ node: "m", fingerprint: fingerprintAttempt1, at: "2026-01-01T00:00:00.000Z", reason: "old override" }];
  });
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  expect(held.reason).toBe("merge readiness");
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(run.readinessOverrides).toHaveLength(1);
  expect(run.readinessOverrides![0]!.fingerprint).not.toBe(fingerprintAttempt1);
}, 30_000);

it("does not count the milestone's own check against the verify suite budget", async () => {
  // One shared verify budget (5s here) counted from the first verify command: the slow
  // milestone check (3s) must not make the second verify command exceed it. Before the
  // fix the budget started at the milestone check, so verify #2 was refused without running.
  setRunSettings({ checkTimeoutSec: 5, mergeNeedsApproval: false });
  const m = milestone("m");
  m.output.check = "sleep 3; echo milestone-check";
  fixture = deliveryFixture({ ...withReview(m), verify: ["sleep 3; echo verify-one", "echo verify-two"] });
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing"); // host fallback: each check needs its own gate Allow
  await fixture.open();
  await fixture.start();
  for (const deadline = Date.now() + 45_000; Date.now() < deadline;) {
    const v = await fixture.view();
    if (v.status === "done" || v.status === "attention") break;
    const held = v.inbox.find((x) => x.kind === "held" && !x.resolved && x.node === "m");
    if (held) await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
    else await new Promise((r) => setTimeout(r, 100));
  }
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(run.inbox.some((i) => i.text?.includes("total time budget"))).toBe(false);
  expect(fixture.git(["show", "main:a.txt"])).toBe("visible diff");
}, 60_000);

it("runs a verify entry identical to the milestone check only once", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  const m = milestone("m");
  m.output.check = "echo milestone-check";
  fixture = deliveryFixture({ ...withReview(m), verify: ["echo milestone-check", "echo verify-ran"] });
  await fixture.open();
  await fixture.start();
  expect((await fixture.done()).nodes.m.status).toBe("done");
  const runs = fixture.podman.execs.filter((e) => e.join(" ").includes("echo milestone-check"));
  expect(runs).toHaveLength(1);
}, 30_000);

it("labels a milestone check failure as itself even when verify repeats it", async () => {
  setRunSettings({ raiseAfter: 1, mergeNeedsApproval: false });
  const m = milestone("m");
  m.output.check = "false";
  fixture = deliveryFixture({ ...withReview(m), verify: ["false"] });
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  expect(held.id).toMatch(/^held-check-host-/);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("held");
  const raised = run.inbox.find((i) => i.kind === "raise");
  expect(raised).toMatchObject({ reason: "check-failed" });
  expect(raised!.text).toContain("Check command failed (false");
  expect(raised!.text).not.toContain("Graph verify failed");
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
}, 30_000);

it("fails the milestone when the graph-level verify suite fails", async () => {
  setRunSettings({ raiseAfter: 1, mergeNeedsApproval: false });
  fixture = deliveryFixture({ ...withReview(), verify: ["grep -qx 'visible diff' a.txt && false"] });
  // Host fallback: the fake container runtime cannot execute commands, and the host run needs its own gate.
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  expect(held.id).toMatch(/^held-check-host-/);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("held");
  expect(run.inbox.find((i) => i.kind === "raise")).toMatchObject({ reason: "check-failed", text: expect.stringContaining("Graph verify failed") });
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
}, 30_000);
