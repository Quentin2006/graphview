/** One canvas node as the find box sees it. */
export interface FindNode {
  id: string;
  title: string;
  kind: string;
  status: string;
}

/**
 * Node ids matching a find query, in graph order. A node matches when the query
 * (case-insensitive) is a substring of its id, title, kind or status. An empty
 * query matches nothing.
 */
/**
 * Next active-match index when cycling by `direction` (+1/-1). From the
 * initial -1 (nothing active yet) forward lands on 0 and backward on the
 * last match; otherwise it wraps around. Returns -1 when there are no matches.
 */
export function nextFindIndex(current: number, count: number, direction: number): number {
  if (count <= 0) return -1;
  if (current < 0) return direction > 0 ? 0 : count - 1;
  return ((current + direction) % count + count) % count;
}

export function findNodes(nodes: readonly FindNode[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return nodes
    .filter((n) => [n.id, n.title, n.kind, n.status].some((field) => field.toLowerCase().includes(q)))
    .map((n) => n.id);
}
