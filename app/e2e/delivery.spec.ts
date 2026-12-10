import { test, expect } from "./support/test.ts";
import { execFileSync } from "node:child_process";
import { qaMergeAll, qaPick, qaMilestone } from "./support/graphs.ts";

const tree = (projectDir: string) => execFileSync("git", ["ls-tree", "--name-only", "main"], { cwd: projectDir, encoding: "utf8" }).trim().split("\n");

test.describe("Git delivery", () => {
  test("merge-all delivers both files through a single graph-level PR", async ({ api, createGraph, waitFor, server }) => {
    const name = await createGraph(qaMergeAll, "delivery-merge-all");
    await api.json(`/api/graphs/${encodeURIComponent(name)}/run`, { method: "POST" });
    const live = await waitFor(async () => (await api.json<any>(`/api/graphs/${encodeURIComponent(name)}`)).live,
      (v) => v?.status === "done" || v?.status === "attention", "merge-all run completion");
    expect(live.status, JSON.stringify(live.inbox)).toBe("done");
    expect(live.nodes.merge.status).toBe("done");
    expect(live.nodes.merge.summary).toMatch(/left\.md.*right\.md|right\.md.*left\.md/);
    expect(live.graphPr).toMatchObject({ backend: "local", state: "merged" });
    expect(tree(server.projectDir)).toEqual(expect.arrayContaining(["left.md", "right.md"]));
    expect(Object.values(live.nodes).filter((n: any) => n.graphPr)).toHaveLength(0);
  });

  test("agent and user pick-one joins merge only the chosen output", async ({ api, createGraph, waitFor, server }) => {
    const name = await createGraph(qaPick, "delivery-pick-one");
    await api.json(`/api/graphs/${encodeURIComponent(name)}/run`, { method: "POST" });
    const item = await waitFor(async () => (await api.json<any>(`/api/graphs/${name}`)).live?.inbox.find((i: any) => i.node === "user-pick" && i.kind === "question" && !i.resolved), Boolean, "user pick question");
    await api.json(`/api/graphs/${name}/nodes/user-pick/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ taskId: item.taskId, text: "user-a" }) });
    const live = await waitFor(async () => (await api.json<any>(`/api/graphs/${encodeURIComponent(name)}`)).live,
      (v) => v?.status === "done" || v?.status === "attention", "pick-one run completion");
    expect(live.status, JSON.stringify(live.inbox)).toBe("done");
    expect(live.nodes["agent-pick"].mergedBranches).toEqual(["pick-b"]);
    expect(live.nodes["user-pick"].mergedBranches).toEqual(["user-a"]);
    expect(live.nodes["agent-pick"].status).toBe("done");
    expect(live.nodes["user-pick"].status).toBe("done");
    const files = tree(server.projectDir);
    expect(files).toEqual(expect.arrayContaining(["choice-b.md", "user-a.md"]));
    expect(files).not.toContain("choice-a.md");
    expect(files).not.toContain("user-b.md");
  });

  test("milestone approval on and off delivers the expected final graph tree", async ({ api, createGraph, waitFor, server }) => {
    const headers = { "content-type": "application/json" };
    for (const mergeNeedsApproval of [true, false]) {
      const mode = mergeNeedsApproval ? "on" : "off";
      const output = `finish-${mode}.md`;
      const graph = {
        ...qaMilestone,
        nodes: qaMilestone.nodes.map((node) => node.id === "finish" ? {
          ...node, prompt: `DIRECTIVE: WRITE ${output}|Review ${mode}; SUBMIT`, output: { files: [output], summary: true as const },
        } : node),
        edges: [{ from: "seed", to: "finish", label: "seed.md" }, { from: "finish", to: "review-gate", label: output }],
      };
      const name = await createGraph(graph, `delivery-milestone-${mode}`);
      await api.json("/api/settings/run", { method: "PUT", headers, body: JSON.stringify({ mergeNeedsApproval }) });
      await api.json(`/api/graphs/${name}/run`, { method: "POST" });
      const view = async () => (await api.json<any>(`/api/graphs/${name}`)).live;
      if (mergeNeedsApproval) {
        const held = await waitFor(async () => (await view())?.inbox.find((i: any) => i.kind === "held" && i.reason === "graph PR merge" && !i.resolved), Boolean);
        expect((await view()).graphPr?.state).toBe("open");
        expect(tree(server.projectDir)).not.toContain(output);
        await api.json(`/api/graphs/${name}/nodes/review-gate/held`, { method: "POST", headers, body: JSON.stringify({ taskId: held.taskId, allow: true }) });
      }
      const live = await waitFor(view, (run) => run?.status === "done" || run?.status === "attention", "milestone run completion");
      expect(live.status, JSON.stringify(live.inbox)).toBe("done");
      expect(live.graphPr?.state).toBe("merged");
      expect(live.nodes["review-gate"].status).toBe("done");
      expect(live.inbox.filter((i: any) => i.reason === "graph PR merge")).toHaveLength(mergeNeedsApproval ? 1 : 0);
      expect(tree(server.projectDir)).toEqual(expect.arrayContaining(["seed.md", output]));
    }
  });
});
