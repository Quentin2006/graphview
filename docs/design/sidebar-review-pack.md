# Sidebar overhaul: review pack (T3 Code copy)

Reviewer's digest of the whole branch, so you don't need to read the raw diff. Built from
`git diff origin/main` at `5c43c71`. Commits on top of `origin/main` (`b71be77`):

```
abb14c2 t3-spec        → docs/design/t3-sidebar-spec.md (the reference spec)
ba2445d sidebar-ui     → Sidebar.tsx, App.tsx, styles.css, mobile.css, sidebarOrder.ts
e335717 sidebar-tests  → sidebarOrder.test.ts, qa-gap-56.test.ts, e2e specs
5c43c71 sidebar-shot   → scripts/screenshot-sidebar.ts, docs/sidebar-after*.png + notes
```

Stat: 22 files, +667 / −190. The biggest changes are in `Sidebar.tsx` (+269/−~170), `styles.css` (125), `sidebarOrder.test.ts` (52),
`sidebarOrder.ts` (+40), `sidebar.spec.ts` (40), `App.tsx` (−25 net). It also adds 5 PNGs (3 in `docs/`, 2 under `app/`) and
regenerates `app/screenshot.png`.

---

## 1. What changed and why

**Goal:** make Graphview's left sidebar look like the T3 Code thread sidebar (`pingdotgg/t3code`). The spec is
`docs/design/t3-sidebar-spec.md`. The biggest structural change is **removing the per-project folder tree**:

| Before | After |
|---|---|
| "Projects" heading + Add-project button, then one collapsible `.prow` folder per project, each with indented `.pchildren` graphs | One **flat cross-project list** of graph rows, sorted by urgency, then a single **"Settled"** shelf |
| Bordered `input.txt` search ("Search graphs…") | Borderless 32px T3 search field with a leading magnifier ("Search") |
| Add/remove project lived in the tree | A 28px **project-scope button** (folder + ▾) opens a "Projects" popover (switch / remove / add) |
| Per-project `+` new-graph | One 28px **SquarePen "New graph"** button beside the search |
| Two-line rows: status dot + title + `tsub` status text | Single-line truncated title, **right-side T3 status icon** (`.tstat`) |
| Per-project "Finished (n)" toggle, struck-through rows | Global "Settled ⟨n⟩ ⌄" shelf, collapsed by default; settled rows are muted, with no strike-through |
| Width 280px | 256px (T3 `16rem`) |

Side effects in `App.tsx`: the `expanded` state and `graphview:expanded` localStorage key are gone, and **every
non-missing project is now polled all the time** because the flat list needs them all.

---

## 2. Per-file change summaries with excerpts

### 2.1 `app/src/client/sidebarOrder.ts` (+40, pure logic)

It adds two exports. `splitGraphs`, `searchGraphs`, `graphRank` and `sortGraphs` are unchanged.

```ts
export type GraphStatusKind = "failed" | "attention" | "running" | "done" | "draft" | "waiting";
export function graphStatusKind(g: Pick<GraphSummary, "status"|"counts"|"needYou"|"invalid"|"draft">): GraphStatusKind {
  if (g.invalid || (g.counts.failed ?? 0) > 0) return "failed";
  if (g.needYou > 0 || g.status === "attention") return "attention";
  if (g.status === "running") return "running";
  if (g.status === "done" || g.status === "finished") return "done";
  if (g.draft || g.status === "draft") return "draft";
  return "waiting";
}
```

```ts
export function splitFlatGraphs(projects, lists) {        // → { unfinished: FlatGraphEntry[], finished: FlatGraphEntry[] }
  for (const project of projects) {
    if (project.missing) continue;
    const { unfinished: u, finished: f } = splitGraphs(lists[project.id] ?? []);
    ...push({ project, graph })...
  }
  const byUrgency = (a, b) => graphRank(a.graph) - graphRank(b.graph)
    || graphTitle(a.graph.name, a.graph.title).localeCompare(graphTitle(b.graph.name, b.graph.title))
    || a.project.id.localeCompare(b.project.id);
  unfinished.sort(byUrgency); finished.sort(byUrgency);
}
```

