# Ranked coverage gaps

Eight distinct source files, ranked by observed uncovered behavior and contract risk. Paths are app-relative. Coverage percentages are statement/branch/function/line values from the `npm run test:coverage` run. “Untested” here means the file has no direct focused test; indirectly exercised paths do not establish its whole contract.

1. `src/client/SettingsDialog.tsx` — **0/0/0/0%**. Test settings UI contract end-to-end at component level: loading and saving settings, validation/error states, model/provider selection, toggles and dialog dismissal; verify rejected requests keep edits recoverable.
2. `src/client/api.ts` — **24.41/3.84/13.55/27.58%**. Cover HTTP client URL construction, JSON and non-JSON responses, non-2xx error decoding, network failures, request bodies/headers, and endpoint wrappers so client/server contract drift is caught.
3. `src/client/settingsApi.ts` — **29.89/16.66/1.92/44.61%**. Directly cover settings load/save, refresh behavior, cache replacement/invalidation, concurrent/rejected requests, and response normalization. Current tests exercise settings elsewhere but not this API module directly.
4. `src/server/index.ts` — **0/0/0/0%**. Exercise server bootstrap contract: route/middleware registration, startup configuration, listen/error handling, and shutdown cleanup. This boundary can fail despite well-covered route handlers.
5. `src/client/Canvas.tsx` — **0/0/0/0%**. Cover graph rendering and interactions: node/edge mapping, selection and callbacks, viewport/layout state, empty/invalid graphs, and updates after graph edits. Canvas behavior is a major user-facing integration surface.
6. `src/client/Sidebar.tsx` — **0/0/0/0%**. Verify graph/catalog navigation, selected state, actions and callback wiring, empty/loading/error states, and update/removal behavior; existing isolated ordering tests do not cover the component contract.
7. `src/server/engine/filelock.ts` — **30.13/16.27/25/38.46%**. Test lock acquisition/release, contention and timeout, stale lock recovery, process death, and cleanup/error handling. Scheduler correctness depends on preventing overlapping work and recovering safely.
8. `src/server/engine/run.ts` — **84.40/75.57/79.25/90.87%**. Although aggregate coverage is comparatively high and scheduler tests are extensive, test remaining branches around scheduling limits, cancellation/pause, failed or stale tasks, and restart/idempotence. Its central scheduler contract makes residual uncovered branches high impact.

## Catalog/scheduler/settings priorities

The strongest measured gaps include settings API/UI and scheduler lock handling above. The model-refresh catalog endpoint and server modules listed by the upstream inventory are absent from this checkout (model-refresh merge is not an ancestor), so they cannot be measured or ranked as existing source files here. `src/server/engine/models.ts` is 100% statements/lines in this run; no claim of an uncovered file contract is made for it. Add coverage when the missing catalog feature is integrated.
