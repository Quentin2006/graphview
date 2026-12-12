// Pure classification of a failed output check: an environment problem (missing tool or
// dependency, network, disk, timeout, container runtime) versus a failure of the node's code.
// No I/O and no engine imports. Unknown output is "code" (the conservative default), so only
// positive environment evidence changes how a failure is counted.

export type CheckFailureClass = "environment" | "code";

/** Output the check itself could not run or the machine under it broke. */
const ENVIRONMENT_OUTPUT = [
  /command not found/i, /^[^\n:]+: (?:line )?\d+: [^\n:]+: not found$/m,
  /cannot find module '(?!\.)/i, /\bMODULE_NOT_FOUND\b/,
  /\bENOSPC\b|no space left on device/i,
  /\bENOMEM\b|out of memory|oomkilled|cannot allocate memory/i,
  /\bEAI_AGAIN\b|\bENOTFOUND\b|\bECONNREFUSED\b|\bECONNRESET\b|\bETIMEDOUT\b|\bEHOSTUNREACH\b/i,
  /network is (?:unreachable|down)|could not resolve host|temporary failure in name resolution|getaddrinfo/i,
  /container state improper|no such container|container .* not running/i,
  /cannot connect to the (?:docker daemon|podman socket)/i,
  /cannot start container|failed to start container/i,
];

/** Exit codes that mean the command never ran (or was killed), not that it ran and failed. */
const ENVIRONMENT_CODES = new Set([124, 125, 126, 127, 137]);

export interface CheckOutcome {
  code: number;
  out: string;
  killed?: boolean;
  timedOut?: boolean;
  /** Set only when the check container could not be started at all. */
  containerUnavailable?: string;
}

export function classifyCheckFailure(result: CheckOutcome): CheckFailureClass {
  if (result.containerUnavailable) return "environment";
  if (result.killed || result.timedOut) return "environment";
  if (ENVIRONMENT_CODES.has(result.code)) return "environment";
  return ENVIRONMENT_OUTPUT.some((re) => re.test(result.out)) ? "environment" : "code";
}
