import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readContainerState, readShellMode, writeContainerState, writeShellMode } from "./architect-shell.ts";

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "graphview-architect-shell-"));
  roots.push(root);
  return root;
}

afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

it("defaults missing and corrupt mode files to container", async () => {
  const data = await fixture();
  expect(await readShellMode("/project/a", data)).toBe("container");
  await writeShellMode("/project/a", "host", data);
  expect(await readShellMode("/project/a", data)).toBe("host");
  const otherProjectData = join(data, "other-project");
  await writeShellMode("/project/b", "container", otherProjectData);
  expect(await readShellMode("/project/b", otherProjectData)).toBe("container");
  await writeFile(join(data, "architect-shell.json"), "not json");
  expect(await readShellMode("/project/a", data)).toBe("container");
});

it("round trips container state outside the project", async () => {
  const data = await fixture();
  expect(await readContainerState("/project", data)).toBeNull();
  const state = { version: 1 as const, fingerprint: "fingerprint", imageHash: "image" };
  await writeContainerState("/project", state, data);
  expect(await readContainerState("/project", data)).toEqual(state);
  expect(await readFile(join(data, "architect-container.json"), "utf8")).toContain("fingerprint");
});

