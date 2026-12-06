# Deterministic model catalog

`catalogFor(state)` describes the expected rows. `fixtureOptions(state)` projects them to the application's model-list shape.

In a test, use `await server.setCatalog("added-vision")` to change the offline provider's source, then refresh through the page's **Refresh models** button or `POST /api/models/refresh`. That POST reports provider status and added/removed refs; read `GET /api/models` for model metadata. `partial-failure` makes the provider throw so the app exercises its actual error and cache-preservation paths. The server restores successful catalog snapshots on restart.

Browser requests to `/api/*` are never intercepted for catalog tests. No requests to upstream providers or browser credentials are needed.
