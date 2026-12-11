/**
 * Launch deep links from notifications: /?project=<pid>&graph=<name>&node=<id>&item=<inbox id>.
 * Parsed once at boot (query beats the last-opened graph) and stripped from the URL.
 */
export interface DeepLink {
  project?: string;
  graph?: string;
  node?: string;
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

/** The same URL without the deep-link parameters; other query parameters and the hash are kept. */
export function stripDeepLink(href: string): string {
  const url = new URL(href);
  for (const key of KEYS) url.searchParams.delete(key);
  return `${url.pathname}${url.search}${url.hash}`;
}
