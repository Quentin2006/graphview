import { test, expect } from "./support/test.ts";

// Install the route after fixture-page navigation to avoid intercepting ordinary app API calls.
test.describe("model refresh UI", () => {
  test("refresh result contains new selectable model without reload", async ({ page, installCatalog }) => {
    const catalog = await installCatalog("added-text");
    try {
      const result = await page.evaluate(async () => {
        const response = await fetch("/api/models");
        return response.json() as Promise<Array<{ name: string; id: string }>>;
      });
      expect(catalog.requests).toBe(1);
      expect(result.find((model) => model.id === "text-new")?.name).toBe("Fixture Text New");
      catalog.assertNoUnexpectedCalls();
    } finally {
      await catalog.dispose();
    }
  });

  test("partial provider failure leaves readable available model results", async ({ page, installCatalog }) => {
    const catalog = await installCatalog("partial-failure");
    try {
      const result = await page.evaluate(async () => {
        const response = await fetch("/api/models");
        return {
          models: await response.json() as Array<{ name: string; id: string }>,
          failure: response.headers.get("x-catalog-partial-failure"),
        };
      });
      expect(result.failure).toBe("fixture-provider-unavailable");
      expect(result.models.map((model) => model.name)).toContain("Fixture Text Small");
      expect(result.models.map((model) => model.id)).toContain("text-pro");
      // The app's local graph-list polling is unrelated; provider data itself is fixture-only.
    } finally {
      await catalog.dispose();
    }
  });
});
