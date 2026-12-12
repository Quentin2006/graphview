# Browser smoke harness

`test.ts` is the Playwright fixture entry point. It launches the built production UI against an isolated real server and per-test data; application API requests go to that real server unless a test explicitly stubs one (for example `/api/omarchy-theme` in `appearance.spec.ts`). Use imports from `./support/test.ts` (or `./test.ts` within support).

## Exports

- `test`: extended Playwright test with fixtures below.
- `expect`: Playwright assertion API.
- `IsolatedServer`: server fixture type.
- `ApiFixture`: `request(path, init?)` returns a fetch `Response`; `json<T>(path, init?)` checks HTTP success and returns typed JSON.
- `TestFixtures`: type of all fixtures.

Each test receives:

- `scratchRoot`: fresh temporary directory, removed after test.
- `server`: real production app with isolated project/HOME/config/data; its child and owned root are stopped/removed at teardown.
- `page`: browser page initially navigated to the built UI.
- `api`: same-origin real server request helpers.
- `createGraph(scenario, name?)`: creates an Architect via the real API and imports a named `VALID_SCENARIOS` scenario or supplied `Graph`, returning the graph name.
- `openGraph(name)`: click the graph entry in the sidebar.
- `architectSend(text)`: fill and send a message in Architect.
- `architectApply()`: apply the visible graph proposal and wait for the confirmation.
- `waitFor(read, predicate, message?)`: poll an async/synchronous value for up to 20 seconds and return the matched value.
- `server.setCatalog(state)`: set the offline provider’s upstream fixture state, then exercise the real refresh API or UI.
- `restartServer()`: stop/relaunch the production process with persistent fixture state and reload the page.

Scenario graphs, types, and catalog helpers remain exported by `graphs.ts`, `models.ts`, and `catalog.ts`. See adjacent `fixtures.md`, `architect.md`, `catalog.md`, and `server.md` for behavior and safety details.

On a fresh machine, bootstrap with `bash e2e/setup.sh` from `app/` (or the repository root path to it). It installs dependencies, Chromium with its OS libraries (`--with-deps`, so it needs sudo/root on Linux), and builds. Then run `npm run typecheck` and `npm run e2e` from `app/`. The npm E2E script builds the client before launching Playwright.
