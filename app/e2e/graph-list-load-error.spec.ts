import { test, expect } from "./support/test.ts";
import { qaHandoff } from "./support/graphs.ts";

// Q-180: a failed graph-list load used to leave the main pane on "Loading graphs…" forever
// because the failure only reached the sidebar. The main pane must show the error and a Retry.
test("a failed graph-list load shows an error and Retry instead of loading forever", async ({ page, createGraph }) => {
  await createGraph(qaHandoff, "qa-list-failure");
  let fail = true;
  await page.route(/\/api\/projects\/[^/]+\/graphs$/, (route) => {
    if (fail && route.request().method() === "GET") return route.abort();
    return route.continue();
  });
  await page.reload();

  const main = page.locator(".maincol");
  await expect(main.getByRole("heading", { name: "Could not load graphs" })).toBeVisible();
  await expect(page.getByText("Loading graphs…", { exact: true })).toHaveCount(0);

  fail = false;
  await main.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(main.getByRole("heading", { name: "Could not load graphs" })).toHaveCount(0);
  await expect(page.getByText("qa-list-failure", { exact: true }).first()).toBeVisible();
});
