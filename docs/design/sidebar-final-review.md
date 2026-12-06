# Final review: T3 Code sidebar overhaul

**Verdict: REQUEST CHANGES.** There are two small blockers. Each is a few lines to fix, and everything else is ready to ship.

The review covers `origin/main..5c43c71`: 22 files, +667/−190. Inputs were `docs/design/sidebar-review-pack.md` and
`docs/design/t3-sidebar-spec.md`.

## How this was checked

- **Pack checked against the code:**
  - Read all of `app/src/client/Sidebar.tsx` (586 lines).
  - Grepped the sidebar block of `app/src/client/styles.css` (lines 319–498).
  - Read the full diffs of `App.tsx` and `mobile.css`.
  - Read the diffs of the two e2e specs `e2e/sidebar.spec.ts` and `e2e/projects.spec.ts`.
  - Grepped `e2e/` and `src/` for leftover tree selectors and old storage keys.
- **Typecheck:** `cd app && npm run typecheck` (`tsc -p .`) passed with exit 0.
- **Unit tests (extra):** `npx vitest run src/client/sidebarOrder.test.ts src/qa-gap-56.test.ts` passed, 22/22.
- **Not run:** I did not run the Playwright e2e suite, and no upstream handoff records running it. I did not open any
  PNGs, because this is a text-only review.

### How accurate the pack is

It matches the code closely. Every excerpt I compared (header, `onNewGraphClick`, `GraphRow`, `StatusIcon`,
flat list and shelf, `ProjectMenu`, the CSS for rows, shelf, popover and search, `mobile.css`, the `App.tsx` polling
change, and the e2e rewrites) matches the source almost word for word. Three corrections:

1. **R7 is wrong about `.project-menu .newg`.** That rule (`styles.css:399`) is in use. `AddProject` renders
   `<form className="newg picker">` (`Sidebar.tsx:137`) inside `ProjectMenu` (`Sidebar.tsx:387-390`).
2. **One `.pchildren` selector survives.** §2.3 says every `.pchildren` rule was deleted, but `.pchildren .errors`
   remains at `styles.css:463` (see N2).
3. **One stale storage key is missing from the pack.** `e2e/skills.spec.ts:13` still seeds `graphview:expanded` (see
   N3).

My width numbers for R1 are slightly tighter than the pack's (see B1).

---

## Blockers

### B1. Hidden row actions still take up space, so the status icon isn't flush right and titles are cut short

- **Where:** `styles.css:452-458` and `Sidebar.tsx:303-319`.
- **Cause:** `.graph-acts` is an ordinary flex item. Its buttons (`.hov`, `.del`) are hidden with `opacity: 0` only.
  Each `iconbtn` is 26px wide (`styles.css:269-270`), so even when the buttons are invisible, every row keeps:
  - about 54px of empty space for Finish + Delete on unfinished rows;
  - about 82px for Reopen + Reset + Delete on settled rows.
- **Effect:** start from a 240px row (256px sidebar minus the 8px `.sb-scroll` padding on each side) and subtract
  the row padding, the status icon and the gaps. That leaves about **146px of title on unfinished rows and about 118px
  on settled rows**. The status icon also floats left of a visible empty gap.
- **Why it blocks:** the spec (§3, "Hover-revealed action buttons") says the cluster is "absolutely positioned at the
  row's right edge" and that it *replaces* the status slot on hover. This is the main visual feature of a T3 row, and
  every row currently gets it wrong.
- **Suggested fix:**
  - Give `.trow .graph-acts` `position: absolute; right: 4px; top: 50%; transform: translateY(-50%)`, starting at
    `opacity: 0`.
  - Show it on `.trow:hover` and `.trow:focus-within`, and hide `.tstat` and `.bang` in the same states.
  - Drop the per-button `opacity` rules.
  - In `mobile.css:84`, keep the cluster inline (`position: static`) and visible, since touch has no hover.

### B2. The "New graph" button does not create a graph when there are several projects

