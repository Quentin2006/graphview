// The global run settings: persistence, the one accessor, and that engine limits read it at use time.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { FileCredentialStore } from "./credentials.ts";
import { listFilesTool, nodeReadFile, readFileTool, searchTool, setNodeFileRoots } from "./confined.ts";
import { buildRunArgs } from "./podman.ts";
import { capReport } from "./inspect.ts";
import { buildItems } from "./items.ts";
import { parseSettings, resetRunSettings, runSettings, setRunSettings, SettingsService } from "./settings.ts";
import { normalizeRunDoc } from "./run.ts";
import { defaultRunSettings } from "../../shared/settings.ts";
import { maxUploadBytes, saveUpload } from "../uploads.ts";
import { maxAttachments } from "../architect.ts";

let configDir: string;
beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "gv-run-settings-"));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  resetRunSettings();
});
afterEach(() => { delete process.env.GRAPHVIEW_CONFIG_DIR; });

const service = () => new SettingsService({ models: createModels() as never, store: new FileCredentialStore(join(configDir, "credentials.json")), path: join(configDir, "settings.json") });

describe("runSettings()", () => {
  it("returns the defaults when there is no settings.json, as one shared frozen object", () => {
    expect(runSettings()).toEqual(defaultRunSettings());
    expect(runSettings()).toBe(runSettings());
    expect(Object.isFrozen(runSettings())).toBe(true);
    expect(Object.isFrozen(runSettings().publishedPorts)).toBe(true);
  });

  it("clones no settings per node when normalizing a run doc", () => {
    setRunSettings({ maxAttempts: 4 });
    const spy = vi.spyOn(globalThis, "structuredClone");
    try {
      const nodes = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`n${i}`, { status: "waiting" as const }]));
      const doc = normalizeRunDoc({ nodes } as never)!;
      expect(doc.nodes.n0!.maxAttempts).toBe(4);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it("reads settings.json lazily, then follows the SettingsService", async () => {
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ run: { maxAttempts: 7 } }));
    expect(runSettings().maxAttempts).toBe(7);
    const svc = service();
    expect(runSettings().maxAttempts).toBe(7);
    await svc.update({ run: { parallelCap: 5, maxAttempts: null } });
    expect(runSettings()).toMatchObject({ parallelCap: 5, maxAttempts: 10 });
    expect(JSON.parse(readFileSync(svc.path, "utf8")).run).toEqual({ parallelCap: 5 });
    expect(service().run().parallelCap).toBe(5); // a new service reads what was saved
  });

  it("an old settings.json keeps the defaults for new keys and ignores out-of-range ones", () => {
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ run: { parallelCap: 5, globalParallelCap: 0, subagentMaxSteps: 500, warmPoolSize: 0 } }));
    expect(runSettings()).toMatchObject({ parallelCap: 5, globalParallelCap: 200, subagentMaxSteps: 20, warmPoolSize: 0, subagentTimeoutSec: 120 });
  });

  it("drops reviewRounds and reviewModel from an old settings.json and writes them out no more", async () => {
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ prBackend: "local", reviewRounds: 4, reviewModel: "a/b", customEndpoints: [] }));
    const svc = service();
    expect(svc.get()).toEqual({ prBackend: "local", customEndpoints: [] });
    expect(JSON.parse(readFileSync(svc.path, "utf8"))).toEqual({ prBackend: "local", customEndpoints: [] }); // rewritten without them
    expect(parseSettings(JSON.stringify({ reviewRounds: 1 })).settings).toEqual({ customEndpoints: [] });
  });

  it("reads containerRuntime additively: auto by default, invalid stored values warned off, updates validated", async () => {
    const svc = service();
    expect(svc.isolation().containerRuntime).toBe("auto");
    await svc.update({ containerRuntime: "docker" });
    expect(svc.isolation().containerRuntime).toBe("docker");
    expect(JSON.parse(readFileSync(svc.path, "utf8")).containerRuntime).toBe("docker");
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ containerRuntime: "bogus" }));
    expect(service().isolation().containerRuntime).toBe("auto");
    await expect(svc.update({ containerRuntime: "nope" as never })).rejects.toThrow(/containerRuntime/);
  });

  it("refuses a bad patch without changing anything", async () => {
    const svc = service();
    await expect(svc.update({ run: { maxAttempts: 0 } })).rejects.toThrow(/maxAttempts/);
    expect(runSettings().maxAttempts).toBe(10);
  });

  it("stores workers, tolerates a bad stored list and refuses an injection-shaped dest", async () => {
    const worker = { id: "nas", label: "NAS", dest: "user@nas", enabled: true, maxLanes: 2 };
    const svc = service();
    expect(svc.workers()).toEqual([]);
    await svc.update({ workers: [worker] });
    expect(svc.workers()).toEqual([worker]);
    expect(service().workers()).toEqual([worker]); // persisted
    await expect(svc.update({ workers: [{ ...worker, dest: "-oProxyCommand=x" }] })).rejects.toThrow(/dest/);
    expect(svc.workers()).toEqual([worker]); // unchanged
    await svc.update({ workers: [] });
    expect(JSON.parse(readFileSync(svc.path, "utf8")).workers).toBeUndefined(); // an empty list is not stored
    writeFileSync(svc.path, JSON.stringify({ workers: [worker, { id: "BAD" }], customEndpoints: [] }));
    expect(service().workers()).toEqual([]); // a bad list is dropped whole, with a warning
  });
});

