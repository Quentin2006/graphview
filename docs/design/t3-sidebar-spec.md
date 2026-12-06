# T3 Code sidebar — visual copy spec

Source: `pingdotgg/t3code` @ main (cloned 2026-06; files: `apps/web/src/components/sidebar/SidebarThreadHeader.tsx`,
`SidebarThreadRow.tsx`, `SidebarListMarkers.tsx`, `apps/web/src/components/ui/collapsible-section-header.tsx`,
`apps/web/src/components/ui/sidebar.tsx`, token block in `apps/web/src/index.css`, `docs/user/thread-sidebar.md`).
Goal: reproduce T3's left thread sidebar in Graphview (`app/src/client/styles.css` variables given per section).
Tailwind spacing: 1 = 4px. Fonts: system/Inter stack; `text-sm` = 14px, `text-xs` = 12px, `text-2xs` = 11px.

## 1. Sidebar shell

- Width: default `16rem` (256px), resizable by dragging right edge; collapsed icon rail is 3rem. Mobile width `100vw − 12px`.
- Background: `--sidebar` (light: zinc-50 `#fafafa`; dark: `--card` ≈ neutral-950 lifted 3% toward white — essentially near-black, matching Graphview's `--panel`).
- Foreground `--sidebar-foreground` (light zinc-900 `#18181b`; dark neutral-100). Muted text `--sidebar-muted-foreground` (light zinc-500 `#71717a`; dark neutral-400 `#a3a3a3`).
- Border/separator token `--sidebar-border`: light `--border` (zinc-200 family), dark white/8%.
- Structure top→bottom: chrome header (brand + traffic-light row height `--workspace-topbar-height`), thread header (search + new thread), scrollable thread list, footer utility menu (Settings, Pull requests, Issues, Usage icon buttons in a row).
- Shared geometry tokens: `--control-radius: 0.5rem` (8px), `--sidebar-content-inset: 0.5rem` (8px), `--sidebar-row-content-inset: 0.625rem` (10px), `--sidebar-control-gap: 0.5rem`.

### Token → Graphview mapping (dark-only today)

| T3 token | T3 value | Graphview equivalent |
|---|---|---|
| `--sidebar` | near-black card | `--panel` (`#121212`) |
| `--sidebar-foreground` | neutral-100 | `--text` (`#eeeeee`) |
| `--sidebar-muted-foreground` | neutral-400 | `--muted` (`#999999`) |
| `--sidebar-row-hover` | white/8% mix (dark: `color-mix(in srgb, contrast-foreground 8%, transparent)`) | `--bg-hover` (white/5%) |
| `--sidebar-row-active` / `-selected` | white/11% / white/7% mix, or `--accent`/`--muted` in one dark variant | `--bg-active` (white/8%) |
| `--sidebar-border` | white/8% | `--line` (`#353535`), softer `--line-soft` |
| `--sidebar-icon-color` | muted fg mixed 85% over sidebar | `--muted` |
| info/warning/error/guest | blue-400 / amber / red / fuchsia fg | `--accent`, `--attention`, `--failed` |

## 2. Header anatomy (`SidebarThreadHeader`)

Row: `flex items-center gap-1` (4px gap), sitting on sidebar padding (8px inset).

**Search field** — a pill-less rounded rectangle, not a bordered input:
- `h-8` (32px), `flex-1 min-w-0`, `rounded-md` (6px), `px-2` `py-1.5`, `gap-2`, `text-sm` (14px) `font-medium`.
- Leading `SearchIcon` (lucide) `size-4`, colored `--sidebar-icon-color` (muted, 85% mixed).
- Bare `<input type="search">`, no border/background; placeholder `Search`; typed text uses `--sidebar-foreground`.
- Default text color `--sidebar-muted-foreground`; on **hover or focus-within**: `bg-sidebar-row-hover`, text flips to foreground, plus `ring-1 ring-inset ring-ring/70` (1px inset accent ring, 70% opacity). No shadow.
- Trailing buttons inside the field, both `icon-micro` ghost buttons with `size-3` lucide icons: a `HistoryIcon` menu (only when recent queries exist) and an `XIcon` clear button (only while searching; clears and refocuses).
- Search results replace the list; result rows are slim (`min-h-9`, `gap-2.5`, `px-2.5`, `rounded-md`): 16px project favicon, 14px title (`font-medium`, or `font-normal` + muted/70 for settled), right-aligned 12px muted/55 tabular time, optional match excerpt line beneath. Highlighted/active result gets `bg-sidebar-row-active`.

**New-thread button** — beside the search, `shrink-0`: icon-only `SidebarMenuButton size="icon"` overridden to `size-7` (28×28), rounded `--control-radius` (8px), lucide `SquarePenIcon` (`size-4`), hover `bg-sidebar-row-hover`, active `bg-sidebar-row-active`, tooltip "New thread (⌘N)".

## 3. Row anatomy (`SidebarThreadRow`)

Two row variants; the **card** variant is the main list item, **slim** (`h-9`, single line) is used in search results / settled lists.

### Card row
- `<li class="py-0.5">` → 2px vertical gap between cards; row div fills the card.
- Row surface: `rounded-md` (6px), padding `px: 10px` (`--sidebar-row-content-inset`) `py: 8px` (`--sidebar-content-inset`), `cursor-pointer`, no shadow, no border by default.
- Height is content-driven, computed in rem (16px default): base `16 + 20 = 36px`; `+24px` when a middle line shows; `+18px` when a bottom/meta line shows (`+22px` if title sits on the bottom line); `+20px` if a wrapped title is reserved. Typical full card ≈ 78px; title-only ≈ 60px; slim ≈ 36px (`h-9`).
- **Top line** (`h-5`, 20px, `gap-1.5`): optional leading draft pen (`SquarePenIcon size-3`, warning color), 16px project favicon, title, 12px pin indicator, then right-aligned **status slot** (`h-5`, `min-w-8`, `text-xs`).
- **Title**: 14px (`text-sm`), `truncate` (one line; cards may opt into `line-clamp-2`), `font-medium` normally, `font-normal` when receded; color foreground (failed rows: 95%), receded rows `text-foreground/75`.
- **Middle/bottom lines** (optional, `mt-1`/`mt-0.5`, `h-5`/`min-h-4`, `gap-1.5`, `text-xs text-secondary-label` = muted): branch (with `GitBranchIcon size-3` or worktree glyph), environment, PR badge, issue badge, subagent count (`BotIcon size-3.5` + count), relative time (`tabular-nums`). Time uses `shrink-[0.01]` so status wins space.
- **Status slot**: shows a status chip (`inline-flex gap-1 font-medium`, icon `size-4`) *or* the relative time in 12px muted tabular-nums; while `preparing/working/waiting` a small working-duration label (tabular-nums) trails the status. On **row hover** the time/status fades to 0 (`group-any-hover/sidebar-row:opacity-0 absolute right-0`) and the hover action cluster appears.

### Row states (background/text)
| State | Surface |
|---|---|
| Default | transparent bg, `text-sidebar-foreground`, hover → `bg-sidebar-row-hover` |
| Active (open thread) | `bg-sidebar-row-active` + (light mode only) `ring-1 ring-inset ring-sidebar-border/70`, foreground text |
| Selected (multi-select) | `bg-sidebar-row-selected`, same light ring |
| Receded (settled/stale) | transparent bg, `text-sidebar-muted-foreground/75`; hover → `bg-sidebar-row-hover` + foreground; working receded rows also `opacity-70` → 100 on hover |
| Unsent draft | `bg-warning/4` surface (hover `bg-warning/8`), warning pen icon in title line |
| File drag-over | `ring-1 ring-inset ring-primary/70` + hover bg |
| Dragging | lifted: `bg-sidebar-row-active` gradient + `shadow-lg`, `z-20` |

Focus: `focus-visible:ring-2 ring-inset ring-ring`. Project favicon on inactive non-active rows: `opacity-40 grayscale`, restored on hover/focus.

### Right-side status icon set (lucide, 16px in slot / 12px in slim rows)
| Status | Icon | Color token | Label |
|---|---|---|---|
| preparing / working | `CircleDashedIcon` | info (blue) | "Setting up" / "Working" / "Goal" |
| waiting | `CircleDotDashedIcon` | muted | "Waiting" |
| approval | `ShieldQuestionIcon` | warning (amber) | "Approval" |
| input (needs input) | `MessageCircleQuestionIcon` | indigo-600 / dark indigo-300 | "Input" |
| guest request | `UserRoundIcon` | guest (fuchsia) | "Request" |
| limited (usage) | `CircleAlertIcon` | warning | "Limited" |
| failed | `CircleAlertIcon` | error (red) | "Failed" |
| done (unread completion) | `CircleCheckIcon` | success (emerald) | "Done" |
| woke (woken from snooze) | `AlarmClockIcon` | warning | "Woke" (button, dismisses) |
| connection issue | `UnplugIcon` | muted | "Connecting/Reconnecting/Offline" |

Pin indicator: `PinIcon size-3 text-muted-foreground/65`; hovering swaps to `PinOffIcon` (unpin action).

### Hover-revealed action buttons
Cluster absolutely positioned at the row's right edge, `opacity-0` → `100` on row hover **or** child focus-visible, `text-xs text-muted-foreground`, icons `size-3`–`3.5`, hover → foreground; no visible button chrome (transparent bg, `rounded-md`, `px-1.5`):
- Card rows: **Discard draft** (`XIcon`, draft rows only), **Snooze** menu (`AlarmClockIcon` w/ presets), **Settle** (`CheckIcon` + word "Settle").
- Slim/settled rows: **Settle** (check only), **Un-settle** (`Undo2Icon`), **Wake** (`AlarmClockOffIcon`); these *replace* the time label (time hidden on hover), not overlay the title.
- Drag-to-settle: holding and dragging vertically from Settle/Un-settle/Wake applies to the contiguous range; a drop-verb badge (`rounded-sm border-primary/40 bg-primary/10 px-1.5 text-2xs text-primary`, icon + word) trails the dragged row.

### Slim row (search results)
`min-h-9`, `px-2.5 py-1`, `gap-2.5`, `rounded-md`, 14px title, 12px muted right time (`min-w-8 tabular-nums`); highlight/active → `bg-sidebar-row-active`.

## 4. Section anatomy (collapsible groups)

Order top→bottom: **Pinned** → **Active** → **Working** → **Snoozed** → **Settled** (Working/Snoozed only when non-empty; shelves pin to the bottom with `mt-auto`).

- **Shelf headers** (Working/Snoozed/Settled): full-width `<button>`, `h-8` (32px), inside `mx-0.5` (2px side margin), `gap-2`, `rounded-md`, `text-xs` (12px) `font-medium`, label `truncate`. Layout: `label — hairline rule (h-px flex-1, bg-sidebar-border/50; hidden when a count exists) — count — chevron`. Count is `font-normal tabular-nums`. Chevron `ChevronDownIcon size-3`, `transition-transform`, rotated `-90°` when collapsed. Tone `muted` (label `--sidebar-muted-foreground`, rule `--sidebar-border/50`); `emphasized` while dragging; `accent` (primary blue) when it's a drop target.
- **Pinned / Active** are not collapsible buttons: they render as lightweight drag-boundary labels — `text-xs font-medium text-sidebar-foreground/80` label followed by `h-px flex-1 bg-sidebar-foreground/25` rule, floating in a zero-height marker row (`top-1`), visible primarily while dragging; drop target switches to `text-primary` / `bg-primary/50`.
- Empty-section drag hint: dashed placeholder `h-9 rounded-md border border-dashed border-sidebar-foreground/25 text-xs`, `border-primary/40 bg-primary/5 text-primary` as drop target.
- Project folders (opt-in "boring sidebar"): `h-8` header, `ChevronDownIcon`, project favicon, name, plus `+` action; count shown only while closed. Default mode is a **flat list** — no folder tree.

## 5. What the sidebar does NOT contain

- No file/folder tree, no code browser — it is only a thread list (plus an opt-in flat project grouping; off by default).
- No heavy subtexts: at most one muted 12px meta line (branch/env/time); conversation previews, message excerpts, and descriptions are absent. Side chats never appear in the main sidebar.
- No avatars, no badges-per-row clutter beyond status icon + optional pin + draft pen; no borders around cards (separation is spacing + hover fills); no toolbar icons stacked per row (actions are hover-revealed and few).
- No nested indentation of threads; project favicon is a small leading icon only.