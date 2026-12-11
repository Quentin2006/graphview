/**
 * Lowest canvas zoom. This floor limits how far the user can zoom out, so it
 * must stay low enough for Fit View to shrink a wide graph into the pane. It
 * must not depend on the window breakpoint: a wide window can still leave a
 * narrow canvas once the sidebar and right panel take their space.
 */
export const CANVAS_MIN_ZOOM = 0.1;
