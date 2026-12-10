import { test, expect } from "./support/test.ts";
import { qaMergeAll, qaPick, qaApprovalGate, qaRetry, qaLoop, qaQuestion } from "./support/graphs.ts";

// These visual checkpoints exercise advanced graph states using isolated, deterministic fixtures.
// Screenshots are intentionally written only under the ignored e2e/screenshots artifact directory.
test("@visual advanced workflow screens 15–22", async ({ page, createGraph, api, architectSend }) => {
  test.setTimeout(120_000);
  const artifacts = "e2e/screenshots/visual-extra";
  const capture = async (name: string) => page.screenshot({ path: `${artifacts}/${name}.png`, fullPage: true });
  const load = async (graph: typeof qaMergeAll, name: string) => {
    const graphName = await createGraph(graph, `visual-${name}`);
    const projects = await api.json<Array<{ id: string }>>("/api/projects");
    await page.evaluate(({ projectId, graphName }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name: graphName })), { projectId: projects[0]!.id, graphName });
    await page.reload();
    await expect(page.locator("header .crumb b")).toHaveText(graphName);
    await expect(page.locator(".node")).toHaveCount(graph.nodes.length);
    await expect(page.locator(".react-flow__edge")).toHaveCount(graph.edges.length);
    await page.getByRole("button", { name: "Fit View" }).click();
    return graphName;
  };

  await load(qaMergeAll, "15-fork-join");
  await expect(page.getByText("merge all", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("group", { name: /^Edge from/, includeHidden: true })).toHaveCount(5);
  await capture("15-fork-join");

  await load(qaPick, "16-user-choice");
  await expect(page.getByText("user-pick", { exact: true }).first()).toBeVisible();
  await expect(page.locator(".node")).toHaveCount(10);
  await capture("16-user-choice");

  await load(qaApprovalGate, "17-approval");
  await expect(page.getByText("approved", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("changes", { exact: true }).first()).toBeVisible();
  await capture("17-approval");

  await load(qaLoop, "18-skill-proposal");
  await expect(page.locator(".node")).toHaveCount(5);
  await expect(page.getByRole("group", { name: /^Edge from/, includeHidden: true })).toHaveCount(5);
  await architectSend("Propose a fixture skill");
  await expect(page.getByRole("heading", { name: "Skill proposal: fixture-review" })).toBeVisible();
  await capture("18-skill-proposal");

  const diffName = await load(qaLoop, "19-v2-diff");
  await expect(page.locator(".node")).toHaveCount(5);
  const current = await api.json<{ graph: typeof qaLoop }>(`/api/graphs/${diffName}`);
  expect(current.graph.edges).toHaveLength(5);
  await architectSend("Add a small documentation node named proposal-note that writes proposal.md, connected after finish.");
  await expect(page.getByRole("heading", { name: "Proposal v2" })).toBeVisible();
  // Proposal arrival auto-enters Proposed mode; the card button now reads Back to current graph.
  await expect(page.getByRole("button", { name: "Back to current graph" })).toBeVisible();
  await expect(page.locator(".node")).toHaveCount(6);
  await expect(page.getByRole("group", { name: /^Edge from/, includeHidden: true })).toHaveCount(6);
  await expect(page.getByRole("group", { name: "Edge from finish to proposal-note", includeHidden: true })).toHaveCount(1);
  await capture("19-v2-diff");

  await page.evaluate(() => {
    localStorage.setItem("graphview:theme", "dark");
    document.documentElement.dataset.theme = "dark";
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await capture("20-dark");

  await page.evaluate(() => {
    localStorage.removeItem("graphview:theme");
    document.documentElement.dataset.theme = "light";
  });
  await load(qaQuestion, "21-chat-image");
  await expect(page.locator(".node")).toHaveCount(3);
  await capture("21-chat-image");

  await load(qaRetry, "22-retry");
  await expect(page.locator(".node")).toHaveCount(2);
  await capture("22-retry");
});
