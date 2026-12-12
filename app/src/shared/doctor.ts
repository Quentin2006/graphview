/** Environment doctor: one status per thing Graphview needs to run. */
export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  id: "node" | "git" | "podman" | "port" | "dirs" | "project" | "tailscale";
  label: string;
  status: DoctorStatus;
  /** What was found (version, path, state). */
  detail: string;
  /** What to do when the status is warn or fail. */
  hint?: string;
}

/** GET /doctor. `ok` is true when no check failed; warnings never make it false. */
export interface DoctorReport {
  ok: boolean;
  checkedAt: string;
  checks: DoctorCheck[];
}
