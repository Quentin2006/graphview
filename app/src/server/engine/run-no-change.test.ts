import { afterEach, expect, it, vi } from "vitest";
import { agent, deliveryFixture, graphOf } from "../testing/delivery.ts";
import { setRunSettings } from "./settings.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); vi.unstubAllEnvs(); });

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
