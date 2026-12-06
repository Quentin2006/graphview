# Visual app review: screenshots 01–07

## Run / evidence

Re-ran the capture spec after running `app/e2e/setup.sh` (dependency install, Chromium install, build), then `cd app && PLAYWRIGHT_GREP='@visual' npx playwright test e2e/visual-app.spec.ts --workers=1`. Result: **2 passed**; all seven screenshots were generated under `app/test-results/visual/`.

**Images not viewed.** The image-reading tool in this environment rejected PNGs as binary, so visual inspection of alignment, clipping, Copilot, Run limits, and model-refresh readability could not be performed. The test's accessible-role/visibility assertions are functional DOM checks only; they do not establish pixel alignment or screenshot appearance. No visual defect is claimed or ruled out based on those checks.

## Per-image findings

| Image | Intended state | Review |
|---|---|---|
| `01-home.png` | Home / sidebar at 1440×1000 | Not viewed; alignment and clipping not assessed. |
| `02-finished.png` | Same home view, described by test as Finished-state slot | Not viewed. Test captures the same page state as image 01; it does not activate or independently establish a Finished view (the test comment says the empty section is omitted). |
| `03-search.png` | Search results for `visual-current` | Not viewed; results are checked in DOM for expected graph name only. |
| `04-accounts.png` | Settings → Accounts | Not viewed; Copilot appearance/placement/readability not assessed. Settings visibility and selected Accounts tab are DOM-asserted. |
| `05-run.png` | Settings → Run | Not viewed; Run limits, clipping, and text readability not assessed. Only Run heading is asserted. |
| `06-containers.png` | Settings → Containers | Not viewed; alignment/clipping not assessed. Only Containers heading is asserted. |
| `07-refresh-results.png` | Containers after refresh (or reload fallback) | Not viewed; model refresh result readability is unassessed. The test checks the heading/dialog remains present, not the content or readability of refreshed model results. |

## Bugs and reproducibility

No screenshot-observed visual bugs can be reported because images were unavailable to view. Consequently there is no visual bug repro to provide. The test does expose a coverage limitation: images 01 and 02 are identical captures without a state change, and checks for 07 do not validate refreshed result content. For a proper visual review, capture/attach viewable PNGs and inspect each at native size; exercise an actual Finished state and assert/record the visible refreshed model result text.

## Runner notes

The initial `npm run e2e -- --grep '@visual'` invocation incorrectly ran the Playwright config's broad test match and failed while Vitest test files were collected. The targeted command above successfully selected the requested visual spec and passed. Chromium initially lacked system shared libraries; installing the missing browser dependencies enabled the successful run. These are runner setup issues, not app visual findings.
