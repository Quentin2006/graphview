// C7: proposal history persistence (server) + the Architect prompt's structured-format instructions.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProposeHandler, discardProposal, MAX_PROPOSAL_HISTORY, readProposalHistory, writeArchitect } from "./architect.ts";
import { architectPrompt } from "./engine/prompt.ts";
import { projectDataDir } from "./engine/paths.ts";
import { validGraph } from "./testing/faux.ts";

let dir: string;
let dataDir: string;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "planning-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  dir = mkdtempSync(join(tmpdir(), "planning-proj-"));
  mkdirSync(join(dir, ".graph", "g"), { recursive: true });
  writeFileSync(join(dir, ".graph", "g", "graph.json"), `${JSON.stringify(validGraph("g"), null, 2)}\n`);
  await writeArchitect(dir, "g", { conversationId: 7, goal: "x", model: "fx/big" });
});
afterEach(() => { delete process.env.GRAPHVIEW_DATA_DIR; });

describe("proposal history", () => {
  it("records every proposal per graph, oldest first, and survives discard", async () => {
    expect(await readProposalHistory(dir, "g")).toEqual([]);
    expect((await createProposeHandler(dir)(7, { ...validGraph("g"), goal: "first" })).ok).toBe(true);
    expect((await createProposeHandler(dir)(7, { ...validGraph("g"), goal: "second" })).ok).toBe(true);
    let history = await readProposalHistory(dir, "g");
    expect(history.map((p) => p.graph.goal)).toEqual(["first", "second"]);
    expect(history[0]!.diff.length).toBeGreaterThan(0);

    expect(await discardProposal(dir, "g", null)).toBe(true);
    history = await readProposalHistory(dir, "g");
    expect(history.map((p) => p.graph.goal)).toEqual(["first", "second"]);
  });

  it("does not record rejected proposals and tolerates a corrupt history file", async () => {
    expect((await createProposeHandler(dir)(7, { nope: true })).ok).toBe(false);
    expect(await readProposalHistory(dir, "g")).toEqual([]);
    const path = join(projectDataDir(dir), "graphs", "g", "proposal-history.json");
    writeFileSync(path, "{corrupt");
    expect(await readProposalHistory(dir, "g")).toEqual([]);
    // A corrupt file is overwritten by the next good proposal, not fatal to it.
    expect((await createProposeHandler(dir)(7, { ...validGraph("g"), goal: "recovered" })).ok).toBe(true);
    expect((await readProposalHistory(dir, "g")).map((p) => p.graph.goal)).toEqual(["recovered"]);
  });

  it("caps the history, dropping the oldest entries", async () => {
    for (let i = 0; i < MAX_PROPOSAL_HISTORY + 3; i++) {
      expect((await createProposeHandler(dir)(7, { ...validGraph("g"), goal: `p${i}` })).ok).toBe(true);
    }
    const history = await readProposalHistory(dir, "g");
    expect(history).toHaveLength(MAX_PROPOSAL_HISTORY);
    expect(history[0]!.graph.goal).toBe("p3");
    expect(history.at(-1)!.graph.goal).toBe(`p${MAX_PROPOSAL_HISTORY + 2}`);
  });
});

describe("architect prompt", () => {
  it("tells the Architect the structured questions format", () => {
    const prompt = architectPrompt("g");
    expect(prompt).toContain("graphview-questions");
    expect(prompt).toContain('"questions"');
    expect(prompt).toContain("wait for the answer before proposing");
  });
});
