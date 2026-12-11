import { test, expect } from "./support/test.ts";

// Q-179: a failed projects load must keep showing the retry state after the 6s header
// error strip expires, instead of falling back to a permanent "Loading…".
test("a failed projects load keeps its retry state after the error strip expires", async ({ page }) => {
  await page.route("**/api/projects", (route) => route.abort("failed"));
  await page.reload();

  await expect(page.getByRole("heading", { name: "Could not load projects" })).toBeVisible();
  // The header strip auto-expires after 6s; wait past it.
  await page.waitForTimeout(7_000);
  await expect(page.getByRole("heading", { name: "Could not load projects" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" }).first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Loading…" })).toHaveCount(0);

  // Retry after the server is reachable again recovers the normal UI.
  await page.unroute("**/api/projects");
  await page.getByRole("button", { name: "Retry" }).first().click();
  await expect(page.getByRole("heading", { name: "Could not load projects" })).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Projects and activity" })).toBeVisible();
});
