import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readContainerState, readShellMode, writeContainerState, writeShellMode } from "./architect-shell.ts";

let root: string | undefined;
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true }); root = undefined; });
const data = async () => (root = await mkdtemp(join(tmpdir(), "architect-shell-")));

it("defaults missing or corrupt mode to container", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const dir = await data();
  expect(await readShellMode(dir)).toBe("container");
  expect(warn).not.toHaveBeenCalled(); // no preference file is the normal default, not an error
  await writeFile(join(dir, "architect-shell.json"), "not json");
  expect(await readShellMode(dir)).toBe("container");
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("invalid Architect shell preference"));
});

it("warns once when the mode file cannot be read", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const dir = await data();
  await mkdir(join(dir, "architect-shell.json")); // a directory is unreadable as a file
  expect(await readShellMode(dir)).toBe("container");
  expect(await readShellMode(dir)).toBe("container");
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("unreadable Architect shell preference"));
});

it("round-trips modes and keeps projects isolated", async () => {
  const first = await data();
  const second = join(first, "other");
  await writeShellMode(first, "host");
  expect(await readShellMode(first)).toBe("host");
  expect(await readShellMode(second)).toBe("container");
  await writeShellMode(first, "container");
  expect(await readShellMode(first)).toBe("container");
  expect(JSON.parse(await readFile(join(first, "architect-shell.json"), "utf8")).version).toBe(1);
});

it("fails closed on bad container state and round-trips valid state", async () => {
  const dir = await data();
  expect(await readContainerState(dir)).toBeNull();
  const state = { version: 1 as const, fingerprint: "fp", imageHash: "image" };
  await writeContainerState(dir, state);
  expect(await readContainerState(dir)).toEqual(state);
  await writeFile(join(dir, "architect-container.json"), "{}");
  expect(await readContainerState(dir)).toBeNull();
});

it("honors the one-release mode override", async () => {
  const dir = await data();
  await writeShellMode(dir, "container");
  vi.stubEnv("GRAPHVIEW_ARCHITECT_SHELL", "host");
  expect(await readShellMode(dir)).toBe("host");
});
