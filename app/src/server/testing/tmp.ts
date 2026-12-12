// Drop-in mkdtempSync for tests: every dir it makes is removed after the file's tests, so runs stop filling /tmp.
import { mkdtempSync as makeTmpDir, rmSync } from "node:fs";
import { afterAll } from "vitest";

const created: string[] = [];

export function mkdtempSync(prefix: string): string {
  const dir = makeTmpDir(prefix);
  created.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});
