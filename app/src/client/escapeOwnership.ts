/**
 * Escape ownership for overlays opened above the canvas. The global canvas
 * shortcut (App) checks this before consuming Escape, so the most recently
 * opened overlay closes instead of the node selection being reset.
 */
const held: symbol[] = [];

/** Mark an overlay open; call the returned release when it closes. */
export function holdEscape(): () => void {
  const id = Symbol("escape-overlay");
  held.push(id);
  return () => {
    const i = held.lastIndexOf(id);
    if (i !== -1) held.splice(i, 1);
  };
}

/** True while at least one overlay owns Escape. */
export function escapeHeld(): boolean {
  return held.length > 0;
}
