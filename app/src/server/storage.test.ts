import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectId } from "./engine/paths.ts";
import { collectOrphanedProjectData, storageReport } from "./storage.ts";
import type { ProjectSummary } from "../shared/projects.ts";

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
    await collectOrphanedProjectData(projects, true);
    expect(existsSync(orphan)).toBe(true);
    const after = await collectOrphanedProjectData(projects, false);
    expect(after.bytes.orphanedProjects).toBe(27);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(join(locked, "held.bin"))).toBe(true);
    expect(existsSync(pausedCheckpoint)).toBe(true);
    expect(existsSync(lane)).toBe(true);
    expect(existsSync(checkpoint)).toBe(true);
  });
});