- **Where:** `Sidebar.tsx:479-482` and `Sidebar.tsx:540`.
- **What happens:**
  - With more than one usable project (for example the default project plus one added project), the header's
    SquarePen "New graph" button opens the Projects popover.
  - Choosing a project there calls `p.onOpen(id, null)`. That switches to the project, and the auto-open effect in
    `App.tsx` then opens its first graph. No draft is started.
  - The button's tooltip says "New graph (pick a project)", which promises a draft and never delivers one.
- **Why it blocks:**
  - This replaces the old per-project `+`, which started a draft every time, so it is a functional regression.
  - The behaviour is inconsistent: the collapsed-rail New-graph button (`Sidebar.tsx:496, 513-514`) goes straight to a
    draft in `current?.projectId ?? usable[0]`.
  - No test covers it.
- **Suggested fix (either option works):**
  - **(a)** Match the rail: always call `p.onNewGraph(draftProject)`. The main column's draft form already shows which
    project it targets.
  - **(b)** Give `ProjectMenu` an intent (`"switch" | "new"`), so that choosing a project after clicking New graph calls
    `onNewGraph(id)`.
- **Test needed:** add an e2e check that, with two projects, clicking New graph puts the user in a draft.

---

## Nits (not blocking)

- **N1. Polling load (pack R3).** `App.tsx:207-224` now polls every non-missing project every 5s whenever the tab is
  visible.
  - This is the same load that notification-on and searching users already had: the old `watchKey`/`pollKey` covered
    all projects in those cases.
  - It is throttled to 10s when the tab is hidden and notifications are on. When notifications are off it pauses
    entirely.
  - `Notifier` now re-keys only when projects are added or removed (`App.tsx:616`), which is fewer remounts than
    before, when it also re-keyed on expand/collapse.
  - Acceptable for normal project counts. Later on, consider a batched `/api/graphs?all` endpoint or slower polling
    for projects whose graphs are all settled.
- **N2. Row errors have lost their margin.** The `errors` div that sits beside a row (`Sidebar.tsx:321`) is now inside
  `<section>`.
  - Neither selector matches it any more: `.pchildren .errors` (dead, `styles.css:463`) or `.sb-scroll > .errors`.
  - Fix: change the rule to `.sb-scroll .errors` and drop the `.pchildren` part.
- **N3. Stale test seed.** `e2e/skills.spec.ts:13` sets `graphview:expanded`, which nothing reads now. It is harmless;
  delete the line.
- **N4. Same-named graphs look identical (pack R2).** Outside search, two projects' graphs with the same title look
  the same in the flat list (`Sidebar.tsx:299-302`); only the tooltip tells them apart.
  - Consider showing the muted `.tproj` prefix whenever a title appears in more than one project, not only in search.
- **N5. Two attention markers (pack R5).** A needs-you row shows both `!` (`.bang`) and the CircleQuestion `.tstat`
  (`Sidebar.tsx:303-304`).
  - T3 uses one status chip. Consider dropping `.bang` when `kind === "attention"`, or folding the count into the
    `.tstat` label.
- **N6. Escape closes too much.** Pressing Escape inside the Add-project folder browser cancels the form
  (`Sidebar.tsx:138`). The keypress then bubbles to `.sb-body` (`Sidebar.tsx:520-523`) and closes the whole popover.
  - Stop propagation in `AddProject`'s handler.
- **N7. Rows can't get keyboard focus.** `div.trow` has no `tabIndex` or role (`Sidebar.tsx:297-298`). This was already
  true before the change (`origin/main` Sidebar.tsx:286).
  - Spec §3 expects a `focus-visible` ring on rows, so this is a good follow-up.
  - Row actions can still be reached with Tab through their buttons, and `:focus-within` reveals them.
- **N8. Weaker SSR test.** `src/qa-gap-56.test.ts:60-66` no longer checks the Settled count. `e2e/sidebar.spec.ts`
  covers it (`toContainText("1")`), so this matters only for coverage.
- **N9. Untested paths.** No tests cover the New-graph button paths (see B2), closing the popover by clicking outside
  or pressing Escape, or row actions appearing on hover.
- **N10. Duplicate PNGs (pack R8).** `app/screenshot-sidebar*.png` duplicates `docs/sidebar-after*.png` (about 77KB).
  Keep only the `docs/` copies, or gitignore the `app/` outputs.