### 2.2 `app/src/client/Sidebar.tsx` (the main change)

- **New icons:** `ChevronDown`, `Search`, `SquarePen`, plus the T3 status set `CircleAlert`, `CircleCheck`,
  `CircleDashed`, `CircleQuestion` and `CircleDot`. All are inline 16-unit SVGs drawn with `currentColor`.
- **Removed:** `graphDot()`, the `ProjectNode` component, the `expanded`/`onToggle` props, the "Projects" `.sb-head` and its
  Add-project button, and the per-project `graphview:finished:<id>` key.
- **Added:** `StatusIcon`, `RemoveProject`, `ProjectMenu`, the `LS_SETTLED = "graphview:settled-shown"` key, an outside-click
  closer for the popover, and an Escape handler that clears the search first and closes the menu second.
- **Prop change:** `onOpen(projectId, graphName: string | null)`. A `null` name means "switch to the project", which the
  popover uses.

**Header markup (excerpt 1):**
```tsx
<div className="sb-top" ref={topRef}>
  <div className="sb-search">
    <span className="sic" aria-hidden="true"><Icon.Search /></span>
    <input ref={searchInput} type="search" aria-label="Search graphs across all projects" placeholder="Search"
      value={query} onChange={(e) => p.onQueryChange(e.target.value)} />
    {query && <button type="button" className="iconbtn" aria-label="Clear graph search" onClick={clearSearch}><Icon.X /></button>}
  </div>
  <button type="button" className="iconbtn sb-scope" aria-label="Projects" title="Projects"
    aria-expanded={menuOpen} aria-haspopup="menu" onClick={() => setMenuOpen((v) => !v)}>
    <Icon.Folder /><span className="chev"><Icon.ChevronDown /></span>
  </button>
  <button type="button" className="iconbtn sb-scope" aria-label="New graph" title={newGraphTitle}
    disabled={!usable.length} onClick={onNewGraphClick}><Icon.SquarePen /></button>
  {menuOpen && <ProjectMenu ... onSelect={(id) => { setMenuOpen(false); p.onOpen(id, null); }} />}
</div>
```

**New-graph behaviour (excerpt 2).** With exactly one usable project the button starts a draft directly. Otherwise it
opens the Projects popover. Note that the popover has no "New graph here" item, so the user picks a project, which
opens it, and then uses the main-column "New graph":
```tsx
const onNewGraphClick = () => { if (usable.length === 1) p.onNewGraph(usable[0].id); else setMenuOpen(true); };
```

**Row rendering (excerpt 3):**
```tsx
<div className={"trow" + (active ? " active" : "") + (settled ? " settled" : "")}
  onClick={() => onOpen(project.id, g.name)} title={tip}>
  <span className="tname">
    {showProject && <span className="tproj">{project.name} · </span>}   {/* search results only */}
    {title}
  </span>
  {!g.legacy && g.needYou > 0 && <span className="bang hide-on-hover" aria-label={`${g.needYou} need you`}>!</span>}
  {!g.legacy && <StatusIcon g={g} />}
  {!g.legacy && <span className="acts graph-acts">  {/* settled: Reopen + Reset; else Finish; always Delete (.del) */}
```
The tooltip is `[g.name, project.path, g.goal, "N need you", error].join("\n")`, which is now the only place a
row shows its project in the non-search list.

**Status icon (excerpt 4):**
```tsx
function StatusIcon({ g }) {
  const kind = graphStatusKind(g);
  const icons = { failed: <Icon.CircleAlert/>, attention: <Icon.CircleQuestion/>, running: <Icon.CircleDashed/>,
                  done: <Icon.CircleCheck/>, draft: <Icon.SquarePen/>, waiting: <Icon.CircleDot/> };
  return <span className={"tstat " + kind} role="img" aria-label={graphStatusText(g)}>{icons[kind]}</span>;
}
```
`graphStatusText` now also maps `status === "finished"` to "N done". Its labels are "invalid", "N failed", "draft",
"needs you", "N done" and the raw status.

