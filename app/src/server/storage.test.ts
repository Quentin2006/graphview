import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireFileLock } from "./engine/filelock.ts";
import { projectId } from "./engine/paths.ts";
import { cleanupPlanToken, collectOrphanedProjectData, storageReport } from "./storage.ts";
import type { ProjectSummary } from "../shared/projects.ts";

const plan = (cleanup: { id: string; bytes: number }[]) => ({ cleanup, cleanupToken: cleanupPlanToken(cleanup) });

const root = mkdtempSync(join(tmpdir(), "graphview-storage-"));
const project = mkdtempSync(join(tmpdir(), "graphview-storage-project-"));
const projectRow: ProjectSummary = { id: projectId(project), name: "project", path: project, isDefault: true, missing: false };
const projects = { list: async () => [projectRow] };

afterEach(() => {
  delete process.env.GRAPHVIEW_DATA_DIR;
  rmSync(root, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

describe("storage manager", () => {
  it("reports category sizes and removes only unlocked orphan project data after a dry run", async () => {
    process.env.GRAPHVIEW_DATA_DIR = root;
    const lane = join(root, projectRow.id, "lanes", projectRow.id, "graph", "lane", "file.txt");
    const upload = join(root, projectRow.id, "uploads", "upload.png");
    const checkpoint = join(root, projectRow.id, "lanes", projectRow.id, "graph", "lane", ".git", "objects", "pack", "pack.bin");
    const images = join(root, projectRow.id, "images", "podman", "tag", "built");
    const database = join(root, projectRow.id, "graphview.sqlite");
    const orphan = join(root, "aaaaaaaaaaaaaaaa", "uploads", "old.png");
    const locked = join(root, "bbbbbbbbbbbbbbbb");
    const paused = join(root, "cccccccccccccccc");
    for (const [path, bytes] of [[lane, 5], [upload, 3], [checkpoint, 7], [images, 2], [database, 4], [orphan, 11]] as const) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, Buffer.alloc(bytes));
    }
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "graphview.lock"), "active");
    writeFileSync(join(locked, "held.bin"), "paused run");
    mkdirSync(paused, { recursive: true });
    writeFileSync(join(paused, "graphview.sqlite"), "r");
    const pausedCheckpoint = join(paused, "lanes", "graph", "lane", ".git", "objects", "current");
    mkdirSync(join(pausedCheckpoint, ".."), { recursive: true });
    writeFileSync(pausedCheckpoint, "checkpoint");

    const before = await storageReport(projects);
    expect(before.bytes).toMatchObject({ lanes: 5, uploads: 3, images: 2, checkpoints: 7, databases: 4, orphanedProjects: 38 });
    expect(before.graphs).toEqual([{ projectId: projectRow.id, graph: "graph", bytes: 5 }]);
    expect(before.cleanup).toEqual([{ id: "aaaaaaaaaaaaaaaa", bytes: 11 }]);
    const preview = await collectOrphanedProjectData(projects, true);
    expect(existsSync(orphan)).toBe(true);
    const after = await collectOrphanedProjectData(projects, false, plan(preview.cleanup));
    expect(after.bytes.orphanedProjects).toBe(27);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(join(locked, "held.bin"))).toBe(true);
    expect(existsSync(pausedCheckpoint)).toBe(true);
    expect(existsSync(lane)).toBe(true);
    expect(existsSync(checkpoint)).toBe(true);
  });

  it("preserves a missing registered project's data and counts it only once", async () => {
    process.env.GRAPHVIEW_DATA_DIR = root;
    const upload = join(root, projectRow.id, "uploads", "upload.png");
    mkdirSync(join(upload, ".."), { recursive: true });
    writeFileSync(upload, Buffer.alloc(10));

    const missingProject = { list: async () => [{ ...projectRow, path: join(root, "moved-project"), missing: true }] };
    const report = await storageReport(missingProject);
    expect(report.bytes.uploads).toBe(10);
    expect(report.bytes.orphanedProjects).toBe(0);
    expect(report.bytes.total).toBe(10);
    expect(report.cleanup).toEqual([]);

    await collectOrphanedProjectData(missingProject, false);
    expect(existsSync(upload)).toBe(true);
  });

  it("returns and logs what cleanup removed", async () => {
    process.env.GRAPHVIEW_DATA_DIR = root;
    const orphan = join(root, "aaaaaaaaaaaaaaaa", "uploads", "old.png");
    mkdirSync(join(orphan, ".."), { recursive: true });
    writeFileSync(orphan, Buffer.alloc(11));
    const logs: string[] = [];

    const after = await collectOrphanedProjectData(projects, false, plan([{ id: "aaaaaaaaaaaaaaaa", bytes: 11 }]), (message) => logs.push(message));
    expect(after.removed).toEqual([{ id: "aaaaaaaaaaaaaaaa", bytes: 11 }]);
    expect(after.errors).toEqual([]);
    expect(logs).toEqual([expect.stringContaining("aaaaaaaaaaaaaaaa (11 bytes)")]);
    expect(existsSync(orphan)).toBe(false);
  });

  it("skips an orphan that is re-registered during cleanup", async () => {
    process.env.GRAPHVIEW_DATA_DIR = root;
    const id = "aaaaaaaaaaaaaaaa";
    const file = join(root, id, "uploads", "old.png");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "orphaned");
    let calls = 0;
    const racing = {
      list: async (): Promise<ProjectSummary[]> => {
        calls++;
        return calls === 1 ? [{ ...projectRow, missing: true }] : [{ ...projectRow, id, path: "/does/not/exist", missing: false }];
      },
    };

    const after = await collectOrphanedProjectData(racing, false, plan([{ id, bytes: 8 }]), () => {});
    expect(after.removed).toEqual([]);
    expect(existsSync(file)).toBe(true);
  });

  it("skips an orphan whose engine takes the lock during cleanup", async () => {
    process.env.GRAPHVIEW_DATA_DIR = root;
    const id = "aaaaaaaaaaaaaaaa";
    const file = join(root, id, "uploads", "old.png");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "orphaned");
    let release: (() => Promise<void>) | undefined;
    let calls = 0;
    const racing = {
      list: async (): Promise<ProjectSummary[]> => {
        calls++;
        if (calls === 2) release = await acquireFileLock(join(root, id, "graphview.lock"));
        return [{ ...projectRow, missing: true }];
      },
    };

    try {
      const after = await collectOrphanedProjectData(racing, false, plan([{ id, bytes: 8 }]), () => {});
      expect(after.removed).toEqual([]);
      expect(existsSync(file)).toBe(true);
    } finally {
      await release?.();
    }
  });

  it("records a per-item delete failure and still removes the next orphan", async () => {
    process.env.GRAPHVIEW_DATA_DIR = root;
    const blocked = join(root, "aaaaaaaaaaaaaaaa", "blocked");
    mkdirSync(blocked, { recursive: true });
    writeFileSync(join(blocked, "file.bin"), "keep");
    chmodSync(blocked, 0o500);
    const good = join(root, "bbbbbbbbbbbbbbbb", "uploads", "old.png");
    mkdirSync(join(good, ".."), { recursive: true });
    writeFileSync(good, Buffer.alloc(3));

    try {
      const after = await collectOrphanedProjectData(projects, false, plan([{ id: "aaaaaaaaaaaaaaaa", bytes: 4 }, { id: "bbbbbbbbbbbbbbbb", bytes: 3 }]), () => {});
      expect(after.errors).toEqual([{ id: "aaaaaaaaaaaaaaaa", error: expect.any(String) }]);
      expect(after.removed).toEqual([{ id: "bbbbbbbbbbbbbbbb", bytes: 3 }]);
    } finally {
      chmodSync(blocked, 0o700);
    }
  });

  it("deletes only the orphan ids shown in the preview", async () => {
    process.env.GRAPHVIEW_DATA_DIR = root;
    const previewed = join(root, "aaaaaaaaaaaaaaaa", "uploads", "shown.png");
    mkdirSync(join(previewed, ".."), { recursive: true });
    writeFileSync(previewed, "previewed");
    const preview = await storageReport(projects);
    expect(preview.cleanup.map(({ id }) => id)).toEqual(["aaaaaaaaaaaaaaaa"]);

    const unpreviewed = join(root, "bbbbbbbbbbbbbbbb", "uploads", "new.png");
    mkdirSync(join(unpreviewed, ".."), { recursive: true });
    writeFileSync(unpreviewed, "arrived after preview");
    const after = await collectOrphanedProjectData(projects, false, plan(preview.cleanup), () => {});

    expect(after.removed.map(({ id }) => id)).toEqual(["aaaaaaaaaaaaaaaa"]);
    expect(existsSync(previewed)).toBe(false);
    expect(existsSync(unpreviewed)).toBe(true);
  });

  it("refuses to delete an orphan that changed after the preview", async () => {
    process.env.GRAPHVIEW_DATA_DIR = root;
    const id = "aaaaaaaaaaaaaaaa";
    const file = join(root, id, "uploads", "old.png");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "old");
    const preview = await storageReport(projects);
    expect(preview.cleanup).toEqual([{ id, bytes: 3 }]);
    writeFileSync(join(root, id, "uploads", "new.png"), "arrived after preview");

    const logs: string[] = [];
    const after = await collectOrphanedProjectData(projects, false, plan(preview.cleanup), (message) => logs.push(message));
    expect(after.removed).toEqual([]);
    expect(after.errors).toEqual([{ id, error: expect.stringContaining("changed since preview") }]);
    expect(existsSync(file)).toBe(true);
    expect(logs).toEqual([expect.stringContaining("kept orphaned project data")]);
  });

  it("rejects a plan whose token does not match its ids and sizes", async () => {
    process.env.GRAPHVIEW_DATA_DIR = root;
    const mismatched = { cleanup: [{ id: "aaaaaaaaaaaaaaaa", bytes: 1 }], cleanupToken: cleanupPlanToken([]) };
    await expect(collectOrphanedProjectData(projects, false, mismatched)).rejects.toThrow("does not match");
  });
});
