import { test, expect } from "./support/test.ts";

// Regression Q-180: a failed graph-list load used to leave the main pane on
// "Loading graphs…" forever because only the sidebar surfaced the error.
test("failed graph-list load shows an error and Retry in the main pane", async ({ page, createGraph }) => {
  const graphName = await createGraph("qa-handoff");
  await page.evaluate(() => localStorage.removeItem("graphview:current"));
  await page.route("**/api/projects/*/graphs", (route) => route.abort());
  await page.reload();

  const main = page.locator(".maincol");
  await expect(main.getByRole("heading", { name: "Could not load graphs" })).toBeVisible();
  await expect(main.getByText("Loading graphs…")).toHaveCount(0);

  await page.unroute("**/api/projects/*/graphs");
  await main.getByRole("button", { name: "Retry" }).click();
  await expect(main.getByRole("heading", { name: "Could not load graphs" })).toHaveCount(0);
  await expect(page.getByText(graphName, { exact: true }).first()).toBeVisible();
});
