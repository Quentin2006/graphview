export interface OmarchyColors {
  background: string;            // "#rrggbb", lowercase
  foreground: string;
  accent: string | null;
  cursor: string | null;
  selectionBackground: string | null;
  selectionForeground: string | null;
  /** ANSI colours 0..15, always length 16; null where the theme does not define one. */
  ansi: (string | null)[];
  /** Native colors.toml keys used by Omarchy themes (null when the source is a terminal config). */
  muted: string | null;
  darkBackground: string | null;
  darkerBackground: string | null;
  lighterBackground: string | null;
  /** Named foreground shades from colors.toml. */
  darkForeground: string | null;
  lightForeground: string | null;
  brightForeground: string | null;
  selection: string | null;
  /** "light"/"dark" when declared in colors.toml; null when only inferable. */
  declaredMode: "light" | "dark" | null;
}
export type OmarchyTheme =
  | { available: true; name: string; mode: "light" | "dark"; source: string; version: string; colors: OmarchyColors }
  | { available: false; reason: string };
export const OMARCHY_THEME_PATH = "/api/omarchy/theme";
