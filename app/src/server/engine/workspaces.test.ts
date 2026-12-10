import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { projectId } from "./paths.ts";
import { laneDir } from "./workspaces.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const EXPANDED = "~/.local/share/graphview/<project id>/lanes/<project id>/<graph>/<lane>";

describe("lane clone path (Q-13)", () => {
  it("laneDir joins dataDir (per-project dir), lanes, project id, graph, lane", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "graphview-q13-"));
    const id = projectId(projectDir);
    // Production dataDir is projectDataDir(projectDir) = <dataRoot>/<id>.
    const dataDir = join("/home/user/.local/share/graphview", id);
    expect(laneDir(dataDir, projectDir, "my-graph", "lane-1")).toBe(
      join(dataDir, "lanes", id, "my-graph", "lane-1"),
    );
  });

  it("README and LaneInfo comment spell out both project-id segments", () => {
    const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
    expect(readme).toContain(EXPANDED);
    expect(readme).not.toContain("~/.local/share/graphview/<project hash>/lanes/<graph>/<lane>");

    const runstate = readFileSync(join(repoRoot, "app/src/shared/runstate.ts"), "utf8");
    expect(runstate).toContain(EXPANDED);
  });
});
