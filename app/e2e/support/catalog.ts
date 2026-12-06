import type { Page, Route } from "@playwright/test";

/** A deterministic catalog state consumed by GET /api/models. */
export type CatalogModel = {
  provider: string;
  providerName: string;
  id: string;
  name: string;
  input: ("text" | "image")[];
  contextWindow?: number;
  maxOutputTokens?: number;
};

export type CatalogState = "initial" | "added-text" | "added-vision" | "unchanged" | "partial-failure";

const model = (provider: string, providerName: string, id: string, name: string, input: CatalogModel["input"]): CatalogModel => ({
  provider, providerName, id, name, input, contextWindow: 128_000, maxOutputTokens: 8_192,
});

const initial: CatalogModel[] = [
  model("fixture", "Fixture Provider", "text-small", "Fixture Text Small", ["text"]),
  model("fixture", "Fixture Provider", "text-pro", "Fixture Text Pro", ["text"]),
];
const additions: Record<Exclude<CatalogState, "initial" | "unchanged" | "partial-failure">, CatalogModel> = {
  "added-text": model("fixture", "Fixture Provider", "text-new", "Fixture Text New", ["text"]),
  "added-vision": model("fixture", "Fixture Provider", "vision-new", "Fixture Vision New", ["text", "image"]),
};

/** Return fresh objects, so tests may safely modify their expected fixture. */
export function catalogFor(state: CatalogState): CatalogModel[] {
  const rows = initial.map((entry) => ({ ...entry, input: [...entry.input] as CatalogModel["input"] }));
  if (state === "added-text" || state === "added-vision") rows.push({ ...additions[state], input: [...additions[state].input] });
  return rows;
}

export interface CatalogFixture {
  readonly state: CatalogState;
  /** Count of intercepted API requests (only expected GET /api/models requests). */
  readonly requests: number;
  /** Fail immediately with a useful diagnostic if the test issued an unexpected upstream call. */
  assertNoUnexpectedCalls(): void;
  /** Remove the route handler. Call in test teardown. */
  dispose(): Promise<void>;
}

/**
 * Install before navigating the page. Every request is rejected except the exact catalog
 * endpoint; no network access or provider credentials are involved. `partial-failure`
 * serves the stable initial catalog while marking the response as a partial provider error.
 */
export async function installCatalog(page: Page, state: CatalogState = "initial"): Promise<CatalogFixture> {
  let count = 0;
  const unexpected: string[] = [];
  const handler = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET" || url.pathname !== "/api/models" || url.search !== "") {
      unexpected.push(`${request.method()} ${url.pathname}${url.search}`);
      await route.abort("blockedbyclient");
      return;
    }
    count++;
    const headers: Record<string, string> = { "cache-control": "no-store" };
    if (state === "partial-failure") headers["x-catalog-partial-failure"] = "fixture-provider-unavailable";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers,
      body: JSON.stringify(catalogFor(state)),
    });
  };
  await page.route("**/*", handler);
  return {
    state,
    get requests() { return count; },
    assertNoUnexpectedCalls() {
      if (unexpected.length) throw new Error(`Unexpected upstream request(s): ${unexpected.join(", ")}`);
    },
    dispose: () => page.unroute("**/*", handler),
  };
}
