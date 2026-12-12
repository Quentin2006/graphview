import { describe, expect, it } from "vitest";
import type { Graph, GraphNode } from "../../shared/types.ts";
import { definitionHash, selectSeedSet, seededOutputsCovered, type SeedNodeRecord } from "./lineage.ts";

const node = (id: string, prompt = id): GraphNode => ({
  id, title: id, prompt, input: { files: [] }, output: { files: [`${id}/**`], summary: true },
});
const graph: Graph = { name: "source", goal: "goal", version: 1, nodes: [node("a"), node("b"), node("c")], edges: [
  { from: "a", to: "b", label: "a to b" }, { from: "b", to: "c", label: "b to c" },
] };
const records = (): Record<string, SeedNodeRecord> => Object.fromEntries(graph.nodes.map((n, i) => [n.id, {
  status: "done", summary: `summary ${n.id}`, outputFiles: [`${n.id}/result.txt`],
  acceptedSha: `${String(i + 1).repeat(40)}`, defHash: definitionHash(n),
}]));

describe("continue lineage", () => {
  it("selects only the ancestor prefix through the requested node", () => {
    const result = selectSeedSet(graph, records(), "b");
    expect(result.seeds.map((s) => s.node.id)).toEqual(["a", "b"]);
    expect(result.dropped).toEqual([]);
  });

  it("cuts at edited definitions, failed records, and missing accepted tips", () => {
    const edited = records(); edited.b!.defHash = definitionHash(node("b", "edited"));
    expect(selectSeedSet(graph, edited, "c").seeds.map((s) => s.node.id)).toEqual(["a"]);
    const failed = records(); failed.b!.status = "failed";
    expect(selectSeedSet(graph, failed, "c").dropped).toEqual(["b", "c"]);
    const noTip = records(); noTip.b!.acceptedSha = null;
    expect(selectSeedSet(graph, noTip, "c").dropped).toEqual(["b", "c"]);
  });

  it("hashes definitions independent of object key order and checks seeded output coverage", () => {
    const original = node("x");
    const reordered = { output: original.output, prompt: original.prompt, title: original.title, input: original.input, id: original.id } as GraphNode;
    expect(definitionHash(original)).toBe(definitionHash(reordered));
    expect(seededOutputsCovered(original, ["x/file.txt"])).toBe(true);
    expect(seededOutputsCovered(original, ["outside/file.txt"])).toBe(false);
  });

  it("rejects a missing selected node", () => {
    expect(selectSeedSet(graph, records(), "unknown").error).toMatch(/unknown node/);
  });
});
