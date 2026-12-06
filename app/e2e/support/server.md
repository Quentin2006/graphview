# Isolated real-app test server

`startIsolatedServer()` launches `e2e-server.ts` on an OS-selected loopback port. This entry wires the real Hono app, settings, projects, engine, SQLite-backed runs and built client to deterministic local providers. It does not intercept the application API or add any test routes to production. The child reports readiness with `GRAPHVIEW_READY`.

The launcher creates a Git repository, a second local project, and isolated HOME, config, database and scratch directories. The environment is allowlisted; provider credentials are not inherited. The default PR backend is local, and container tests use fake Podman. Test scenarios that assert shell execution use host lanes in the scratch repository.

`restart()` reuses the port and persisted data. `close()` stops the server and removes only roots owned by the launcher. `assertHealthy()` reads the real `/api/projects` and `/api/models` routes.

`setCatalog(state)` changes the fixture provider's local upstream data. Calls to `POST /api/models/refresh` still go through real provider refresh, and `GET /api/models` reads the resulting catalog. See [catalog.md](catalog.md).
