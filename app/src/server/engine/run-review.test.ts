// Review/delivery regressions, using a local bare remote and a GitHub CLI double.
import { afterEach, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { agent, deliveryFixture, edge, graphOf, milestone } from "../testing/delivery.ts";
import * as gitflow from "./gitflow.ts";
import { resetTestFakeGh, setIsolationSettingsProvider, testFakeGh } from "./run.ts";
import { setRunSettings } from "./settings.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => {
  await fixture?.dispose();
  vi.restoreAllMocks(); vi.unstubAllEnvs(); resetTestFakeGh();
  setIsolationSettingsProvider(() => ({ prBackend: "auto" }));
});

function remoteFixture(graph: ReturnType<typeof graphOf>, simulate: { failCreateOnce?: boolean; unknown?: number; conflict?: boolean } = {}) {
  fixture = deliveryFixture(graph);
  const remote = join(fixture.root, "remote.git");
  fixture.git(["init", "--bare", "-qb", "main", remote]);
  fixture.git(["remote", "add", "origin", remote]);
  fixture.git(["push", "-q", "origin", "main"]);
  const origin = (...args: string[]) => fixture.git(["--git-dir", remote, ...args]);
  const realGit = gitflow.systemGitRunner;
  vi.spyOn(gitflow, "systemGitRunner").mockImplementation((args, cwd, env) => {
    if (cwd === fixture.repo && args.join(" ") === "remote get-url origin")
      return Promise.resolve({ ok: true, code: 0, stdout: "git@github.com:acme/repo.git\n", stderr: "" });
    return realGit(args, cwd, env);
  });
  setIsolationSettingsProvider(() => ({ prBackend: "github" }));
  vi.stubEnv("GV_TEST_FAKE_GH", "1");
  resetTestFakeGh();
  const fake = testFakeGh();
  const prs: { number: number; url: string; state: string; headRefOid: string; mergeCommit?: { oid: string } }[] = [];
  const mergeOutside = (number: number) => {
    const pr = prs.find((p) => p.number === number)!;
    const head = origin("rev-parse", fixture.branch);
    const old = origin("rev-parse", "main");
    const tree = origin("merge-tree", "--write-tree", old, head);
    const oid = origin("commit-tree", tree, "-p", old, "-p", head, "-m", `Merge PR #${number}`);
    origin("update-ref", "refs/heads/main", oid, old);
    Object.assign(pr, { state: "MERGED", mergeCommit: { oid }, headRefOid: head });
    return oid;
  };
  let unknown = simulate.unknown ?? 0;
  fake.runner = async (args) => {
    fake.calls.push(args);
    const ok = (stdout = "") => ({ ok: true, code: 0, stderr: "", stdout });
    const fail = (stderr: string) => ({ ok: false, code: 1, stderr, stdout: "" });
    const number = Number(args[2]);
    if (args[1] === "list") return ok(JSON.stringify(prs.map((p) => ({ ...p, ...(p.state === "OPEN" ? { headRefOid: origin("rev-parse", fixture.branch) } : {}) }))));
    if (args[1] === "create") {
      if (simulate.failCreateOnce) { simulate.failCreateOnce = false; return fail("simulated create failure after pushing"); }
      const index = 42 + prs.length;
      const url = `https://github.com/acme/repo/pull/${index}`;
      prs.push({ number: index, url, state: "OPEN", headRefOid: origin("rev-parse", fixture.branch) });
      expect(args).toContain(fixture.branch);
      return ok(url);
    }
    if (args[1] === "merge") {
      if (unknown > 0) return fail("Pull Request is not mergeable");
      expect(args).toContain("--match-head-commit");
      expect(args.at(-1)).toBe(origin("rev-parse", fixture.branch));
      mergeOutside(number);
    }
    if (args[1] === "view") {
      const pr = prs.find((p) => p.number === number)!;
      const mergeable = simulate.conflict ? "CONFLICTING" : unknown > 0 ? "UNKNOWN" : "MERGEABLE";
      if (unknown > 0) unknown--;
      return ok(JSON.stringify({ ...pr, headRefOid: origin("rev-parse", fixture.branch), mergeable }));
    }
    return ok();
  };
  return { origin, fake, prs, mergeOutside };
}

const work = () => agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]);
const oneMilestone = () => graphOf([work(), milestone("m")], [edge("a", "m")]);

it("retries after pushing without rewriting the pushed tip or reopening a per-node PR", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  const { origin, fake } = remoteFixture(oneMilestone(), { failCreateOnce: true });
  await fixture.open(); await fixture.start();
  expect((await fixture.done()).nodes.m.failure).toContain("simulated create failure");
  const pushed = origin("rev-parse", fixture.branch);
  const lane = (await fixture.view()).nodes.a.workspaceDir!;
  expect(fixture.git(["rev-parse", "HEAD"], lane)).toBe(pushed);
  expect((await fixture.post("/nodes/m/retry")).status).toBe(200);
  expect((await fixture.done()).nodes.m.status).toBe("done");
  expect(origin("rev-parse", fixture.branch)).toBe(pushed);
  expect(fake.calls.filter((a) => a[1] === "create")).toHaveLength(2);
  expect(origin("ls-tree", "--name-only", "main")).toContain("a.txt");
});

