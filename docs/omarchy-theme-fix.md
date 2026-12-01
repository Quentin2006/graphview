# Omarchy colour scheme fix

## What the Omarchy skill says

The user's Omarchy skill (`~/.agents/skills/omarchy/`, with `theming.md` and the
companion `omarchy-make-theme` skill) describes the palette contract:

- A theme lives in `~/.config/omarchy/themes/<slug>/` and is **applied** into
  the active-state directory `~/.local/state/omarchy/current/theme/` by
  `omarchy theme set <name>` (confirmed by reading `omarchy-theme-set`). The
  active theme name is in `~/.local/state/omarchy/current/theme.name`.
- **`colors.toml` is the palette**: every terminal, shell, Hyprland, btop, etc.
  config is generated from it. Its required keys are named colours —
  `mode`, `accent`, `selection`, `muted`, `background`, `dark_background`,
  `darker_background`, `lighter_background`, `foreground`, `dark_foreground`,
  `light_foreground`, `bright_foreground`, `red`, `yellow`, `green`, `cyan`,
  `blue`, `magenta`, `orange`, `brown` and the `bright_*` variants. There are
  **no `color0`…`color15` keys** in the native format. `mode = "dark"` /
  `"light"` marks the variant.
- Never edit `/usr/share/omarchy/`. Overlay or fork themes under `~/.config/omarchy/themes/`.
  Reading packaged files and generated state is safe.

## The user's active theme

- Name: **gruvbox** (`~/.local/state/omarchy/current/theme.name`)
- Mode: `dark` (`mode = "dark"` in `colors.toml`)
- Key colours: background `#282828` (dark shade `#1e1e1e`, darker `#161616`,
  lighter `#3c3836`), foreground `#d4be98` (light `#bdae93`, dark `#7c6f64`),
  muted `#665c54`, selection `#504945`, accent / `blue` `#7daea3`,
  red `#ea6962`, green `#a9b665`, yellow `#d8a657`, magenta `#d3869b`,
  cyan `#89b482`. The generated `alacritty.toml`, `ghostty.conf`, `kitty.conf`
  and `foot.ini` agree with those values.

## Before vs after

With the old code, the default reader looked at `~/.config/omarchy/current/theme`
(which does not exist on this machine) and reported the theme as unavailable —
so Graphview kept its built-in blue/green/purple palette. Pointing it directly at
the real directory partly worked, but `colors.toml` was parsed as if it had
`color0`…`color15` keys, so every ANSI/status slot was null and all status
colours came from Graphview's defaults. Main tokens (before = reading the real
directory with the old reader/mapping; after = fixed pipeline):

| Token | Theme value | Before | After |
| --- | --- | --- | --- |
| `--bg` | `#282828` | `#282828` | `#282828` |
| `--panel` | `#1e1e1e` (`dark_background`) | `#252525` (neutral grey) | `#1e1e1e` |
| `--surface` | `#3c3836` (`lighter_background`) | `#313131` (neutral grey) | `#3c3836` |
| `--text` | `#d4be98` | `#d4be98` | `#d4be98` |
| `--muted` | `#665c54` | `#c0baaf` (washed out) | `#d4be98` (theme foreground, after contrast nudge) |
| `--accent` | `#7daea3` | `#7daea3` | `#7daea3` |
| `--add` / `--done` | `#a9b665` (green) | `#62b886` (built-in) | `#a9b665` |
| `--del` / `--you` / `--failed` | `#ea6962` (red) | `#e0686a` (built-in) | `#ea6962` |
| `--file` | `#7daea3` (blue) | `#5b9bd5` (built-in) | `#7daea3` |
| `--check` / `--attention` | `#d8a657` (yellow) | `#c9a24d` (built-in) | `#d8a657` |
| `--running` / `--arch` | `#d3869b` (magenta) | `#a08fd6` (built-in) | `#d3869b` |
| Mode / name | dark / gruvbox | dark / gruvbox only when pointed at the path | dark / gruvbox automatically |

System/Light/Dark schemes are unchanged; the contrast guarantees (text and
muted ≥ 4.5:1, status ≥ 3:1) still hold.

## Root causes and fixes

1. **Wrong active-theme path.** `defaultOmarchyThemeDir()` now probes XDG state
   (`$XDG_STATE_HOME` or `~/.local/state/omarchy/current/theme`, matching
   `omarchy-theme-set`) first, with the legacy `~/.config/omarchy/current/theme`
   as fallback. `OMARCHY_THEME_DIR` still overrides. `theme.name` is read from
   the state directory beside the palette.
2. **Wrong palette format/key names.** `parseNativeColorsToml()` reads the real
   named keys, including `mode`, `muted`, `dark_background`,
   `lighter_background`, `red`…`magenta` and `bright_*`, mapping them to ANSI
   slots 0–15. Legacy `colorN` files and the four generated terminal formats
   are still accepted; terminal configs supply cursor/selection details.
3. **Accent/status drift.** `omarchyTokens()` now uses the theme's own ANSI
   colours for status/diff tokens and its named surface shades for
   `--panel`/`--surface`/`--bubble`. Contrast nudges preserve the theme's hue
   by moving toward the theme's own bright/light foreground instead of pure
   white.
4. **Stale anti-flash cache.** `theme.ts` now writes and accepts only
   `schema: 2` in `graphview.omarchy`; `index.html` applies cached tokens only
   when `cached.schema === 2`, so colours produced by the old mapping can never
   be reapplied. The next fetch recomputes them.
5. **CSS.** Audited all client stylesheets: there are no hard-coded colours
   outside the `:root` token blocks; everything else already uses tokens or
   `color-mix()` of tokens. No CSS change was needed.

## Anything to do outside this repository

Nothing is required for the normal case: the fix reads Omarchy's generated
state read-only. If a nonstandard setup puts the active theme somewhere else,
set `OMARCHY_THEME_DIR` to that theme directory in Graphview's server
environment (no repo edits needed). If the desktop theme itself is wrong,
use `omarchy theme set <name>` or overlay `colors.toml` in
`~/.config/omarchy/themes/<slug>/` as the skill describes — never edit
`/usr/share/omarchy/`.
