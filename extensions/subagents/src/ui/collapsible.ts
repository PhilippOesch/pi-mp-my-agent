import type { Theme } from "@earendil-works/pi-coding-agent";

export interface CollapsibleOptions {
  expanded: boolean;
  /** Maximum number of rows visible when collapsed. */
  maxCollapsedRows: number;
  /** Pre-rendered rows that are always visible and never counted against the cap. */
  footer?: string[];
  /**
   * When the "(Ctrl+O to expand)" hint line shows in collapsed form.
   * "skipped" (default): only when rows were capped.
   */
  hint?: "skipped" | "always" | "never";
}

/**
 * Turns a list of pre-rendered rows (theme already applied) into a display
 * block. Collapsed form shows the last `maxCollapsedRows` rows, announced by
 * a skipped counter, then footer rows, then the hint line. Expanded form
 * shows all rows and the footer, without counter or hint.
 */
export function renderCollapsible(
  theme: Theme,
  rows: string[],
  opts: CollapsibleOptions,
): string {
  const footer = opts.footer ?? [];
  const hintRule = opts.hint ?? "skipped";
  if (opts.expanded) {
    return assemble(rows.join("\n").trimEnd(), footer);
  }

  const cap = opts.maxCollapsedRows;
  const skipped = rows.length > cap ? rows.length - cap : 0;
  const visible = skipped > 0 ? rows.slice(-cap) : rows;
  const head: string[] = [];
  if (skipped > 0) head.push(theme.fg("muted", `... ${skipped} earlier items`));
  head.push(...visible);
  const rowsText = head.join("\n").trimEnd();

  const showHint =
    hintRule === "always" || (hintRule === "skipped" && skipped > 0);
  return assemble(
    rowsText,
    footer,
    showHint ? theme.fg("muted", "(Ctrl+O to expand)") : undefined,
  );
}

function assemble(rowsText: string, footer: string[], hint?: string): string {
  const lines = rowsText ? [rowsText, ...footer] : [...footer];
  if (hint) lines.push(hint);
  return lines.join("\n");
}
