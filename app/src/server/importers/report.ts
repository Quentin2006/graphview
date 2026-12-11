// Conversion report: stable codes, capped warning/info lists and accounting totals.
import type { ConversionReport, ReportCounts, ReportEntry, ReportLevel } from "./types.ts";

/** Non-error entries kept per level; later ones are counted and summarised in one entry. */
export const MAX_REPORT_ENTRIES = 100;

export class ReportBuilder {
  private readonly entries: ReportEntry[] = [];
  private readonly kept: Record<"warning" | "info", number> = { warning: 0, info: 0 };
  private readonly suppressed: Record<"warning" | "info", number> = { warning: 0, info: 0 };
  private readonly totals: Record<ReportLevel, number> = { error: 0, warning: 0, info: 0 };
  private tally: Pick<ReportCounts, "source" | "mapped" | "dropped" | "synthetic"> =
    { source: 0, mapped: 0, dropped: 0, synthetic: 0 };

  add(level: ReportLevel, code: string, source: string, message: string): void {
    this.totals[level]++;
    if (level !== "error") {
      if (this.kept[level] >= MAX_REPORT_ENTRIES) { this.suppressed[level]++; return; }
      this.kept[level]++;
    }
    this.entries.push({ level, code, source, message });
  }

  error(code: string, source: string, message: string): void { this.add("error", code, source, message); }
  warning(code: string, source: string, message: string): void { this.add("warning", code, source, message); }
  info(code: string, source: string, message: string): void { this.add("info", code, source, message); }

  count(values: Partial<Pick<ReportCounts, "source" | "mapped" | "dropped" | "synthetic">>): void {
    this.tally = { ...this.tally, ...values };
  }

  build(): ConversionReport {
    const entries = [...this.entries];
    for (const level of ["warning", "info"] as const) {
      const n = this.suppressed[level];
      if (n) entries.push({ level, code: "report-truncated", source: "", message: `${n} more ${level}${n === 1 ? "" : "s"} omitted` });
    }
    return {
      entries,
      counts: { ...this.tally, warnings: this.totals.warning, infos: this.totals.info, errors: this.totals.error },
    };
  }
}
