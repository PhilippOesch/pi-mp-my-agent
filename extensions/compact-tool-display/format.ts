/**
 * Pure formatting helpers for the compact tool display.
 *
 * Mirrors pi's own render-utils semantics (duration format, collapsed
 * key=value pairs cut to a character limit), which are not exported from
 * the package root.
 */

/** Collapsed args are cut to this many characters, like pi's render-utils. */
const COLLAPSED_ARGS_CHARS = 100;

/** Duration as `4.2s` below a minute, then `1m 30s` and `2h 3m 4s`. */
export function formatDuration(ms: number): string {
    const seconds = ms / 1000;
    if (seconds < 60) return `${seconds.toFixed(1)}s`;
    const totalSeconds = Math.floor(seconds);
    const minutes = Math.floor(totalSeconds / 60);
    const remainder = totalSeconds % 60;
    if (minutes < 60) return `${minutes}m ${remainder}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

/** State icon on the title line: `›` collapsed, `⌄` expanded. */
export function stateIcon(expanded: boolean): string {
    return expanded ? "⌄" : "›";
}

/**
 * One-line args summary: `key=value` pairs for objects, `args=<json>` for
 * everything else, cut to the character limit with a trailing ellipsis.
 * Undefined when there is nothing to show.
 */
export function summarizeArgs(args: unknown): string | undefined {
    if (args == null) return undefined;
    const entries =
        typeof args === "object" && !Array.isArray(args)
            ? Object.entries(args)
            : [["args", args]];
    if (entries.length === 0) return undefined;
    const pairs = entries
        .map(
            ([key, value]) =>
                `${key}=${JSON.stringify(value) ?? String(value)}`,
        )
        .join(" ");
    if (pairs.length > COLLAPSED_ARGS_CHARS) {
        return `${pairs.slice(0, COLLAPSED_ARGS_CHARS - 3)}...`;
    }
    return pairs;
}
