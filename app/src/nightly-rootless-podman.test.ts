import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-36: the lane's guarantees (container root maps to the host user, files stay
// host-owned) only hold in rootless mode, so the workflow must assert it rather
// than print it and let a rootful fallback pass silently.
const workflow = readFileSync(new URL("../../.github/workflows/nightly.yml", import.meta.url), "utf8");

function job(name: string): string {
  const start = workflow.search(new RegExp(`^  ${name}:`, "m"));
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = workflow.slice(start + 1);
  const end = rest.search(/^ {2}[\w-]+:/m);
  return end === -1 ? rest : rest.slice(0, end);
}

describe("nightly rootless Podman job (Q-36)", () => {
  const rootless = job("rootless-podman");

  it("asserts Podman runs rootless instead of only printing the mode", () => {
    expect(rootless).toMatch(/test "\$\(podman info --format '\{\{\.Host\.Security\.Rootless\}\}'\)" = "true"/);
  });

  it("makes sure the runner user has subordinate UID and GID ranges", () => {
    expect(rootless).toMatch(/\/etc\/subuid/);
    expect(rootless).toMatch(/\/etc\/subgid/);
  });

  it("asserts before running the integration tests", () => {
    expect(rootless.indexOf("Security.Rootless")).toBeLessThan(rootless.indexOf("GV_PODMAN_TESTS=1"));
  });
});
