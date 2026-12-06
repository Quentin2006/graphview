import { test, expect } from "./support/test.ts";
import { qaHandoff, qaLoop, qaPick } from "./support/graphs.ts";
import { catalogFor } from "./support/catalog.ts";

// First smoke is intentionally narrow: exercise the production build and foundational fixture
// contracts before extending into lifecycle scenarios.
test("built UI, deterministic graph handoff, and catalog refresh fixtures", async ({ page, server, api, createGraph, waitFor, installCatalog, restartServer }) => {
  await server.assertHealthy();
  await expect(page.locator("body")).toContainText("Graphview");

  const name = await createGraph(qaHandoff, "smoke-handoff");
  await page.reload();
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await page.evaluate(({ projectId, graphName }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name: graphName })), { projectId: project.id, graphName: name });
  await page.reload();
  await expect(page.getByTitle("Hand a result through a linear chain", { exact: true })).toBeVisible();
  const stored = await api.json<{ graph: { nodes: Array<{ id: string }>; edges: Array<unknown> } }>(`/api/projects/${project.id}/graphs/${name}`);
  expect(stored.graph.nodes.map((n) => n.id)).toEqual(["seed", "draft", "review", "review-gate"]);
  expect(stored.graph.edges).toHaveLength(3);

  const loop = qaLoop.edges.filter((edge) => edge.from === "gate" && edge.to === "build");
  expect(loop).toHaveLength(1);
  expect(loop[0]).toMatchObject({ from: "gate", to: "build", route: "again" });
  expect(qaPick.nodes.find((node) => node.id === "agent-pick")?.join).toMatchObject({ mode: "pick-one", pickBy: "agent" });
  expect(qaPick.nodes.find((node) => node.id === "user-pick")?.join).toMatchObject({ mode: "pick-one", pickBy: "user" });

  const catalog = await installCatalog("initial");
  const catalogResponse = await page.evaluate(async () => {
    const response = await fetch("/api/models");
    return response.json();
  });
  expect(catalogResponse).toEqual(catalogFor("initial"));
  expect(catalog.requests).toBe(1);
  expect(catalogFor("added-text").map((model) => model.id)).toContain("text-new");
  expect(catalogFor("added-vision").find((model) => model.id === "vision-new")?.input).toEqual(["text", "image"]);
  await catalog.dispose();
  await restartServer();
  await expect(page.locator("body")).toContainText("Graphview");
});
