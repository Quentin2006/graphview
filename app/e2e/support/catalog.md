# Isolated provider catalog fixture

`catalog.ts` supplies fixed `/api/models` responses for browser tests. It uses Playwright route interception, requires no running fake service, credentials, provider SDK setup, or external network. Install it before navigation:

```ts
import { installCatalog } from "./support/catalog";

let catalog: Awaited<ReturnType<typeof installCatalog>>;
test.beforeEach(async ({ page }) => {
  catalog = await installCatalog(page, "initial");
});
test.afterEach(async () => {
  catalog.assertNoUnexpectedCalls();
  await catalog.dispose();
});
```

## Per-test states

Pass exactly one state to `installCatalog` for each test. Each intercepted catalog request is answered from a new copy of the fixture data.

- `initial`: two text-only models (`fixture/text-small`, `fixture/text-pro`).
- `added-text`: the initial models plus `fixture/text-new`.
- `added-vision`: the initial models plus `fixture/vision-new`, with `input: ["text", "image"]`.
- `unchanged`: exactly the same catalog as `initial`; use this explicit name in tests asserting refresh does not change a model list.
- `partial-failure`: returns the initial catalog and sets `x-catalog-partial-failure: fixture-provider-unavailable`. This represents a successful partial catalog response: the available provider's entries remain usable despite another provider failing.

All other response fields (provider/name, context window, output limit) are stable. `catalogFor(state)` is exported for direct assertions and returns fresh arrays/objects.

## Isolation, unexpected requests, and restart behavior

The route is registered for all URLs, but fulfills **only** an exact `GET /api/models` with no query string. Every other request—including a provider, credential, settings, or unrelated API call—is aborted locally and recorded. Call `assertNoUnexpectedCalls()` during teardown so a rejected request cannot go unnoticed. `requests` counts expected catalog fetches, including refreshes.

The fixture state belongs to one page/test and is not persisted. Browser refresh/reload re-fetches the same selected state; it does not advance to the next state. To test a changed catalog, start a fresh test/page fixture with `added-text` or `added-vision` (or install a new route after disposing the previous one). Always dispose the handler during teardown. No real credentials or upstream provider calls are ever used.