describe("limits are read when used", () => {
  it("file tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gv-run-settings-files-"));
    writeFileSync(join(dir, "a.txt"), Array.from({ length: 50 }, (_, i) => `line ${i + 1} match`).join("\n"));
    for (const n of ["x", "y", "z"]) writeFileSync(join(dir, `${n}.md`), n);
    expect((await readFileTool(dir, "a.txt")).split("\n").length).toBeGreaterThan(40);
    setRunSettings({ readMaxLines: 10 });
    const ten = await readFileTool(dir, "a.txt");
    expect(ten.split("\n").filter((l) => /^\d+\t/.test(l))).toHaveLength(10);
    expect(ten).toMatch(/40 more lines/);
    setRunSettings({ readMaxBytes: 1_000 });
    writeFileSync(join(dir, "b.txt"), "b".repeat(100) + "\n" + "c".repeat(2000));
    expect(await readFileTool(dir, "b.txt")).toMatch(/output cut at 1000 bytes/);
    setRunSettings({ searchMaxMatches: 5 });
    expect(await searchTool(dir, "match")).toMatch(/stopped at 5 matches/);
    setRunSettings({ listMaxFiles: 10 });
    expect((await listFilesTool(dir)).split("\n").length).toBeGreaterThan(3);
    setRunSettings({ listMaxFiles: 10, walkMaxFiles: 100 });
    setRunSettings(undefined);
    expect(await searchTool(dir, "match")).not.toMatch(/stopped at/);
  });

  it("honours a readMaxBytes above the old 4 MB window and marks a truncated read window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gv-run-settings-bigread-"));
    const line = "x".repeat(99) + "\n"; // 100 bytes per line
    writeFileSync(join(dir, "big.txt"), line.repeat(50_000)); // exactly 5,000,000 bytes
    writeFileSync(join(dir, "bigger.txt"), line.repeat(60_000)); // 6,000,000 bytes: past the read window
    setNodeFileRoots(99127, { readRoots: [dir], writeRoots: [dir] });
    try {
      setRunSettings({ readMaxBytes: 5_000_000, readMaxLines: 100_000 });
      const out = await readFileTool(dir, "big.txt");
      // Without the fix the window stopped at 4,000,000 bytes: 40,001 numbered lines and no marker at all.
      expect(out.split("\n").filter((l) => /^\d+\t/.test(l)).length).toBeGreaterThan(40_001);
      expect(out).toMatch(/… output cut at 5000000 bytes; continue with offset=\d+/);
      const cont = Number(/continue with offset=(\d+)/.exec(out)![1]);
      expect(await readFileTool(dir, "big.txt", cont)).toContain("50000\t");
      // An offset past the window must say the read was truncated, not claim the file is empty/short.
      const past = await readFileTool(dir, "bigger.txt", 60_000);
      expect(past).toMatch(/… read truncated at 5000000 of 6000000 bytes/);
      expect(past).not.toMatch(/empty file or offset past the end/);
      expect(await nodeReadFile(99127, "bigger.txt", 60_000)).toMatch(/… read truncated at 5000000 of 6000000 bytes/);
    } finally {
      setNodeFileRoots(99127, undefined);
      setRunSettings(undefined);
    }
  });

  it("container ports", () => {
    const args = (ports?: number[]) => buildRunArgs({ name: "n", image: "i", laneDir: "/l", workdir: "/l", mounts: [], labels: {}, ...(ports ? { publishedPorts: ports } : {}) });
    expect(args().filter((a) => a.startsWith("127.0.0.1::"))).toHaveLength(9);
    setRunSettings({ publishedPorts: [3000, 5173] });
    expect(args().filter((a) => a.startsWith("127.0.0.1::"))).toEqual(["127.0.0.1::3000", "127.0.0.1::5173"]);
    expect(args([1234]).filter((a) => a.startsWith("127.0.0.1::"))).toEqual(["127.0.0.1::1234"]); // an explicit list still wins
  });

  it("inspect and transcript lengths", () => {
    setRunSettings({ reportMaxChars: 1000 });
    expect(capReport("x".repeat(5000))).toHaveLength(1000);
    setRunSettings(undefined);
    expect(capReport("x".repeat(5000))).toHaveLength(5000);
    setRunSettings({ reasoningChars: 100 });
    const entry = { id: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "thinking", thinking: "t".repeat(500) }], stopReason: "stop", timestamp: 1 }] };
    const items = buildItems([entry as never], undefined);
    const reasoning = items.find((i) => i.kind === "reasoning") as { text: string } | undefined;
    expect(reasoning?.text.length).toBeGreaterThan(0);
    expect(reasoning!.text.length).toBeLessThanOrEqual(100);
  });

  it("upload limits", async () => {
    expect(maxUploadBytes()).toBe(8 * 1024 * 1024);
    expect(maxAttachments()).toBe(5);
    setRunSettings({ uploadMaxBytes: 2048, maxAttachments: 2 });
    expect(maxUploadBytes()).toBe(2048);
    expect(maxAttachments()).toBe(2);
    const dir = mkdtempSync(join(tmpdir(), "gv-run-settings-up-"));
    process.env.GRAPHVIEW_DATA_DIR = mkdtempSync(join(tmpdir(), "gv-run-settings-data-"));
    try {
      await expect(saveUpload(dir, new Uint8Array(2049))).rejects.toMatchObject({ status: 413 });
    } finally { delete process.env.GRAPHVIEW_DATA_DIR; }
  });
});
