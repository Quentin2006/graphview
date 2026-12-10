// Typed client for the library REST routes. Project routes are mounted on the per-project
// API base (see api.ts) so they work through the /api/projects/:pid forwarder, like skillsApi.

import type { LibrarySummary } from "../shared/library.ts";

export type { LibrarySummary };

/** Error body of a library route: the server reports validation problems as `{errors: [...]}`. */
export class LibraryApiError extends Error {
  status: number;
  errors: string[];
  constructor(status: number, errors: string[]) {
    super(errors.join("; "));
    this.status = status;
    this.errors = errors;
  }
}

export const libraryErrText = (e: unknown): string =>
  e instanceof LibraryApiError ? e.errors.join("; ") : e instanceof Error ? e.message : String(e);

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errors = (body as { errors?: unknown }).errors;
    throw new LibraryApiError(res.status, Array.isArray(errors) && errors.length ? errors.map(String) : [res.statusText || `HTTP ${res.status}`]);
  }
  return body as T;
}

const send = (method: string, path: string, body?: unknown, signal?: AbortSignal) =>
  fetch(path, {
    method, signal,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });

const enc = encodeURIComponent;

/** A library list response: effective summaries plus the ids blocked by a malformed entry (sorted). */
export interface LibraryListResult {
  items: LibrarySummary[];
  blocked: string[];
}

/** Functions bound to a project API base (see api.ts). */
export interface ProjectLibraryApi {
  /** Templates usable in this project (merged project > global > builtin), summaries only, plus blocked ids. */
  listTemplates: (signal?: AbortSignal) => Promise<LibraryListResult>;
}

/** Build the library calls for one project, given its API base (e.g. `/api/projects/:pid`). */
export function projectLibrary(base: string): ProjectLibraryApi {
  return {
    listTemplates: (signal) => send("GET", `${base}/library?kind=template`, undefined, signal).then((r) => json<LibraryListResult>(r)),
  };
}

/** Templates usable in one project, by project id (settingsApi-style standalone). */
export const listTemplates = (projectId: string, signal?: AbortSignal) =>
  projectLibrary(`/api/projects/${enc(projectId)}`).listTemplates(signal);
