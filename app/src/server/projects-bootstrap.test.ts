import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[][] = [];

vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>();
  const fake = (file: string, args: string[], _opts: unknown, cb: (e: Error | null, out: { stdout: string; stderr: string }) => void) => {
    calls.push([file, ...args]);
    const done = () => {
      if (file === "git" && args.includes("clone") && args.at(-1)!.endsWith("existing")) cb(new Error("clone failed"), { stdout: "", stderr: "" });
      else cb(null, { stdout: "", stderr: "" });
    };
    if (file === "git" && args.includes("clone")) setTimeout(done, 50);
    else done();
  };
  return { ...actual, execFile: fake };
});

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjects } from "./projects.ts";
import type { Engine } from "./engine/engine.ts";

let root: string;
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gv-bootstrap-"));
  process.env.GRAPHVIEW_CONFIG_DIR = join(root, "config");
  process.env.GRAPHVIEW_DATA_DIR = join(root, "data");
  calls.length = 0;
});

const make = () => createProjects({
  defaultProjectDir: root,
  models: {} as never,
  makeEngine: async () => ({ close: async () => {} }) as unknown as Engine,
});

describe("git argv", () => {
  it("passes -- before the source and disables ext transport", async () => {
    const result = await make().clone("https://example.com/org/repo.git", root, "cloned");
    expect(result.ok).toBe(true);
    const clone = calls.find((c) => c.includes("clone"))!;
    expect(clone).toEqual(["git", "-c", "protocol.ext.allow=never", "clone", "--", "https://example.com/org/repo.git", join(root, "cloned")]);
  });

  it("keeps a folder it did not create when the clone fails", async () => {
    const target = join(root, "existing");
    mkdirSync(target);
    const result = await make().clone("https://example.com/fail/repo.git", root, "existing");
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(existsSync(target)).toBe(true);
  });

  it("serializes concurrent clones of the same target: one wins, the other gets 409, the folder survives", async () => {
    const projects = make();
    const [a, b] = await Promise.all([
      projects.clone("https://example.com/org/repo.git", root, "same"),
      projects.clone("https://example.com/org/repo.git", root, "same"),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect([a, b].find((r) => !r.ok)).toMatchObject({ status: 409 });
    expect(existsSync(join(root, "same"))).toBe(true);
  });
});
