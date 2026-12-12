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
