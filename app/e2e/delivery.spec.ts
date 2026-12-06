import { test, expect } from "./support/test.ts";
import { qaMergeAll, qaPick, qaMilestone } from "./support/graphs.ts";

test.describe("Git delivery", () => {
  test("merge-all delivers both files through a single graph-level PR", async ({ api, createGraph, waitFor }) => {
    const name = await createGraph(qaMergeAll, "delivery-merge-all");
    await api.json(`/api/graphs/${encodeURIComponent(name)}/run`, { method: "POST" });
    const live = await waitFor(async () => (await api.json<any>(`/api/graphs/${encodeURIComponent(name)}`)).live,
      (v) => v?.status === "done" || v?.status === "attention", "merge-all run completion");
    expect(live.status).toBe("done");
    expect(live.nodes.merge.status).toBe("done");
    expect(live.nodes.merge.summary).toMatch(/left\.md.*right\.md|right\.md.*left\.md/);
    expect(live.graphPr).toBeTruthy();
    expect(Object.values(live.nodes).filter((n: any) => n.graphPr)).toHaveLength(0);
  });

  test("agent and user pick-one joins merge only the chosen output", async ({ api, createGraph, waitFor }) => {
    const name = await createGraph(qaPick, "delivery-pick-one");
    await api.json(`/api/graphs/${encodeURIComponent(name)}/run`, { method: "POST" });
    const live = await waitFor(async () => (await api.json<any>(`/api/graphs/${encodeURIComponent(name)}`)).live,
      (v) => v?.status === "done" || v?.status === "attention", "pick-one run completion");
    expect(live.status).toBe("done");
    expect(live.nodes["agent-pick"].mergedBranches).toEqual(["pick-b"]);
    expect(live.nodes["user-pick"].mergedBranches).toEqual(["user-a"]);
    expect(live.nodes["agent-pick"].status).toBe("done");
    expect(live.nodes["user-pick"].status).toBe("done");
  });

  test("milestone approval on and off delivers the expected final graph tree", async ({ api, createGraph, waitFor }) => {
    const name = await createGraph(qaMilestone, "delivery-milestone");
    await api.json(`/api/graphs/${encodeURIComponent(name)}/run`, { method: "POST" });
    const live = await waitFor(async () => (await api.json<any>(`/api/graphs/${encodeURIComponent(name)}`)).live,
      (v) => v?.status === "done" || v?.status === "attention", "milestone run completion");
    expect(live.status).toBe("done");
    expect(live.graphPr?.state).toBe("merged");
    expect(live.nodes.review-gate.status).toBe("done");
  });
});
