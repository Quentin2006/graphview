// Evidence store: outside the repo, PNG-only, owner-only modes, retention prune and the startup orphan sweep.
import { mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evidenceDir, pruneNodeEvidence, readEvidence, SWEEP_MIN_AGE_MS, sweepOrphanEvidence, writeEvidence } from "./evidence.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from("JFIF\0rest")]);

let dir: string;
let dataDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "graphview-evidence-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-evidence-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(() => { delete process.env.GRAPHVIEW_DATA_DIR; });

describe("evidence store", () => {
  it("stores outside the repo with owner-only modes and round-trips", async () => {
    const saved = await writeEvidence(dir, "graph-a", PNG);
    expect(saved.mime).toBe("image/png");
    expect(saved.path.startsWith(dataDir)).toBe(true);
    expect(saved.path.startsWith(dir)).toBe(false);
    const folder = evidenceDir(dir, "graph-a");
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(saved.path).mode & 0o777).toBe(0o600);
    const back = await readEvidence(dir, "graph-a", saved.id);
    expect(back?.mime).toBe("image/png");
    expect(Buffer.from(back!.bytes).equals(PNG)).toBe(true);
    expect(readdirSync(folder).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("accepts only PNG magic bytes", async () => {
    await expect(writeEvidence(dir, "graph-a", Buffer.from("not an image"))).rejects.toThrow(/PNG/);
    await expect(writeEvidence(dir, "graph-a", JPEG)).rejects.toThrow(/PNG/);
  });

  it("readEvidence rejects malformed and unknown ids", async () => {
    const saved = await writeEvidence(dir, "graph-a", PNG);
    for (const bad of ["", "../x", `${saved.id}.png`, `${saved.id}/../${saved.id}`, "/etc/passwd", "x".repeat(36)]) {
      expect(await readEvidence(dir, "graph-a", bad)).toBeNull();
    }
    expect(await readEvidence(dir, "graph-a", "00000000-0000-4000-8000-000000000000")).toBeNull();
    // the file exists but is not a PNG any more: re-sniffed on read
    writeFileSync(join(evidenceDir(dir, "graph-a"), `${saved.id}.png`), "tampered");
    expect(await readEvidence(dir, "graph-a", saved.id)).toBeNull();
  });

  it("prunes only the evicted, well-formed ids", async () => {
    const a = await writeEvidence(dir, "graph-a", PNG);
    const b = await writeEvidence(dir, "graph-a", PNG);
    expect(await pruneNodeEvidence(dir, "graph-a", [a.id, "../x", "nope"])).toEqual([a.id]);
    expect(await readEvidence(dir, "graph-a", a.id)).toBeNull();
    expect(await readEvidence(dir, "graph-a", b.id)).not.toBeNull();
  });

  it("sweeps orphans but keeps every referenced file", async () => {
    const a = await writeEvidence(dir, "graph-a", PNG);
    const b = await writeEvidence(dir, "graph-a", PNG);
    const old = new Date(Date.now() - 2 * SWEEP_MIN_AGE_MS);
    for (const name of readdirSync(evidenceDir(dir, "graph-a"))) utimesSync(join(evidenceDir(dir, "graph-a"), name), old, old);
    expect(await sweepOrphanEvidence(dir, "graph-a", new Set([a.id]))).toEqual([b.id]);
    expect(await readEvidence(dir, "graph-a", a.id)).not.toBeNull();
    expect(await readEvidence(dir, "graph-a", b.id)).toBeNull();
    // no evidence dir yet is not an error
    expect(await sweepOrphanEvidence(dir, "graph-b", new Set())).toEqual([]);
  });

  it("keeps fresh files and crash .tmp leftovers until they age past the threshold, then sweeps both", async () => {
    const folder = evidenceDir(dir, "graph-a");
    const fresh = await writeEvidence(dir, "graph-a", PNG);
    // A file just written whose run-state record is not committed yet, and a crash leftover of writeBinaryAtomic.
    const crashTmp = `${folder}/${fresh.id}.png.0123456789abcdef.tmp`;
    writeFileSync(crashTmp, "half");
    expect(await sweepOrphanEvidence(dir, "graph-a", new Set())).toEqual([]);
    expect(readdirSync(folder).sort()).toEqual([crashTmp.split("/").pop(), `${fresh.id}.png`].sort());
    const old = new Date(Date.now() - 2 * SWEEP_MIN_AGE_MS);
    for (const name of readdirSync(folder)) utimesSync(join(folder, name), old, old);
    expect(await sweepOrphanEvidence(dir, "graph-a", new Set())).toEqual([fresh.id]);
    expect(readdirSync(folder)).toEqual([]);
  });

  it("refuses a graph name that could escape the data dir", async () => {
    await expect(writeEvidence(dir, "../graph-a", PNG)).rejects.toThrow(/bad graph name/);
    await expect(sweepOrphanEvidence(dir, "../x", new Set())).rejects.toThrow(/bad graph name/);
  });
});
