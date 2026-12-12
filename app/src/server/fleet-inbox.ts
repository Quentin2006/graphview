// Fleet "needs you" aggregation: one item list across every project this server serves.
// Per-project pieces are read the same way the sidebar list reads them (graph folders on disk,
// the engine's run view, pending proposals); failures degrade to "skip that graph", never a 500.

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { listArchitectNames, readProposal } from "./architect.ts";
import { isReservedGraphName } from "./engine/titles.ts";
import type { Engine } from "./engine/engine.ts";
import { readJson } from "./fsutil.ts";
import type { SkillStore } from "./skills.ts";
import { loadGraph } from "../shared/validate.ts";
import { collectFleetItems, type FleetGraphInput, type FleetItem } from "../shared/fleetInbox.ts";
import type { ProjectSummary } from "../shared/projects.ts";

export interface FleetProjectHandle { summary: ProjectSummary; projectDir: string; engine: Engine | null }

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

async function graphNames(projectDir: string): Promise<string[]> {
  const names = new Set<string>();
  try {
    for (const d of await readdir(join(projectDir, ".graph"), { withFileTypes: true })) if (d.isDirectory()) names.add(d.name);
  } catch {}
  for (const name of await listArchitectNames(projectDir).catch(() => [])) names.add(name);
  return [...names].filter((n) => NAME_RE.test(n) && !isReservedGraphName(n)).sort();
}

/** The fleet inbox across `handles` (already scope-filtered by the caller). */
export async function collectFleetInbox(
  handles: readonly FleetProjectHandle[],
  skills: Pick<SkillStore, "listSkillProposals">,
): Promise<FleetItem[]> {
  const inputs: FleetGraphInput[] = [];
  for (const h of handles) {
    for (const name of await graphNames(h.projectDir)) {
      try {
        const meta = await readJson<Record<string, unknown>>(join(h.projectDir, ".graph", name, "meta.json")).catch(() => null);
        const title = typeof meta?.title === "string" ? meta.title.trim() || undefined : undefined;
        const raw = await readJson<unknown>(join(h.projectDir, ".graph", name, "graph.json")).catch(() => null);
        const loaded = raw ? loadGraph(raw) : null;
        const proposal = await readProposal(h.projectDir, name).catch(() => null);
        const skillProposals = await skills.listSkillProposals(h.projectDir, name).catch(() => []);
        if (!loaded?.graph && !proposal && !skillProposals.length) continue; // not a graph folder
        let live = null;
        if (h.engine && !loaded?.legacy) {
          try {
            live = await (h.engine.run.sidebarView?.(name) ?? h.engine.run.runView(name)).catch(() => null);
          } catch { live = null; }
        }
        inputs.push({
          projectId: h.summary.id, projectName: h.summary.name, graph: name, title,
          live: loaded?.legacy ? null : live,
          ...(loaded?.legacy ? { legacy: true } : {}),
          proposal: proposal ? { createdAt: proposal.createdAt } : null,
          skillProposals: skillProposals.map((p) => ({ id: p.id, createdAt: p.createdAt, skill: p.skill })),
          nodeTitles: Object.fromEntries((loaded?.graph?.nodes ?? []).map((n) => [n.id, n.title])),
        });
      } catch { /* one unreadable graph must not blank the fleet inbox */ }
    }
  }
  return collectFleetItems(inputs);
}
