/**
 * Launch deep links from notifications: /?project=<pid>&graph=<name>&node=<id>&item=<inbox id>.
 * Parsed once at boot (query beats the last-opened graph) and stripped from the URL.
 */
export interface DeepLink {
  project?: string;
  graph?: string;
  node?: string;
  tab?: "chat" | "node";
  item?: string;
}

const KEYS = ["project", "graph", "node", "item"] as const;

/** Parse the launch query. Empty parameters are dropped; null when nothing is named. */
export function parseDeepLink(search: string): DeepLink | null {
  const params = new URLSearchParams(search);
  const link: DeepLink = {};
  for (const key of KEYS) {
    const value = params.get(key)?.trim();
    if (value) link[key] = value;
  }
  return Object.keys(link).length ? link : null;
}

/** Parse the canonical project/graph/node route, plus the legacy notification query form. */
export function parseViewUrl(input: string): DeepLink | null {
  let url: URL;
  try { url = new URL(input, "http://graphview.invalid"); } catch { return null; }
  const match = /^\/p\/([^/]+)(?:\/g\/([^/]+)(?:\/n\/([^/]+))?)?\/?$/.exec(url.pathname);
  if (match) {
    try {
      const link: DeepLink = { project: decodeURIComponent(match[1]!) };
      if (match[2]) link.graph = decodeURIComponent(match[2]);
      if (match[3]) link.node = decodeURIComponent(match[3]);
      const tab = url.searchParams.get("tab");
      if (tab === "chat" || tab === "node") link.tab = tab;
      return link;
    } catch { return null; }
  }
  return parseDeepLink(url.search);
}

export interface ViewUrlState {
  project: string | null;
  graph: string | null;
  node?: string | null;
  tab: "chat" | "node";
}

/** Serialize the current view into a stable, shareable route. */
export function serializeViewUrl(view: ViewUrlState): string {
  if (!view.project) return "/";
  let path = `/p/${encodeURIComponent(view.project)}`;
  if (view.graph) {
    path += `/g/${encodeURIComponent(view.graph)}`;
    if (view.node) path += `/n/${encodeURIComponent(view.node)}`;
    return `${path}?tab=${view.tab}`;
  }
  return path;
}

/** Add a view to browser history, avoiding duplicate entries for no-op state updates. */
export function pushViewUrl(history: Pick<History, "pushState">, location: Pick<Location, "pathname" | "search" | "hash">, view: ViewUrlState): void {
  const next = serializeViewUrl(view);
  if (`${location.pathname}${location.search}${location.hash}` !== next) history.pushState(null, "", next);
}

/** The same URL without the deep-link parameters; other query parameters and the hash are kept. */
export function stripDeepLink(href: string): string {
  const url = new URL(href);
  for (const key of KEYS) url.searchParams.delete(key);
  return `${url.pathname}${url.search}${url.hash}`;
}
