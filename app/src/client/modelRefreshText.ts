import type { ModelsRefreshResult } from "../shared/settings.ts";

/** Summarize provider changes without exposing skipped or static catalogs. */
export function refreshLines(result: ModelsRefreshResult, nameOf: (ref: string) => string): string[] {
  const lines: string[] = [];
  for (const provider of result.providers) {
    if (provider.status === "error") {
      lines.push(`${provider.name}: failed — ${provider.error ?? "Unknown error"}`);
    } else if (provider.status === "ok" && (provider.added.length || provider.removed.length)) {
      const parts: string[] = [];
      if (provider.added.length) {
        const names = provider.added.slice(0, 5).map(nameOf);
        if (provider.added.length > 5) names.push(`and ${provider.added.length - 5} more`);
        parts.push(`${provider.added.length} new (${names.join(", ")})`);
      }
      if (provider.removed.length) parts.push(`${provider.removed.length} removed`);
      lines.push(`${provider.name}: ${parts.join(", ")}`);
    }
  }
  return lines.length ? lines : ["No new models"];
}
