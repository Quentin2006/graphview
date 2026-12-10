import { test, expect } from "./support/test.ts";
import { qaHandoff } from "./support/graphs.ts";

// App-wide captures use deterministic fixtures and the normal production-server harness.
test("@visual sidebar and settings captures 01–07", async ({ page, api, createGraph, waitFor }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addStyleTag({ content: "*,*::before,*::after{animation-duration:0s!important;transition-duration:0s!important;caret-color:transparent!important}" });

  const currentName = await createGraph(qaHandoff, "visual-current");
  const finishedName = await createGraph(qaHandoff, "visual-finished");
  // Finish a real run so the sidebar's Settled shelf has a row to show in capture 02.
  await api.json(`/api/graphs/${finishedName}/run`, { method: "POST" });
  await waitFor(async () => (await api.json<any>(`/api/graphs/${finishedName}`)).live?.status, (status) => status === "done");
  await api.json(`/api/graphs/${finishedName}/finish`, { method: "POST" });
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId: project.id, name: currentName });
  await page.reload();
  await expect(page.getByTitle("Hand a result through a linear chain", { exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Projects and activity" })).toBeVisible();
  const shot = async (name: string) => page.screenshot({ path: `test-results/visual/${name}.png`, animations: "disabled" });

  const home = await shot("01-home");
  // Open the Settled shelf so 02 actually documents the finished graph, unlike 01.
  const shelf = page.getByRole("button", { name: "Settled" });
  await expect(shelf).toHaveAttribute("aria-expanded", "false");
  await shelf.click();
  await expect(shelf).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText(finishedName, { exact: true })).toBeVisible();
  const finished = await shot("02-finished");
  expect(finished.equals(home)).toBe(false);

  const search = page.getByRole("searchbox", { name: "Search graphs across all projects" });
  await search.fill("visual-current");
  await expect(page.getByRole("region", { name: "Graph search results" })).toContainText(currentName);
  await shot("03-search");

  await search.fill("");
  await page.getByRole("button", { name: "Settings", exact: true }).last().click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await expect(page.getByRole("tab", { name: "Models", exact: true })).toHaveAttribute("aria-selected", "true");
  await shot("04-accounts");

  await page.getByRole("tab", { name: "Run limits", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Run limits", exact: true })).toBeVisible();
  await shot("05-run");

  await page.getByRole("tab", { name: "Runtime & Git", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Runtime & Git", exact: true })).toBeVisible();
  await shot("06-containers");

  // The refresh control lives on the Models tab; require it, run it, and only then capture 07.
  await page.getByRole("tab", { name: "Models", exact: true }).click();
  const refresh = dialog.getByRole("button", { name: "Refresh models", exact: true });
  await expect(refresh).toHaveCount(1);
  const refreshed = page.waitForResponse((r) => r.url().endsWith("/api/models/refresh") && r.request().method() === "POST");
  await refresh.click();
  expect(await (await refreshed).json()).toMatchObject({
    providers: expect.arrayContaining([expect.objectContaining({ id: "fixture", status: "ok" })]),
  });
  await expect(dialog.getByText("Fixture Provider: 2 new (Fixture Text Small, Fixture Text Pro)", { exact: true })).toBeVisible();
  await shot("07-refresh-results");
});

test("@visual narrow layout smoke", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("button", { name: "Open sidebar" }).click();
  await expect(page.getByRole("navigation", { name: "Projects and activity" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Settings", exact: true }).last()).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).last().click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
});
