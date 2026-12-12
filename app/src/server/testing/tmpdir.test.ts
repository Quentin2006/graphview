import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { isolateTmpdir } from "./tmpdir.ts";

test("cleanup deletes everything a test left in the isolated temp root", () => {
  const before = process.env.TMPDIR;
  const isolated = isolateTmpdir();
  expect(tmpdir()).toBe(isolated.root);

  const leaked = mkdtempSync(join(tmpdir(), "leaked-"));
  writeFileSync(join(leaked, "state.json"), "{}");

  isolated.cleanup();

  expect(existsSync(leaked)).toBe(false);
  expect(process.env.TMPDIR).toBe(before);
});