**Flat list and Settled shelf (excerpt 5):**
```tsx
<section aria-label="Graphs">
  {flat.unfinished.map(graphRow)}
  {!p.projects.length && <div className="sb-note">No projects</div>}
  {!!flat.finished.length && (<>
    <button type="button" className="shelf" aria-expanded={showSettled} onClick={toggleSettled}>
      <span className="slabel">Settled</span>
      <span className="scount">{flat.finished.length}</span>
      <span className={"schev" + (showSettled ? " open" : "")}><Icon.ChevronDown /></span>
    </button>
    {showSettled && flat.finished.map(graphRow)}
  </>)}
  {!!p.projects.length && !flat.unfinished.length && !flat.finished.length &&
    <div className="sb-note">{listLoading ? "Loading…" : "No graphs yet"}</div>}
</section>
```
`showSettled` is initialised from `localStorage[LS_SETTLED] === "1"`, so it is **collapsed by default**, and every
toggle writes it back. Search results still render with `showProject` in a `section[aria-label="Graph search results"]`.

**Projects popover (excerpt 6):** `div.project-menu[role=menu][aria-label=Projects]` contains a "Projects" heading
and one `.pm-item` per project. Each item has a `menuitem` button (folder icon, name, and a ✓ on the current project;
disabled when the folder is missing) and, for non-default projects, a "Remove project X" trash button. Trash opens the
inline `RemoveProject` confirmation, which keeps the old wording ("…Its folder and graphs stay on disk."). Below a
separator is the `menuitem` "Add project", which toggles the existing `AddProject` folder browser.

**Collapsed rail:** the new-graph icon changed from `Plus` to `SquarePen`. Nothing else changed.

### 2.3 `app/src/client/styles.css` (+~90/−~35)

**Search field (excerpt 7):**
```css
.sb-top { position: relative; flex: none; display: flex; align-items: center; gap: 4px; padding: 4px 8px 6px; }
.sb-search { flex: 1 1 auto; min-width: 0; height: 32px; display: flex; align-items: center; gap: 8px;
  padding: 0 4px 0 8px; border-radius: var(--radius-sm); color: var(--muted); background: transparent; ... }
.sb-search:hover, .sb-search:focus-within {
  background: var(--bg-hover); color: var(--text);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 70%, transparent); }
.sb-search input { flex: 1; border: 0; background: transparent; outline: none; color: inherit; font: 500 13px/1.3 var(--font-sans); }
.sb-search > .iconbtn { width: 22px; height: 22px; }   .sb-search > .iconbtn svg.ic { width: 12px; height: 12px; }
button.sb-scope { width: 28px; height: 28px; }          button.sb-scope svg.ic { width: 14px; height: 14px; }
button.sb-scope .chev { position: absolute; right: 3px; bottom: 1px; }  /* 7px caret badge */
```

**Rows and status icon (excerpt 8):**
```css
.trow { position: relative; display: flex; align-items: center; gap: 6px; min-height: 32px;
  padding: 5px 4px 5px 10px; margin: 1px 0; border-radius: var(--radius-sm); cursor: pointer; }
.trow:hover { background: var(--bg-hover); }   .trow.active { background: var(--bg-active); }
.trow .tname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 13px; font-weight: 500; }
.trow .tname .tproj { color: var(--muted); font-weight: 400; }
.trow.settled .tname { color: color-mix(in srgb, var(--text) 55%, transparent); }
.trow.settled:hover .tname { color: var(--text); }
.trow .tstat svg.ic { width: 14px; height: 14px; }
.trow .tstat.failed{color:var(--failed)} .attention{var(--arch)} .running{var(--running)}
             .done{var(--done)} .draft{var(--muted)} .waiting{var(--waiting)}
.trow .graph-acts .hov { opacity: 0; }  .trow:hover .graph-acts .hov, .trow:focus-within ... { opacity: 1; }
.trow.settled .del { opacity: 0; }      /* revealed on hover/focus-within like other rows */
```
The old `.tbody`, `.tsub`, `.sdot`, `.trow.finished` line-through, every `.prow*` rule and `.pchildren` are deleted.

