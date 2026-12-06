import { useEffect, useState } from "react";

/** Below this width the app uses the phone layout (off-canvas sidebar, one view at a time). */
export const MOBILE_MAX_WIDTH = 759;
export const MOBILE_QUERY = `(max-width: ${MOBILE_MAX_WIDTH}px)`;

/** Which half of the phone layout is on screen. */
export type PhoneView = "canvas" | "panel";

/** True when the viewport is phone-sized. Missing matchMedia (tests, old engines) counts as desktop. */
export function isMobileWidth(width: number | undefined): boolean {
  return typeof width === "number" && width <= MOBILE_MAX_WIDTH;
}

/** Minimal matchMedia-based hook; re-renders when the breakpoint is crossed. */
export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(() => readMobile());
  useEffect(() => {
    if (typeof globalThis.matchMedia !== "function") return;
    const mq = globalThis.matchMedia(MOBILE_QUERY);
    const sync = () => setMobile(mq.matches);
    sync();
    mq.addEventListener?.("change", sync);
    return () => mq.removeEventListener?.("change", sync);
  }, []);
  return mobile;
}

function readMobile(): boolean {
  if (typeof globalThis.matchMedia !== "function") return false;
  try { return globalThis.matchMedia(MOBILE_QUERY).matches; } catch { return false; }
}

/**
 * The view to show after a change of selection on a phone: selecting a node
 * opens its panel; clearing the selection (Architect / canvas pane click) keeps the current view.
 */
export function phoneViewAfterSelect(current: PhoneView, selectedNode: boolean): PhoneView {
  return selectedNode ? "panel" : current;
}

/** Whether the off-canvas drawer should be shown. */
export function drawerVisible(mobile: boolean, drawerOpen: boolean): boolean {
  return mobile && drawerOpen;
}
