import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const { opened } = vi.hoisted(() => ({ opened: [] as string[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: ((...args: Parameters<typeof actual.open>) => {
      opened.push(String(args[0]));
      return actual.open(...args);
    }) as typeof actual.open,
  };
});

import { openConfinedFile } from "./confined-open.ts";

describe("openConfinedFile", () => {
  // Regression (Q-165 review): the root must stay pinned by fd across symlink restarts,
  // never re-opened by path.
  it("opens the root once across symlink restarts", async () => {
    const ws = mkdtempSync(join(tmpdir(), "graphview-confined-open-"));
    mkdirSync(join(ws, "a"));
    mkdirSync(join(ws, "b"));
    writeFileSync(join(ws, "b", "f.txt"), "B\n");
    symlinkSync("../b", join(ws, "a", "link"));
    const root = await realpath(ws);
    opened.length = 0;
    const { fh, rel } = await openConfinedFile([ws], ["a", "link", "f.txt"]);
    await fh.close();
    expect(opened.filter((p) => p === root)).toHaveLength(1);
    expect(rel).toBe(join("b", "f.txt"));
  });
});
