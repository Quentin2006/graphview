/** Display title for graphs created before titles were stored. */
export function humanizeGraphId(id: string): string {
  const text = id.replace(/[-_]+/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function graphTitle(name: string, title?: string): string {
  return title?.trim() || humanizeGraphId(name);
}
