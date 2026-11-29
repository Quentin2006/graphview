/** One project Graphview can serve. Pure type: shared by server and client. */
export interface ProjectSummary {
  /** projectId(path): stable, also the route id. */
  id: string;
  /** basename of the path. */
  name: string;
  /** Absolute real path of the project directory. */
  path: string;
  /** The project the server was started with; it cannot be removed. */
  isDefault: boolean;
  /** The path no longer exists as a directory. */
  missing: boolean;
}