it("polls UNKNOWN to MERGEABLE and opens a new graph PR at the next milestone", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  const { origin, fake, prs } = remoteFixture(graphOf([
    work(), milestone("m"), agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]), milestone("n"),
  ], [edge("a", "m"), edge("m", "b"), edge("b", "n")]), { unknown: 3 });
  await fixture.open(); await fixture.start();
  const done = await fixture.done();
  expect(done.status, JSON.stringify(done.inbox)).toBe("done");
  const firstMerge = fake.calls.findIndex((a) => a[1] === "merge");
  expect(fake.calls.slice(0, firstMerge).filter((a) => a[1] === "view")).toHaveLength(4);
  expect(prs.map((p) => [p.number, p.state])).toEqual([[42, "MERGED"], [43, "MERGED"]]);
  expect(fixture.git(["rev-parse", "main"])).toBe(origin("rev-parse", "main"));
  expect(fixture.git(["show", "main:b.txt"])).toBe("B");
});

it("recognizes a PR merged externally while held, without issuing a second merge", async () => {
  const { fake, mergeOutside } = remoteFixture(oneMilestone());
  await fixture.open(); await fixture.start();
  const held = await fixture.inbox("m", "held");
  const oid = mergeOutside(42);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  expect((await fixture.done()).nodes.m.summary).toContain("already merged");
  expect(fake.calls.filter((a) => a[1] === "merge")).toEqual([]);
  expect(fixture.git(["rev-parse", "main"])).toBe(oid);
});

it("raises a definitely unmergeable PR without calling gh pr merge", async () => {
  const { fake } = remoteFixture(oneMilestone(), { conflict: true });
  await fixture.open(); await fixture.start();
  expect((await fixture.inbox("m", "raise")).text).toContain("is not mergeable");
  expect(fake.calls.filter((a) => a[1] === "merge")).toEqual([]);
});

it("checks remote base drift before opening a GitHub PR", async () => {
  const { origin, fake } = remoteFixture(graphOf([agent("a", "WRITE a.txt|A; ASK wait; SUBMIT", ["a.txt"]), milestone("m")], [edge("a", "m")]));
  await fixture.open(); await fixture.start();
  const parked = await fixture.inbox("a", "question");
  const before = origin("rev-parse", "main");
  const next = origin("commit-tree", origin("rev-parse", "main^{tree}"), "-p", before, "-m", "remote advanced");
  origin("update-ref", "refs/heads/main", next, before);
  await fixture.engine.run.answerQuestion("delivery", "a", parked.taskId!, "continue");
  expect(await fixture.inbox("m", "raise")).toMatchObject({ text: expect.stringContaining("Base origin/main moved ahead") });
  expect(fake.calls.filter((a) => ["create", "merge"].includes(a[1]!))).toEqual([]);
});

it("reports a merged GitHub PR without rewriting a dirty local checkout", async () => {
  const { origin } = remoteFixture(oneMilestone());
  await fixture.open(); await fixture.start();
  const held = await fixture.inbox("m", "held");
  writeFileSync(join(fixture.repo, "tracked.txt"), "user edit");
  const before = fixture.git(["rev-parse", "main"]);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  expect((await fixture.done()).nodes.m.summary).toContain("local base was not updated");
  expect(fixture.git(["rev-parse", "main"])).toBe(before);
  expect(origin("rev-parse", "main")).not.toBe(before);
  expect(fixture.git(["diff", "--name-only"])).toBe("tracked.txt");
});

it("retains the exact lane commits when retrying a post-fetch failure", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "WRITE a.txt|A; SUBMIT; SUBMIT", ["a.txt"])]));
  const git = gitflow.systemGitRunner;
  let published: string | undefined;
  const failed = { ok: false, code: 1, stdout: "", stderr: "simulated failure after the first branch publication" };
  vi.spyOn(gitflow, "systemGitRunner").mockImplementation(async (args, cwd, env) => {
    const result = await git(args, cwd, env);
    if (result.ok && !published && cwd === fixture.repo && args[0] === "fetch" && args[1] === "--atomic") {
      published = fixture.git(["rev-parse", "gv/delivery/l/a"]);
      return failed;
    }
    return result;
  });
  await fixture.open(); await fixture.start();
  expect((await fixture.done()).nodes.a).toMatchObject({ status: "done", attempt: 2 });
  expect(published).toMatch(/^[0-9a-f]+$/);
  expect(fixture.git(["rev-parse", fixture.branch])).toBe(published);
  expect(fixture.git(["rev-list", "--count", `main..${fixture.branch}`])).toBe("1");
});
