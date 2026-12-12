import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEditGraphHandler, createProposeHandler, createProposeSpecHandler, deleteGraphState, deleteSpecProposalIfUnchanged, readProposal, readSpecProposal, withSpecProposalLock, writeArchitect } from "./architect.ts";
import { withGraphLock } from "./graphlock.ts";
import type { Engine } from "./engine/engine.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let projectDir: string;
beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "graphview-spec-first-"));
  mkdirSync(join(projectDir, ".graph", "guide"), { recursive: true });
});
afterEach(() => rmSync(projectDir, { recursive: true, force: true }));

const spec = {
  requirements: [{ id: "R1", text: "Save a document" }],
  design: ["Write one markdown file"],
  tasks: [{ id: "T1", title: "Draft", description: "Write the document", requirements: ["R1"], dependsOn: [], outputs: ["draft.md"] }],
};

describe("Architect spec proposals", () => {
  it("persists a valid spec proposal only when spec-first mode is enabled", async () => {
    await writeArchitect(projectDir, "guide", { conversationId: 7, goal: "Write a guide", model: "provider/model", specFirst: true });
    const propose = createProposeSpecHandler(projectDir);
    expect(await propose(7, spec)).toMatchObject({ ok: true });
    expect(await readSpecProposal(projectDir, "guide")).toEqual(spec);
    expect(await propose(7, { ...spec, tasks: [{ ...spec.tasks[0], requirements: ["R9"] }] })).toMatchObject({ ok: false });
    expect(await readSpecProposal(projectDir, "guide")).toEqual(spec);
  });

  it("refuses spec proposals for a graph in ordinary mode", async () => {
    await writeArchitect(projectDir, "guide", { conversationId: 7, goal: "Write a guide", model: "provider/model" });
    expect(await createProposeSpecHandler(projectDir)(7, spec)).toMatchObject({ ok: false });
    expect(existsSync(join(projectDir, ".graph", "guide", "spec-proposal.json"))).toBe(false);
  });

  it("serializes propose_spec writes behind the spec-proposal lock approve/reject hold", async () => {
    await writeArchitect(projectDir, "guide", { conversationId: 7, goal: "Write a guide", model: "provider/model", specFirst: true });
    let release!: () => void;
    // Hold the lock exactly as POST spec/approve does (inside app.ts `keyed`) while it reads/compiles/deletes.
    const held = withSpecProposalLock(projectDir, "guide", () => new Promise<void>((resolve) => { release = resolve; }));
    const proposed = createProposeSpecHandler(projectDir)(7, spec);
    await sleep(50);
    expect(existsSync(join(projectDir, ".graph", "guide", "spec-proposal.json"))).toBe(false);
    release();
    await held;
    expect(await proposed).toMatchObject({ ok: true });
    expect(await readSpecProposal(projectDir, "guide")).toEqual(spec);
  });

  it("does not deadlock graph deletion against an in-flight propose_spec", async () => {
    await writeArchitect(projectDir, "guide", { conversationId: 7, goal: "Write a guide", model: "provider/model", specFirst: true });
    let release!: () => void;
    // DELETE /graphs/:name holds the graph lock for its whole handler (app.ts `keyed`).
    const held = withGraphLock(projectDir, "guide", () => new Promise<void>((resolve) => { release = resolve; }));
    const proposed = createProposeSpecHandler(projectDir)(7, spec);
    // Aborting the Architect (forgetGraph) waits for the in-flight propose_spec tool call.
    const engine = { forgetGraph: async () => { await proposed; } } as unknown as Engine;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("deleteGraphState deadlocked on the graph lock held during propose_spec")), 1000);
    });
    try {
      await expect(Promise.race([deleteGraphState(projectDir, "guide", engine), timeout])).resolves.toBeUndefined();
    } finally {
      clearTimeout(timer);
      release();
      await held;
    }
    expect(await proposed).toMatchObject({ ok: true });
  });

  it("only deletes the exact spec proposal it acted on", async () => {
    await writeArchitect(projectDir, "guide", { conversationId: 7, goal: "Write a guide", model: "provider/model", specFirst: true });
    const propose = createProposeSpecHandler(projectDir);
    expect(await propose(7, spec)).toMatchObject({ ok: true });
    const actedOn = await readSpecProposal(projectDir, "guide");
    const newer = { ...spec, design: ["A newer design"] };
    expect(await propose(7, newer)).toMatchObject({ ok: true });
    // A stale approve/reject must not delete the newer proposal that replaced the one it read.
    expect(await deleteSpecProposalIfUnchanged(projectDir, "guide", actedOn)).toBe(false);
    expect(await readSpecProposal(projectDir, "guide")).toEqual(newer);
    expect(await deleteSpecProposalIfUnchanged(projectDir, "guide", newer)).toBe(true);
    expect(await readSpecProposal(projectDir, "guide")).toBeNull();
  });

  it("blocks graph proposals and edits until spec-first approval writes spec.json", async () => {
    await writeArchitect(projectDir, "guide", { conversationId: 7, goal: "Write a guide", model: "provider/model", specFirst: true });
    const proposal = await createProposeHandler(projectDir)(7, {});
    expect(proposal).toMatchObject({ ok: false, text: expect.stringContaining("approved spec.json") });
    expect(await readProposal(projectDir, "guide")).toBeNull();

    const edit = await createEditGraphHandler(projectDir)("guide", {});
    expect(edit).toMatchObject({ ok: false, text: expect.stringContaining("approved spec.json") });
    expect(existsSync(join(projectDir, ".graph", "guide", "graph.json"))).toBe(false);
  });
});
