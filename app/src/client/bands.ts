/** A named set of nodes that should read as one group on the canvas. */
export interface BandGroup {
  key: string;
  label: string;
  nodeIds: readonly string[];
}

/** A background band rectangle in flow coordinates. */
export interface Band {
  key: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Rect { x: number; y: number; w: number; h: number }

/**
 * Bounding box around each group's placed nodes, padded. Groups with fewer than
 * two placed nodes are skipped (a band around one card is noise). Largest band
 * first, so nested groups paint on top of the ones they sit inside.
 */
export function computeBands(groups: readonly BandGroup[], rects: ReadonlyMap<string, Rect>, pad = 16): Band[] {
  const bands: Band[] = [];
  for (const group of groups) {
    const members = group.nodeIds.map((id) => rects.get(id)).filter((r): r is Rect => !!r);
    if (members.length < 2) continue;
    const x = Math.min(...members.map((r) => r.x)) - pad;
    const y = Math.min(...members.map((r) => r.y)) - pad;
    const right = Math.max(...members.map((r) => r.x + r.w)) + pad;
    const bottom = Math.max(...members.map((r) => r.y + r.h)) + pad;
    bands.push({ key: group.key, label: group.label, x, y, w: right - x, h: bottom - y });
  }
  return bands.sort((a, b) => b.w * b.h - a.w * a.h);
}
