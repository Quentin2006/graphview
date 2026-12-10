import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { stop } from "./support/server.ts";

// Regression for Q-6: a child killed by a signal keeps exitCode null and only sets signalCode,
// so stop() must not wait again for an exit event that already fired (and must not re-kill it).
test("stop() settles when the child exits from a signal", async () => {
  test.setTimeout(10_000);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { stdio: "ignore" });
  await once(child, "spawn");
  const signals: Array<NodeJS.Signals | number | undefined> = [];
  const kill = child.kill.bind(child);
  child.kill = ((signal?: NodeJS.Signals | number) => { signals.push(signal); return kill(signal); }) as typeof child.kill;
  await stop(child);
  expect(child.signalCode).toBe("SIGTERM");
  expect(child.exitCode).toBeNull();
  expect(signals).toEqual(["SIGTERM"]);
});
