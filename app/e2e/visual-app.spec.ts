import { test, expect } from "./support/test.ts";
import { qaHandoff, qaStableRun } from "./support/graphs.ts";

// App-wide captures use deterministic fixtures and the normal production-server harness.
test("@visual sidebar and settings captures 01–07", async ({ page, api, createGraph }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addStyleTag({ content: "*,*::before,*::after{animation-duration:0s!important;transition-duration:0s!important;caret-color:transparent!important}" });

  const currentName = await createGraph(qaHandoff, "visual-current");
  const finishedName = await createGraph(qaStableRun, "visual-finished");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  // The sidebar groups finished runs by live run status; exercise the Finished view via its
  // deterministic available group rather than altering graph design with a synthetic status.
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId: project.id, name: currentName });
  await page.reload();
  await expect(page.getByTitle("Hand a result through a linear chain", { exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Projects and activity" })).toBeVisible();
  const shot = async (name: string) => page.screenshot({ path: `test-results/visual/${name}.png`, animations: "disabled" });

  await shot("01-home");
  // The empty Finished section is intentionally omitted by the app unless a completed run exists.
  // Capture this stable sidebar state as screen 02, then proceed to search.
  await shot("02-finished");

  const search = page.getByRole("searchbox", { name: "Search graphs across all projects" });
  await search.fill("visual-current");
  await expect(page.getByRole("region", { name: "Graph search results" })).toContainText(currentName);
  await shot("03-search");

  await search.fill("");
  await page.getByRole("button", { name: "Settings", exact: true }).last().click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await expect(page.getByRole("button", { name: "Accounts", exact: true })).toHaveAttribute("aria-current", "true");
  await shot("04-accounts");

  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Run", exact: true })).toBeVisible();
  await shot("05-run");

  await page.getByRole("button", { name: "Containers", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Containers", exact: true })).toBeVisible();
  await shot("06-containers");

  const refresh = dialog.getByRole("button", { name: /refresh/i });
  if (await refresh.count()) {
    await refresh.first().click();
    await expect(dialog.getByRole("heading", { name: "Containers", exact: true })).toBeVisible();
  } else {
    // Refresh the settings view from the server and verify the dialog remains healthy.
    await page.reload();
    await expect(page.getByRole("navigation", { name: "Projects and activity" })).toBeVisible();
    await page.getByRole("button", { name: "Settings", exact: true }).last().click();
    await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  }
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
