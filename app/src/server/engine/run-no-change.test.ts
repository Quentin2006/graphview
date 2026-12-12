import { afterEach, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { agent, deliveryFixture, graphOf, until } from "../testing/delivery.ts";
import { setRunSettings } from "./settings.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); vi.unstubAllEnvs(); setRunSettings({ raiseAfter: 3, maxAttempts: 10, loopBudget: 10 }); });

// The repo fixture starts with tracked.txt = "initial". A no-change node declares it and submits
// without editing anything: the engine verifies the workspace still matches the start marker.
const noChangeAgent = (plan: string, extra: Parameters<typeof agent>[3] = {}) =>
  agent("a", plan, ["tracked.txt"], extra);

it("accepts a no-change submission when the workspace is untouched", async () => {
  fixture = deliveryFixture(graphOf([noChangeAgent("NOCHANGE Verified: tracked.txt already holds the expected content")]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.status).toBe("done");
  expect(run.nodes.a).toMatchObject({ status: "done", noChange: true });
});

it("accepts a no-change submission when the check passes on the untouched workspace", async () => {
  fixture = deliveryFixture(graphOf([noChangeAgent("NOCHANGE Verified: the check passes on the existing tree", {
    output: { files: ["tracked.txt"], summary: true, check: "grep -qx initial tracked.txt" },
  })]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.status).toBe("done");
  expect(run.nodes.a).toMatchObject({ status: "done", noChange: true });
  expect(run.nodes.a.checkFailures ?? 0).toBe(0);
});

it("rejects a no-change claim after the workspace changed, then accepts the normal submission", async () => {
  fixture = deliveryFixture(graphOf([noChangeAgent("WRITE tracked.txt|changed; NOCHANGE No change is needed; SUBMIT")]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.status).toBe("done");
  expect(run.nodes.a.status).toBe("done");
  expect(run.nodes.a.noChange ?? false).toBe(false);
  // The terminal node's lane head is merged into the graph branch, not the user's checkout.
  expect(fixture.git(["show", "gv/delivery/main:tracked.txt"])).toBe("changed");
});

it("never accepts a no-change claim over a failing check", async () => {
  setRunSettings({ raiseAfter: 10 });
  fixture = deliveryFixture(graphOf([noChangeAgent("NOCHANGE The check is wrong but I claim no change; WRITE tracked.txt|good; SUBMIT", {
    output: { files: ["tracked.txt"], summary: true, check: "grep -qx good tracked.txt" },
  })]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.status).toBe("done");
  expect(run.nodes.a.status).toBe("done");
  expect(run.nodes.a.checkFailures).toBe(1);
  expect(run.nodes.a.noChange ?? false).toBe(false);
});

it("raises the contract when a no-change claim leaves declared outputs missing", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "NOCHANGE Nothing to do", ["missing.txt"])]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("held");
  expect(run.inbox.find((i) => i.kind === "raise" && i.node === "a")).toMatchObject({
    reason: "contract", text: expect.stringContaining("missing.txt"),
  });
});

// Finding: the marker must include ignored files, which status/diff never show.
it("rejects a no-change claim after an ignored file changed", async () => {
  fixture = deliveryFixture(graphOf([noChangeAgent("BASH printf 'changed-longer' > ignored.txt; NOCHANGE Edited an ignored file; SUBMIT")]));
  writeFileSync(join(fixture.repo, ".gitignore"), "ignored.txt\n");
  writeFileSync(join(fixture.repo, "ignored.txt"), "one\n");
  fixture.git(["add", ".gitignore"]);
  fixture.git(["commit", "-qm", "ignore artifact"]);
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.status).toBe("done");
  expect(run.nodes.a.noChange ?? false).toBe(false);
});

// Finding: past a 20,000-entry sampling cap only the count was hashed, so an edit to an
// ignored path sorting after the first 20,000 entries (ls-files output is sorted) was
// invisible to a noChange claim. Every ignored entry is statted now. Node a (same lane
// as b) seeds 20,001 ignored files in aaa-ignored/ plus zzz-ignored/out.txt ("one");
// b's start marker captures that tree, then b rewrites only the late-sorting file
// (same size, new mtime) and claims no change.
it("rejects a no-change claim edited past 20,000 ignored entries in an earlier-sorting dir", async () => {
  fixture = deliveryFixture(graphOf([
    agent("a", "BASH bash seed.sh; SUBMIT", ["tracked.txt"]),
    agent("b", "BASH printf 'two\\n' > zzz-ignored/out.txt; NOCHANGE Edited a late-sorting ignored file; SUBMIT", ["tracked.txt"], {
      output: { files: ["tracked.txt"], summary: true, check: "grep -qx two zzz-ignored/out.txt" },
    }),
  ], [{ from: "a", to: "b", label: "work" }]));
  writeFileSync(join(fixture.repo, ".gitignore"), "aaa-ignored/\nzzz-ignored/\n");
  writeFileSync(join(fixture.repo, "seed.sh"), [
    "mkdir -p aaa-ignored zzz-ignored",
    "for i in $(seq 0 20000); do : > \"aaa-ignored/f$i.txt\"; done",
    "printf 'one\\n' > zzz-ignored/out.txt",
    "",
  ].join("\n"));
  fixture.git(["add", ".gitignore", "seed.sh"]);
  fixture.git(["commit", "-qm", "seed ignored tree"]);
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.status).toBe("done");
  expect(run.nodes.a.status).toBe("done");
  expect(run.nodes.a.noChange ?? false).toBe(false);
  expect(run.nodes.b.noChange ?? false).toBe(false);
}, 60_000);

