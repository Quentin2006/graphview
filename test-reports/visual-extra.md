# Visual extra review (screens 15–22)

## Test run
Re-ran `cd app && npx playwright test e2e/visual-extra.spec.ts` after installing the app dependencies and Chromium runtime libraries. The test fails before reaching any screenshot: fixture `load()` creates the graph in the project’s `.graph/<name>` directory, but graph listing/loading operates through `.graph/graphs` (the fixture server seeds graphs there). After reload, the page is `404 Not Found`; expectation at `visual-extra.spec.ts:15` cannot find `visual-15-fork-join`. No PNGs were emitted.

## Image review
The required eight screenshot artifacts were not present in the workspace (`find` found only `app/screenshot.png` and `screenshot-2026-11-27_12-09-00-desktop.png`, unrelated to this run). The spec’s output directory `app/e2e/screenshots/visual-extra` did not exist. Thus the requested screenshots are explicitly **unviewed**; findings below are not visual evaluations.

| Screen | Requested content | Status / reproduction |
|---|---|---|
| 15 | Fork/join | **Unviewed** — no PNG; reproduce with `cd app && npx playwright test e2e/visual-extra.spec.ts` (currently fails loading graph). |
| 16 | User choice / pick | **Unviewed** — no PNG; same repro/failure occurs on screen 15 first. |
| 17 | Approval gate | **Unviewed** — no PNG; same repro/failure occurs on screen 15 first. |
| 18 | Skill proposal | **Unviewed** — no PNG; same repro/failure occurs on screen 15 first. |
| 19 | V2 diff | **Unviewed** — no PNG; same repro/failure occurs on screen 15 first. |
| 20 | Dark mode / contrast | **Unviewed** — no PNG; same repro/failure occurs on screen 15 first. |
| 21 | Chat image | **Unviewed** — no PNG; same repro/failure occurs on screen 15 first. |
| 22 | Retry | **Unviewed** — no PNG; same repro/failure occurs on screen 15 first. |

No code was changed. No visual conclusions about layout, contrast, image rendering, or Retry can be made without the artifacts.
