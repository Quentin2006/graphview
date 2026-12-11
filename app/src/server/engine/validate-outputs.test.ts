// Q-26: several glob outputs must share one project walk per validation call, not one walk per glob.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateOutputs } from "./run.ts";
import type { GraphNode } from "../../shared/types.ts";

const reads = vi.hoisted(() => ({ root: null as string | null, rootReads: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs/promises")>();
  const readdir = orig.readdir as (...args: unknown[]) => Promise<unknown>;
  return {
    ...orig,
    readdir: async (...args: unknown[]) => {
      if (reads.root && String(args[0]) === reads.root) reads.rootReads++;
      return readdir(...args);
    },
  };
});

let dir: string;
const node = (files: string[]): GraphNode => ({
  id: "a", title: "A", prompt: "p",
  input: { files: [] }, output: { files, summary: true },
});

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphview-validate-outputs-"));
  reads.root = resolve(dir);
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "a.ts"), "a");
  await writeFile(join(dir, "src", "b.ts"), "b");
  await writeFile(join(dir, "src", "c.md"), "c");
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe("validateOutputs project walk (Q-26)", () => {
  it("walks the tree once for several glob outputs and still matches them all", async () => {
    reads.rootReads = 0;
    const result = await validateOutputs(dir, node(["src/*.ts", "src/*.md", "src/a.*"]));
    expect(result).toEqual({ ok: true, files: ["src/a.ts", "src/b.ts", "src/c.md"] });
    expect(reads.rootReads).toBe(1);
  });

  it("re-walks on the next validation call (no stale cross-call cache)", async () => {
    await writeFile(join(dir, "src", "d.ts"), "d");
    reads.rootReads = 0;
    const result = await validateOutputs(dir, node(["src/*.ts"]));
    expect(result.ok && result.files).toContain("src/d.ts");
    expect(reads.rootReads).toBe(1);
  });
});
