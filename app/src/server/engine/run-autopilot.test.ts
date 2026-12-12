// Auto-pilot approval policies in the real engine: an allowlisted risky host command runs
// without parking and is logged; a destructive one still parks; a zero cap parks.
import { afterEach, expect, it } from "vitest";
import { deliveryFixture, agent, graphOf, until } from "../testing/delivery.ts";
import { setRunSettings } from "./settings.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => {
  setRunSettings(undefined);
  await fixture?.dispose();
});

it("auto-approves an allowlisted held command and logs the rule in the run view", async () => {
  setRunSettings({ autopilotEnabled: true, autopilotAllowlist: ["rm -rf scratch"], autopilotMaxPerRun: 10, mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    agent("a", "BASH rm -rf scratch && echo pilot-ran; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  expect(run.inbox.filter((i) => i.kind === "held")).toEqual([]);
  expect(run.autopilot).toHaveLength(1);
  expect(run.autopilot![0]).toMatchObject({ node: "a", kind: "held-command", rule: "allowlist:rm -rf scratch" });
  expect(run.actions ?? []).toMatchObject([{ tool: "autopilot", reasoning: "allowlist:rm -rf scratch" }]);
}, 20_000);

it("never auto-approves a destructive command, even when allowlisted: it parks for the user", async () => {
  // `rm -rf .` is held by the classifier but destructive under auto-pilot policy.
  setRunSettings({ autopilotEnabled: true, autopilotAllowlist: ["rm -rf"], autopilotMaxPerRun: 10, mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    agent("a", "BASH rm -rf . && echo pilot-ran; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]));
  await fixture.open();
  await fixture.start();
  const held = await until("destructive command parks", async () => {
    const v = await fixture.view();
    return v?.inbox.find((i) => i.kind === "held" && !i.resolved);
  }, 10_000);
  expect(held).toBeTruthy();
  expect(await fixture.engine.run.decideHeld("delivery", "a", held!.taskId!, false)).toBe(true);
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  expect(run.autopilot ?? []).toEqual([]);
}, 20_000);

it("parks when the per-run cap is zero, and approves normally after the user allows", async () => {
  setRunSettings({ autopilotEnabled: true, autopilotAllowlist: ["rm -rf scratch"], autopilotMaxPerRun: 0, mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    agent("a", "BASH rm -rf scratch && echo pilot-ran; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]));
  await fixture.open();
  await fixture.start();
  const held = await until("command parks at zero cap", async () => {
    const v = await fixture.view();
    return v?.inbox.find((i) => i.kind === "held" && !i.resolved);
  }, 10_000);
  expect(await fixture.engine.run.decideHeld("delivery", "a", held!.taskId!, true)).toBe(true);
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  expect(run.autopilot ?? []).toEqual([]);
}, 20_000);
