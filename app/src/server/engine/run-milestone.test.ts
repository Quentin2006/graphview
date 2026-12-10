import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agent, deliveryFixture, edge, graphOf, milestone, until } from "../testing/delivery.ts";
import { setRunSettings } from "./settings.ts";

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
  fixture = deliveryFixture(withReview(milestone("m", "changes", "Add the missing tests")));
  await fixture.open();
  await fixture.start();
  const raised = await fixture.inbox("m", "raise");
  expect(raised).toMatchObject({ reason: "changes-requested", text: "Add the missing tests" });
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
  fixture = deliveryFixture(withReview(milestone("m", "changes", "Add the missing tests")));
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
  expect(risky.id).toMatch(/^held-check-\d+$/);
  expect(risky.reason).toBe("risky check command");
  await fixture.engine.run.decideHeld("delivery", "m", risky.taskId!, true);
  // Container unavailable: the host fallback must park on its OWN gate, not reuse the Allow above.
  const fallback = await fixture.inbox("m", "held", risky.id);
  expect(fallback.id).toMatch(/^held-check-host-\d+$/);
  expect(fallback.reason).toMatch(/container unavailable/);
  // Parked at the fallback gate: the host check has not run yet (no failure raised).
  expect((await fixture.view())?.inbox.some((i) => i.kind === "raise")).toBe(false);
  await fixture.engine.run.decideHeld("delivery", "m", fallback.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.m.status).toBe("done");
  expect(fixture.git(["show", "main:a.txt"])).toBe("visible diff");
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

const conflictGraph = (check: string) => {
  const m = milestone("m");
  m.prompt = "DIRECTIVE: WRITE same.txt|RESOLVED; SUBMIT; VERDICT approve|Resolved and reviewed";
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
