import { describe, expect, it } from "vitest";
import { analyzeLanes, laneEgress } from "./lanes.ts";
import type { Graph, GraphEdge, GraphNode } from "./types.ts";

const node = (id: string): GraphNode => ({
  id, title: id, prompt: "", input: { files: [] }, output: { files: [`${id}.md`], summary: true },
});
const edge = (from: string, to: string, fork = false): GraphEdge => ({ from, to, label: "x", ...(fork ? { fork: true } : {}) });
const graph = (ids: string[], edges: GraphEdge[], name = "g"): Graph => ({
  name, goal: "goal", version: 1,  nodes: ids.map(node), edges,
});
const chains = (g: Graph) => analyzeLanes(g).lanes.map((l) => l.nodes);

describe("laneEgress", () => {
  const chain = (patch: Array<Partial<GraphNode>>, name = "g"): Graph => {
    const g = graph(["a", "b"], [edge("a", "b")], name);
    patch.forEach((p, i) => { if (p) g.nodes[i] = { ...g.nodes[i]!, ...p }; });
    return g;
  };
  const allow = (hosts: string[]) => ({ mode: "allowlist" as const, hosts, why: "needs the registry" });

  it("is open by default", () => {
    expect(laneEgress(chain([{}]), "a")).toEqual({ mode: "open" });
  });

  it("offline wins over allowlist in the same lane", () => {
    expect(laneEgress(chain([{ egress: allow(["example.com"]) }, { egress: { mode: "offline" } }]), "a")).toEqual({ mode: "offline" });
    expect(laneEgress(chain([{ egress: { mode: "offline" } }, { egress: allow(["example.com"]) }]), "a")).toEqual({ mode: "offline" });
  });

  it("unions, normalises, dedupes and sorts allowlist hosts", () => {
    const g = chain([
      { egress: allow(["b.example.com", "A.example.com:443"]) },
      { egress: allow(["a.example.com", "*.Example.org:8443", "a.example.com:443"]) },
    ]);
    expect(laneEgress(g, "a")).toEqual({ mode: "allowlist", hosts: ["*.example.org:8443", "a.example.com", "a.example.com:443", "b.example.com"] });
  });

  it("turns open plus allowlist into allowlist", () => {
    expect(laneEgress(chain([{}, { egress: allow(["example.com"]) }]), "a")).toEqual({ mode: "allowlist", hosts: ["example.com"] });
  });

  it("only reads the nodes of the requested lane", () => {
    const g = graph(["a", "b", "c"], [edge("a", "b"), edge("a", "c")]);
    g.nodes[2] = { ...g.nodes[2]!, egress: { mode: "offline" } };
    expect(laneEgress(g, "b")).toEqual({ mode: "open" });
    expect(laneEgress(g, "c")).toEqual({ mode: "offline" });
  });

  it("throws on malformed data", () => {
    expect(() => laneEgress(chain([{ egress: allow(["http://example.com"]) }]), "a")).toThrow(/malformed egress host/);
    expect(() => laneEgress(chain([{ egress: allow(["127.1"]) }]), "a")).toThrow(/malformed egress host/);
    expect(() => laneEgress(chain([{ egress: allow([]) }]), "a")).toThrow(/malformed egress/);
    expect(() => laneEgress(chain([{ egress: { mode: "weird" } as any }]), "a")).toThrow(/malformed egress/);
  });

  it("throws on a non-open policy on a host-isolation node", () => {
    expect(() => laneEgress(chain([{ isolation: "host", egress: { mode: "offline" } }]), "a")).toThrow(/only enforceable in containers/);
    expect(laneEgress(chain([{ isolation: "host", egress: { mode: "open" } }]), "a")).toEqual({ mode: "open" });
  });
});

