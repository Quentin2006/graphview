// Shared types for the server-side workflow importers (n8n, GitHub Actions, native Graphview JSON).
// A converter is pure: it parses text, maps the source workflow onto an ordinary Graph and reports
// what it mapped, dropped or could not understand. It never touches disk, the engine or a network.
import type { Graph } from "../../shared/types.ts";

export type ImportFormat = "auto" | "n8n" | "github-actions" | "graphview";
export type ConcreteImportFormat = Exclude<ImportFormat, "auto">;

export type ReportLevel = "error" | "warning" | "info";

/** One line of the conversion report shown in the import preview. */
export interface ReportEntry {
  level: ReportLevel;
  /** Stable machine code, e.g. "dropped-trigger". */
  code: string;
  /** Source node/job name, or "" for a whole-file entry. */
  source: string;
  message: string;
}

/** Accounting totals: mapped + dropped === source; synthetic nodes are extra. */
export interface ReportCounts {
  source: number;
  mapped: number;
  dropped: number;
  synthetic: number;
  warnings: number;
  infos: number;
  errors: number;
}

export interface ConversionReport {
  entries: ReportEntry[];
  counts: ReportCounts;
}

export interface ConvertOptions {
  /** Keep disabled source nodes as ordinary agents instead of dropping and splicing them. */
  includeDisabled?: boolean;
  /** Original file name, used only as a fallback graph name. */
  fileName?: string;
}

export interface ConversionResult {
  format: ConcreteImportFormat;
  /** The converted graph; null only when parsing/shape/caps blocked the conversion. */
  graph: Graph | null;
  /** Blocking errors (conversion and validateGraph). Warnings never appear here. */
  errors: string[];
  report: ConversionReport;
}

export interface Converter {
  format: ConcreteImportFormat;
  convert(text: string, options?: ConvertOptions): ConversionResult;
}