- **N11. Small style differences from the spec (taste-level, no action required):**
  - title and search text are 13px instead of 14px;
  - the status icon is 14px instead of 16px;
  - settled text is at 55% instead of 75%;
  - the search radius is 8px instead of 6px;
  - the shelf is not pinned to the bottom with `mt-auto`;
  - there is no resizable edge and no History menu, and pins, favicons and Snooze are left out.

---

## Project folders are gone, and the existing features survive

**Project folders are gone.** The `ProjectNode` component, every `.prow` rule and the per-project Finished toggles
have been removed. A grep of `src/` and `e2e/` finds only the dead `.pchildren .errors` selector (N2) and the stale
key in `skills.spec.ts` (N3). The list is built by `splitFlatGraphs` (`Sidebar.tsx:462, 555-571`). A newcomer could
read the folder button in the header (`Sidebar.tsx:531-535`) as a tree, but it only opens a popover for switching,
adding and removing projects.

| Feature | Status | Evidence |
|---|---|---|
| Search across all projects | ✅ | `Sidebar.tsx:525-530, 546-553`. Clear-X refocuses the input. Escape clears. "No matching graphs" and "Loading graphs…" states. e2e `sidebar.spec.ts` checks search order. |
| Activity section (open graph) | ✅ unchanged | `Sidebar.tsx:413-432, 573`, still inside `.sb-scroll` after the list |
| Footer (Settings, Notify, hint) | ✅ unchanged | `Sidebar.tsx:575-581` |
| Collapsed rail | ✅ | `Sidebar.tsx:511-519`: toggle with raildot, New graph (SquarePen, starts a draft directly), Notify, Settings. Ctrl/Cmd+B still works in `App.tsx`. |
| Mobile drawer | ✅ | Close button and `drawer`/`open` classes (`Sidebar.tsx:501-504`). `onOpen` and `onNewGraph` close the drawer (`App.tsx:281, 478`). `mobile.css:78-91` adds 44px rows, 40px controls, always-visible actions and a 16px search font. |
| Row actions | ✅ functionally, ❌ layout (B1) | Finish, Reopen, Reset and Delete, each with its confirm box and the Force option for unsaved work (`Sidebar.tsx:233-324`). e2e `sidebar-actions.spec.ts` covers them. |
| Add / remove project | ✅ moved | In the Projects popover (`Sidebar.tsx:350-393`). e2e `projects.spec.ts` was rewritten for it. |
| Need-you marker and tab attention | ✅ | `.bang`, the `.tstat` aria-label and the tooltip (`Sidebar.tsx:249-251, 303-304`). e2e `architect-wake.spec.ts` and `sidebar-actions.spec.ts`. |

---

## What shipped

The branch replaces Graphview's per-project folder tree with one flat list in the style of the T3 Code thread sidebar.

**The list.** It covers all graphs across every project, sorted by urgency (failed, then needs-you, then running, and
so on). Settled graphs sit behind a single "Settled ⟨n⟩ ⌄" shelf that starts collapsed and remembers its state.

**Rows.** Each row is a 32px single line: a truncated title, then a right-hand T3 status icon (alert, question,
dashed, check, pen or dot) in Graphview's colours.

**Header.** A borderless 32px search field with a magnifier and the placeholder "Search", then a 28px project button
that opens a popover for switching, adding or removing projects, then a 28px SquarePen New-graph button.

**Other changes:**
- The sidebar is now 256px wide.
- `App.tsx` no longer tracks which projects are expanded, and it polls every project.
- New unit tests cover the flat ordering and the mapping from status to icon.
- The e2e specs were updated for the shelf, the popover and need-you rows.
- A screenshot script was added.
- Typecheck and the touched unit tests pass.

**Still to fix before approval:**
- Position the hover-action cluster over the right edge of the row so it stops taking up space (B1).
- Make the expanded New-graph button always start a draft (B2).

The nits can be follow-ups. A human should still look at `docs/sidebar-after.png` once, and someone should run the e2e
suite once before merge.