describe("analyzeLanes", () => {
  it("keeps a simple chain in one lane", () => {
    const g = graph(["a", "b", "c"], [edge("a", "b"), edge("b", "c")]);
    const a = analyzeLanes(g);
    expect(a.lanes).toEqual([{
      id: "a", nodes: ["a", "b", "c"], base: "gv/g", target: "gv/g", parentLanes: [],
    }]);
    expect(a.laneOf).toEqual({ a: "a", b: "a", c: "a" });
  });

  it("splits a divergence (a -> b -> c, b -> d) into three lanes", () => {
    const g = graph(["a", "b", "c", "d"], [edge("a", "b"), edge("b", "c"), edge("b", "d")]);
    const a = analyzeLanes(g);
    expect(chains(g)).toEqual([["a", "b"], ["c"], ["d"]]);
    expect(a.lanes.map((l) => l.id)).toEqual(["a", "c", "d"]);
    expect(a.lanes[1]!.parentLanes).toEqual(["a"]);
    expect(a.lanes[2]!.parentLanes).toEqual(["a"]);
  });

  it("gives plain parallel siblings separate lanes with no shared nodes", () => {
    const g = graph(["a", "b", "c"], [edge("a", "b"), edge("a", "c")]);
    expect(chains(g)).toEqual([["a"], ["b"], ["c"]]);
    const a = analyzeLanes(g);
    expect(a.lanes.map((l) => l.id)).toEqual(["a", "b", "c"]);
  });

  it("handles a diamond join: the join node starts its own lane with both parents", () => {
    const g = graph(["a", "b", "c", "j", "z"], [
      edge("a", "b"), edge("a", "c"), edge("b", "j"), edge("c", "j"), edge("j", "z"),
    ]);
    expect(chains(g)).toEqual([["a"], ["b"], ["c"], ["j", "z"]]);
    const a = analyzeLanes(g);
    expect(a.lanes[3]!.parentLanes).toEqual(["b", "c"]);
  });

  it("handles several parents from three independent sources", () => {
    const g = graph(["a", "b", "c", "j"], [edge("a", "j"), edge("b", "j"), edge("c", "j")]);
    expect(chains(g)).toEqual([["a"], ["b"], ["c"], ["j"]]);
    const a = analyzeLanes(g);
    expect(a.lanes[3]!.parentLanes).toEqual(["a", "b", "c"]);
  });

  it("gives fork targets their own lanes without duplicating the source node", () => {
    const g = graph(["a", "b", "c", "j"], [
      edge("a", "b", true), edge("a", "c", true), edge("b", "j"), edge("c", "j"),
    ]);
    g.nodes[3] = { ...g.nodes[3]!, kind: "join", join: { mode: "merge-all" } };
    const a = analyzeLanes(g);
    expect(a.lanes.map((l) => l.nodes)).toEqual([["a"], ["b"], ["c"], ["j"]]);
    const b = a.lanes.find((l) => l.forkRoot === "b")!;
    const c = a.lanes.find((l) => l.forkRoot === "c")!;
    expect(b.base).toBe("gv/g/f/b");
    expect(c.target).toBe("gv/g/f/c");
    expect(b.forkSource).toBe("a");
    expect(c.parentForkLane).toBe("a");
    expect(a.lanes.find((l) => l.nodes[0] === "a")!.base).toBe("gv/g");
    expect(a.lanes.filter((l) => l.nodes.includes("j")).every((l) => l.base === "gv/g")).toBe(true);
  });

  it("keeps a chain inside a fork on the fork branch", () => {
    const g = graph(["a", "b", "b2", "c", "j"], [
      edge("a", "b", true), edge("b", "b2"), edge("a", "c", true), edge("b2", "j"), edge("c", "j"),
    ]);
    const a = analyzeLanes(g);
    expect(a.lanes.find((l) => l.nodes.includes("b2"))!.base).toBe("gv/g/f/b");
    expect(a.lanes.find((l) => l.nodes.includes("b2"))!.forkRoot).toBe("b");
  });

  it("handles a nested fork with an inner join before the outer join", () => {
    const g = graph(["a", "b1", "b2", "c1", "c2", "inner", "outer"], [
      edge("a", "b1", true), edge("a", "b2", true),
      edge("b1", "c1", true), edge("b1", "c2", true),
      edge("c1", "inner"), edge("c2", "inner"), edge("inner", "outer"), edge("b2", "outer"),
    ]);
    g.nodes[5] = { ...g.nodes[5]!, kind: "join", join: { mode: "merge-all" } };
    g.nodes[6] = { ...g.nodes[6]!, kind: "join", join: { mode: "merge-all" } };
    const a = analyzeLanes(g);
    const c1 = a.lanes.find((l) => l.forkRoot === "c1")!;
    const b1 = a.lanes.find((l) => l.forkRoot === "b1")!;
    expect(c1.base).toBe("gv/g/f/c1");
    expect(c1.forkSource).toBe("b1");
    expect(c1.parentForkLane).toBe("b1");
    expect(b1.parentForkLane).toBe("a");
    expect(a.lanes.find((l) => l.nodes.includes("inner"))!.base).toBe("gv/g/f/b1");
    expect(a.lanes.find((l) => l.nodes.includes("outer"))!.base).toBe("gv/g");
  });

  it("treats condition route edges as ordinary edges (skipped routes need no lane)", () => {
    const g: Graph = graph(["test", "cond", "pass", "fail", "final"], [
      edge("test", "cond"),
      { from: "cond", to: "pass", label: "yes", route: "pass" },
      { from: "cond", to: "fail", label: "no", route: "fail" },
      edge("pass", "final"), edge("fail", "final"),
    ]);
    g.nodes[1] = { ...g.nodes[1]!, kind: "condition", condition: { routes: [{ name: "pass", description: "p" }, { name: "fail", description: "f" }] } };
    const a = analyzeLanes(g);
    expect(chains(g)).toEqual([["test", "cond"], ["pass"], ["fail"], ["final"]]);
    expect(a.laneOf.pass).not.toBe(a.laneOf.fail);
  });

  it("uses stable slug ids with numeric suffixes on collision", () => {
    const g = graph(["a", "A", "a-2"], []);
    const a = analyzeLanes(g);
    expect(a.lanes.map((l) => l.id)).toEqual(["a", "a-2", "a-2-2"]);
  });

  it("returns no lanes for an empty graph and one lane for a single node", () => {
    expect(analyzeLanes(graph([], [])).lanes).toEqual([]);
    expect(chains(graph(["solo"], []))).toEqual([["solo"]]);
  });

  it("deduplicates repeated edges and is deterministic", () => {
    const g = graph(["a", "b"], [edge("a", "b"), edge("a", "b")]);
    expect(analyzeLanes(g)).toEqual(analyzeLanes(g));
    expect(chains(g)).toEqual([["a", "b"]]);
    expect(analyzeLanes(g).lanes).toEqual(analyzeLanes({ ...g, edges: [edge("a", "b")] }).lanes);
  });
});
