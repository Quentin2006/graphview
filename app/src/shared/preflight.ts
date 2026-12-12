// Run-preflight sheet types (shared by the server check and the client sheet).

export type PreflightStatus = "pass" | "warn" | "fail";

export interface PreflightItem {
  id: string;
  label: string;
  status: PreflightStatus;
  detail: string;
  /** One-line fix shown when the item is not a pass. */
  fix?: string;
}

export interface PreflightResult {
  /** True when no item failed (warnings may still be present). */
  ok: boolean;
  items: PreflightItem[];
}

/** Whether the sheet must be shown instead of starting: failures always block; warnings block
 *  only a fresh start — a plain resume ignores them (the server applies the same rule). */
export function preflightBlocksStart(pre: PreflightResult, opts: { resuming?: boolean } = {}): boolean {
  return !pre.ok || (!opts.resuming && pre.items.some((i) => i.status === "warn"));
}
