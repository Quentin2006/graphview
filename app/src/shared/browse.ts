// Types for the read-only folder browser (GET /api/fs/dirs), shared by server and client.

/** A sub-directory of the listed folder. isProject: it contains a `.git` or `.graph` directory. */
export interface BrowseEntry { name: string; path: string; isProject: boolean }

export interface BrowseResult {
  /** Absolute real path being listed. */
  path: string;
  /** Its parent directory, or null at the filesystem root. */
  parent: string | null;
  /** The user's home directory (os.homedir()). */
  home: string;
  entries: BrowseEntry[];
}
