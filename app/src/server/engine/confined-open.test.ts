import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const { opened, swap } = vi.hoisted(() => ({
  opened: [] as string[],
  swap: { at: null as string | null, to: null as string | null },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const path = String(args[0]);
      opened.push(path);
      if (swap.at && path === swap.at) {
        // Swap the root for an outside symlink in the window between realpath and the root open.
        const at = swap.at;
        const to = swap.to!;
        swap.at = swap.to = null;
        await actual.rename(at, `${at}.parked`);
        await actual.symlink(to, at);
      }
      return actual.open(...args);
    }) as typeof actual.open,
  };
});

import { ConfineNotFoundError, openConfinedFile } from "./confined-open.ts";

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

  // Regression (round-2 review): the root is opened with O_NOFOLLOW, so a root swapped for an
  // outside symlink after realpath cannot redirect the walk outside.
  it("refuses a root swapped for an outside symlink before the root open", async () => {
    const base = mkdtempSync(join(tmpdir(), "graphview-confined-open-root-"));
    const ws = join(base, "ws");
    const outside = join(base, "outside");
    mkdirSync(ws);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "OUTSIDE\n");
    swap.at = await realpath(ws);
    swap.to = outside;
    try {
      await expect(openConfinedFile([ws], ["secret.txt"])).rejects.toBeInstanceOf(ConfineNotFoundError);
    } finally {
      swap.at = swap.to = null;
    }
  });
});