// Finding: a check with side effects must not make a genuine abstention impossible.
it("accepts a no-change claim when the check itself writes a file", async () => {
  fixture = deliveryFixture(graphOf([noChangeAgent("NOCHANGE Verified: the check only writes its own artifact; SUBMIT", {
    output: { files: ["tracked.txt"], summary: true, check: "touch check-artifact.txt" },
  })]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a).toMatchObject({ status: "done", noChange: true });
});

// Finding: after a failed check the re-prompt must not offer an abstention the check will reject.
it("does not offer noChange in the no-progress check re-prompt", async () => {
  setRunSettings({ raiseAfter: 2 });
  fixture = deliveryFixture(graphOf([noChangeAgent("NOCHANGE first; NOCHANGE second", {
    output: { files: ["tracked.txt"], summary: true, check: "false" },
  })]));
  await fixture.open();
  await fixture.start();
  const notes = await until("no-progress re-prompt", async () => {
    const node = await fixture.engine.run.nodeRecordForTests!("delivery", "a");
    return node && node.noProgressChecks >= 1 ? node.nextNotes ?? "" : undefined;
  });
  expect(notes).not.toContain("noChange: true");
  expect(notes).toContain("check must pass");
});

// Finding: a retry starts a new attempt, so the claim is judged against its marker, not the old one.
it("re-captures the start marker on retry", async () => {
  setRunSettings({ maxAttempts: 1, raiseAfter: 10 });
  fixture = deliveryFixture(graphOf([noChangeAgent("WRITE tracked.txt|changed; SUBMIT", {
    output: { files: ["tracked.txt"], summary: true, check: "false" },
  })]));
  await fixture.open();
  await fixture.start();
  const m1 = await until("first attempt marker", async () => {
    const node = await fixture.engine.run.nodeRecordForTests!("delivery", "a");
    return node?.status === "needs-user" ? node.startMarker : undefined;
  });
  expect(m1).toBeTruthy();
  expect((await fixture.engine.run.retryNode("delivery", "a")).ok).toBe(true);
  const m2 = await until("retried attempt marker", async () => {
    const node = await fixture.engine.run.nodeRecordForTests!("delivery", "a");
    return node?.startMarker && node.startMarker !== m1 ? node.startMarker : undefined;
  });
  expect(m2).not.toBe(m1);
});

// Finding: a noChange node still hands its result to downstream nodes.
it("feeds a downstream node from an accepted no-change node", async () => {
  fixture = deliveryFixture(graphOf([
    noChangeAgent("NOCHANGE Verified: nothing to change"),
    agent("b", "WRITE b.txt|downstream; SUBMIT", ["b.txt"]),
  ], [{ from: "a", to: "b", label: "work" }]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.status).toBe("done");
  expect(run.nodes.a).toMatchObject({ status: "done", noChange: true });
  expect(run.nodes.b.status).toBe("done");
});

// Finding: run-from reopens the attempt, so a stale start marker must not survive it.
it("re-captures the start marker after run-from-here", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "WRITE tracked.txt|changed; SUBMIT", ["tracked.txt"])]));
  await fixture.open();
  await fixture.start();
  await fixture.done();
  const m1 = (await fixture.engine.run.nodeRecordForTests!("delivery", "a"))!.startMarker;
  expect(m1).toBeTruthy();
  expect((await fixture.engine.run.runFromNode("delivery", "a")).ok).toBe(true);
  const m2 = await until("run-from attempt", async () => {
    const node = await fixture.engine.run.nodeRecordForTests!("delivery", "a");
    return node?.startMarker && node.startMarker !== m1 ? node.startMarker : undefined;
  });
  expect(m2).not.toBe(m1);
});
