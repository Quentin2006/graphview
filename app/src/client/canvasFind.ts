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
export function findNodes(nodes: readonly FindNode[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return nodes
    .filter((n) => [n.id, n.title, n.kind, n.status].some((field) => field.toLowerCase().includes(q)))
    .map((n) => n.id);
}