**Settled shelf (excerpt 9):**
```css
button.shelf { width: 100%; height: 32px; margin: 4px 2px 2px; padding: 0 8px 0 10px; gap: 8px;
  background: transparent; border-color: transparent; border-radius: var(--radius-sm);
  color: var(--muted); font-size: 12px; font-weight: 500; }
button.shelf:hover:not(:disabled) { background: var(--bg-hover); color: var(--text); }
button.shelf .slabel { flex: 1; ... ellipsis }   button.shelf .scount { font-weight: 400; font-variant-numeric: tabular-nums; }
button.shelf .schev { transform: rotate(-90deg); transition: transform var(--t); }  .schev.open { transform: rotate(0deg); }
```

**Popover (excerpt 10):** `.project-menu` is absolutely positioned under `.sb-top` (`top: calc(100% + 2px)`,
`left/right: 8px`, `z-index: 30`). It uses `--surface` with a 1px `--line` border, `--radius` and `--shadow-pop`, and is
capped at `max-height: min(60vh, 420px)` with scrolling. The heading is 11px/600, uppercase and muted. Items are
28px with hover `--bg-hover` and the current project gets `--bg-active`. Missing projects are struck through.

The reduced-motion rule changes `.prow .chev` to `button.shelf .schev`. The sidebar width and `.sb-body` change from
280px to **256px**.

### 2.4 `app/src/client/mobile.css` (≤759px drawer)

```css
#inbox .sb-search input, #inbox input.txt, #inbox textarea { font-size: 16px; }   /* no iOS zoom */
#inbox .sb-search { height: 40px; }
#inbox .trow, #inbox .project-menu .pm-item { min-height: 44px; }
#inbox .trow .del, #inbox .trow .graph-acts .hov { opacity: 1; }                  /* no hover on touch */
#inbox button.sb-scope { width: 40px; height: 40px; min-height: 40px; }
#inbox button.shelf { min-height: 40px; }
.mp-pop, .mp-menu, .popover, .project-menu { max-width: calc(100vw - 16px); }
```
The drawer width is unchanged at `min(340px, 86vw)`. The `.prow` selectors were removed.

### 2.5 `app/src/client/App.tsx` (−25 net)

```ts
- const [expanded, setExpanded] = useState(() => lsJson(LS_EXPANDED, {}));    // and all setExpanded calls
- const watchKey = available.filter((p) => notifyActive || expanded[p.id] || p.id === projectId)...
- const pollKey = !collapsed && query.trim() ? available.map(...) : watchKey;
+ // The sidebar is one flat list across every project, so all of them are polled.
+ const pollKey = available.map((p) => p.id).join("|");
- <Notifier key={watchKey} ...>   + <Notifier key={pollKey} ...>
```
The `expanded` and `onToggle` props are no longer passed to `<Sidebar>`.

### 2.6 `app/scripts/screenshot-sidebar.ts` (new, 64 lines)

It serves `dist/` against a scratch copy of `fixtures/recipe-app` (`NODE_ENV=production`, port `SHOT_PORT` with a
default of 4398). It launches **system Chrome** through `playwright-core` (`SHOT_CHROME`, defaulting to
`/usr/bin/google-chrome-stable`) at a 1600×820 viewport. To get both states it seeds `graphview:sidebar-collapsed`
with "0", guarded by a sessionStorage flag, takes the expanded shot, sets the flag to "1", reloads and takes the
rail shot.

---

## 3. Spec compliance map (`docs/design/t3-sidebar-spec.md`)

