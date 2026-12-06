# Sidebar "after" screenshots

Visual proof of the new T3 Code-style sidebar (`app/src/client/Sidebar.tsx`), captured from a production
build against the `fixtures/recipe-app` scratch project.

## What the screenshots show

- **`sidebar-after.png`** — sidebar **expanded** (1600×820 viewport). `nav.sidebar` (aria-label
  "Projects and activity") with: brand header, `sb-toggle` collapse button (`aria-expanded="true"`),
  graph search box ("Search graphs across all projects"), the project-scope (`.sb-scope`, aria-label
  "Projects") and New-graph buttons, the flat `.trow` graph list with `.tstat` status icons and `.bang`
  need-you indicators, and the collapsible **"Settled"** shelf (collapsed by default, with count badge).
- **`sidebar-after-collapsed.png`** — sidebar **collapsed to the rail** (`nav.sidebar.collapsed`): the
  logo/panel-left toggle (with optional `.raildot` alert), the `.sb-rail` with the New-graph button,
  spacer, and Settings button; the `.sb-body` is hidden.
- **`sidebar-after-chrome-cli.png`** — the same expanded state produced independently by the stock
  `npm run screenshot` script (headless google-chrome CLI), as a cross-check.

Collapse state is driven by `localStorage["graphview:sidebar-collapsed"]` (`app/src/client/App.tsx`);
at <900px viewport the sidebar starts collapsed.

## How to reproduce

```bash
cd app
npm run build          # tsc + vite build into dist/
npm run screenshot     # stock script: serves dist/ + fixtures copy, headless-chrome CLI shot
                       # → app/screenshot.png

# Playwright capture of both sidebar states (added in this node):
npx tsx scripts/screenshot-sidebar.ts
# → app/screenshot-sidebar.png (expanded) and app/screenshot-sidebar-collapsed.png (rail)
cp app/screenshot-sidebar.png ../docs/sidebar-after.png
cp app/screenshot-sidebar-collapsed.png ../docs/sidebar-after-collapsed.png
```

Notes on the Playwright script (`app/scripts/screenshot-sidebar.ts`):

- Serves the production build the same way `scripts/screenshot.ts` does (scratch copy of
  `fixtures/recipe-app`, `NODE_ENV=production`).
- Forces the deterministic state by seeding `localStorage["graphview:sidebar-collapsed"]` via an init
  script (guarded by a sessionStorage flag so the forced "expanded" value isn't re-applied on the
  collapse reload).
- The bundled Playwright 1.58.2 browser revision would not download on this host, so the script
  launches the system Chrome via `playwright-core` with `executablePath`
  (`/usr/bin/google-chrome-stable`; override with `SHOT_CHROME`). If a Playwright-managed chromium
  is preferred: `npx playwright install chromium` and drop the `executablePath`.