| Spec § | Requirement | Implementation | Status |
|---|---|---|---|
| §1 shell | 256px width | `#inbox.sidebar`/`.sb-body` `width: 256px` | ✅ |
| §1 shell | resizable right edge | not implemented (fixed width + collapse rail) | ❌ deviation |
| §1 shell | mobile `100vw − 12px` | `min(340px, 86vw)` drawer kept | ~ deviation |
| §1 tokens | sidebar/fg/muted/hover/active/border mapping | `--panel`, `--text`, `--muted`, `--bg-hover` (white/5%), `--bg-active` (white/8%), `--line-soft` | ✅ per mapping table |
| §1 structure | header → search row → list → footer | brand + toggle → `.sb-top` → `.sb-scroll` → `.sb-foot` (Settings, Notify) | ✅ (footer keeps Graphview's items) |
| §2 search | 32px, flex-1, borderless, leading Search icon, placeholder "Search" | `.sb-search` 32px, `.sic` Search icon (15px), `placeholder="Search"` | ✅ (icon 15px vs `size-4` 16px) |
| §2 search | radius `rounded-md` 6px | `--radius-sm` = 8px | ~ nit |
| §2 search | 14px medium text | 13px / 500 | ~ nit |
| §2 search | hover/focus-within: row-hover bg, fg text, 1px inset ring at 70% | `background: --bg-hover; color: --text; inset 0 0 0 1px color-mix(accent 70%)` | ✅ |
| §2 search | clear-X only while searching, refocuses | `{query && …Clear graph search}` → `clearSearch()` focuses input | ✅ (12px icon in 22px button) |
| §2 search | History menu (recent queries) | not implemented | ❌ omitted |
| §2 new | 28×28 SquarePen, 8px radius, hover/active fills | `button.sb-scope` 28px + `Icon.SquarePen`, `iconbtn` hover → `--bg-active` | ✅ (hover uses active fill) |
| §2 new | tooltip "New thread (⌘N)" | title is "New graph in X" / "(pick a project)"; no shortcut | ~ |
| — | project-scope picker | extra 28px folder▾ button + popover (Graphview needs project management somewhere once the tree is gone) | addition |
| §3 row | single-line truncated title | `.tname` nowrap + ellipsis | ✅ |
| §3 row | 14px / medium title, `px 10px` | 13px / 500, `padding-left: 10px` | ~ (13px) |
| §3 row | card height ≈ 60px with meta line | 32px single line, **no meta/time line** | ~ intentional "slim row" (§3 slim variant ≈36px) |
| §3 row | hover `--row-hover`, active `--row-active`, no border/shadow | `.trow:hover`/`.trow.active` fills; no border | ✅ |
| §3 row | receded rows `fg/75`, `font-normal`, restored on hover | `.settled` text at 55% mix, still 500 weight, hover → `--text` | ~ (55% vs 75%) |
| §3 status | right-side 16px lucide-style status icon set | `.tstat` 14px: CircleAlert (failed), CircleQuestion (attention), CircleDashed (running), CircleCheck (done), SquarePen (draft), CircleDot (waiting) | ✅ (14 vs 16px; Graphview colour tokens) |
| §3 status | time/status fades out on hover, action cluster replaces it | status icon stays; actions fade in beside it (`.bang` hidden on hover) | ~ see Risk R1 |
| §3 actions | hover-revealed, few, no chrome, focus-visible reveals | `.graph-acts .hov` opacity 0→1 on `:hover`/`:focus-within`; Finish / Reopen+Reset / Delete | ✅ (Graphview verbs, not Snooze/Settle) |
| §3 | pin, draft pen in title line, favicon, drag-to-settle | not implemented | ❌ out of scope |
| §4 sections | Pinned/Active/Working/Snoozed/Settled | only **unfinished list + Settled shelf** | ~ subset |
| §4 shelf | 32px full-width button, 2px margin, gap 8px, 12px/500, truncate label | `button.shelf` 32px, `margin 4px 2px 2px`, gap 8px, 12px/500, `.slabel` ellipsis | ✅ |
| §4 shelf | count `font-normal tabular-nums` | `.scount` 400 + tabular-nums | ✅ |
| §4 shelf | chevron down 12px, rotated −90° collapsed | `ChevronDown` 11px, `rotate(-90deg)` until `.open` | ✅ |
| §4 shelf | hairline rule hidden when a count exists | no rule rendered (count always present) | ✅ |
| §4 shelf | pinned to bottom (`mt-auto`) | follows the list directly (no `mt-auto`) | ~ |
| §4 | default mode is a flat list, no folder tree | `splitFlatGraphs` and no `.prow` anywhere | ✅ core goal |
| §5 | no tree, no previews/excerpts, no avatars, no per-row borders, no nesting | `.tsub` status line removed; no indentation; only the status icon + optional `!` bang | ✅ |

---

## 4. Test coverage

### Unit tests (vitest)

**`app/src/client/sidebarOrder.test.ts`.** No assertions were removed. The `project()` helper moved to module scope, and
two blocks were added:
- **flat cross-project sidebar list**
  - merges projects a and b (missing project `gone` skipped): unfinished `["bad","you","run"]` (failed, then attention,
    then running), finished `["fin-a","fin-b"]`;
  - skips missing projects and unloaded lists (`{a}` only), giving `["run"]` / `["fin-a"]`;
  - keeps the project on each entry and breaks ties by displayed title: `[["b","alpha"],["a","zeta"]]`.
- **graph status kind:** failed (failed count, or `invalid` even when done); attention (`needYou` or the attention status);
  running; done for both `done` and `finished`; draft; and `paused` falls through to waiting.
- Unchanged and still passing: rank/sort, `splitGraphs`, graph titles, `searchGraphs` (titles + ids across projects,
  finished/legacy, missing/unloaded skipped, no mutation).

**`app/src/qa-gap-56.test.ts`** (Sidebar SSR contract). The `expanded`/`onToggle` props were dropped from the fixture. The
test was renamed to "flat list's loading/empty states and the settled shelf". It still asserts `Loading…` (list
undefined), `No graphs yet` (empty list) and the `active` title. The previous assertions `"Fixture project"` and
`"Finished (1)"` became `"/fixture"` (the project path, now only present in the row tooltip) and `"Settled"`.
*Slightly weaker:* the test no longer checks that the shelf count is rendered.

### E2E (Playwright, `app/e2e/`)

| Spec | Change | What it still asserts |
|---|---|---|
| `sidebar.spec.ts` › titles + Settled | "Finished (1)" → `button "Settled"` | shelf `aria-expanded=false` by default, **contains "1"**, expands to show the finished title, collapses to hide it (count 0); generated/saved/fallback titles visible |
| `sidebar.spec.ts` › **new** persistence | added | fresh profile → collapsed; click → expanded and finished row visible; **after reload still expanded** (`graphview:settled-shown`) |
| `sidebar.spec.ts` › search | titles read via `evaluateAll`, stripping `.tproj` | 3 results, order `["qa-alpha","qa-zulu","Qa pick"]` |
| `sidebar-actions.spec.ts` (3 tests) | "Finished (1)" → "Settled" | Finish → Reopen restores paused; Reset clears node state; Force tooltips distinguish finish/reset |
| `sidebar-actions.spec.ts` › **new** need-you | added | parked question → row `.bang` aria-label "1 need you", row `title` matches `/1 need you/` |
| `architect-wake.spec.ts` | `body` contains "needs you" → row-scoped | the row's `.tstat` aria-label is "needs you" and `.bang` matches `/need you/` (stronger: scoped to the row) |
| `projects.spec.ts` | tree navigation → popover | Projects button → `menu "Projects"` → `menuitem "Add project"`; after reload exactly one `.trow[title*=scratchPath]`, click opens it (crumb title); popover lists scratch-project; Remove confirmation text; row and menuitem gone afterwards; API confirms only the added project was removed |
| `create.spec.ts` | "New graph" scoped to `.maincol` | disambiguates from the new sidebar button; the rest of the flow is unchanged |
| `visual-app.spec.ts` | comments only | captures 01–07 unchanged |

**Coverage gaps:** nothing tests the project-scope New-graph button paths (single project opens a draft, several open the
popover), outside-click or Escape closing the popover, `aria-label` on each `.tstat` kind in the DOM, or hover
visibility of actions. The e2e suite's run status is not recorded in the handoffs. Unit expectations were
reviewed by `sidebar-crit` as "strong concrete assertions".

---

## 5. Visual proof: `docs/sidebar-after.png` (described from `docs/sidebar-after-notes.md`)

These are production-build captures of the `fixtures/recipe-app` scratch project at **1600×820**:

- **`docs/sidebar-after.png` (expanded):** `nav.sidebar` ("Projects and activity") shows, from top to bottom:
  1. the brand header with "Graphview" and the `sb-toggle` collapse button (`aria-expanded="true"`);
  2. the header row: a borderless search box ("Search graphs across all projects", placeholder "Search"), the
     project-scope button (`.sb-scope`, "Projects", folder + caret) and the SquarePen New-graph button;
  3. the **flat `.trow` graph list** with right-side `.tstat` status icons and `!` `.bang` need-you markers where
     relevant, and no folder rows;
  4. the **"Settled"** shelf, collapsed by default with its count.
- **`docs/sidebar-after-collapsed.png`:** the rail (`nav.sidebar.collapsed`) with the logo/panel-left toggle (plus a
  `.raildot` when there is an alert), a SquarePen New-graph button, a spacer, Notify and Settings. `.sb-body` is hidden.
- **`docs/sidebar-after-chrome-cli.png`:** the same expanded state from the stock `npm run screenshot` script,
  produced independently as a cross-check.

Reproduce with `cd app && npm run build && npx tsx scripts/screenshot-sidebar.ts`, then copy
`app/screenshot-sidebar*.png` to `docs/`. The upstream critic could not render the PNG. It corroborated the DOM
description against the component markup and the independent chrome-CLI shot, so **a human should look at the PNG at
least once**.

---

## 6. Residual risks and deviations

**Behavioural and functional (worth a reviewer's attention):**
- **R1. Invisible actions take up width.** `.graph-acts .hov` and `.del` use `opacity: 0`, not `display:none` or absolute
  positioning, so each unhovered row still reserves about 52px (Finish + Delete, 26px each) and settled rows about 78px. The
  status icon therefore sits left of an empty gap instead of flush right, and titles truncate earlier: roughly 150px of
  title in a 256px sidebar. T3 overlays the cluster (`absolute right-0`) and fades the status out. This is a visible
  fidelity gap.
- **R2. Ambiguous rows in the flat list.** Outside search, rows don't show the project name, so identically named graphs in two
  projects look the same. Only the tooltip (`project.path`) tells them apart, as the `projects.spec.ts` rewrite shows.
- **R3. Polling load.** `pollKey` now covers every available project all the time, where it used to cover only
  expanded/current projects or the search/notify cases. That means more API traffic for users with many projects,
  and `Notifier` re-keys whenever the project list changes.
- **R4. New-graph flow with several projects** opens the Projects popover, but choosing a project there *opens/switches*
  to it (`onOpen(id, null)`) rather than starting a draft. The user then needs the main-column New graph button, which is
  one extra step and untested.
- **R5. Duplicate attention signals.** An attention row shows both the `!` bang and the CircleQuestion `.tstat`. This is
  acceptable, but it is clutter compared with T3's single status chip.
- **R6. Stale storage keys.** Old keys `graphview:expanded` and `graphview:finished:<id>` are simply ignored. They are
  not migrated or cleaned up. This is harmless.
- **R7. Dead CSS and selectors.** `mobile.css` still targets `button.donetoggle` (still used by the Activity section, so
  this is fine). `.sb-head` is still used by Activity. `.project-menu .newg` styles an element that isn't rendered.
- **R8. Committed artefacts.** `app/screenshot-sidebar*.png` and the regenerated `app/screenshot.png` are committed next
  to the `docs/` copies, which duplicates about 120KB of binaries.

**Cosmetic deltas from the spec** (the critic judged these taste-level and not blocking): title and search text are 13px
instead of 14px; rows are 32px instead of T3's 36px slim rows or about 60px cards; the status icon is 14px instead of
16px; receded text uses a 55% mix instead of 75%; the search radius is 8px instead of 6px; there is no resizable edge;
the mobile drawer is 86vw instead of `100vw−12px`; the search History menu, pins, drafts, favicons, Snooze/Working
sections and drag-to-settle are all omitted; the shelf follows the list instead of pinning to the bottom.

**Verdict from upstream (`sidebar-crit`):** all six criteria pass. The tree is gone, and the header, rows and Settled
shelf match spec §2–§5, with tests strengthened rather than weakened. It was routed to final review. Suggested focus
for that review: R1 (fidelity), R3 (performance) and R4 (UX), plus one look at the PNG.
