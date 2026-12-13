/**
 * Editor Surface — the Surface footer.
 *
 * Replaces pi's built-in footer with a near-copy minus the right side
 * (provider, model, thinking level, routed model) and without session cost,
 * the auto-compact indicator, and the experimental badge. Everything kept
 * matches pi's built-in footer on purpose: divergence is a defect.
 *
 * Two pure functions carry the behavior: computeSessionStats walks the
 * session entries, buildFooterLines turns the gathered data into lines.
 * makeSurfaceFooter is the adapter — it gathers from the extension
 * context and memoizes like pi's built-in footer.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

/** Minimal usage shape the stats walk needs; real usage objects satisfy it. */
interface UsageLike {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
}

/** Minimal entry shape the stats walk needs; real session entries satisfy it. */
interface StatsEntryLike {
    type: string;
    usage?: UsageLike;
    message?: { role: string; usage?: UsageLike };
}

/** Token totals over a whole session, plus the latest cache-hit rate. */
export interface SessionStats {
    totals: UsageLike;
    latestCacheHitRate?: number;
}

/**
 * Usage totals from session entries of every type — usage entries,
 * assistant and tool-result messages, branch summaries, compactions —
 * matching pi's built-in footer. The hit rate is the latest assistant
 * message's share of prompt tokens read from cache.
 */
export function computeSessionStats(
    entries: readonly StatsEntryLike[],
): SessionStats {
    const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let latestCacheHitRate: number | undefined;
    const add = (usage: UsageLike | undefined): void => {
        if (!usage) return;
        totals.input += usage.input;
        totals.output += usage.output;
        totals.cacheRead += usage.cacheRead;
        totals.cacheWrite += usage.cacheWrite;
    };
    for (const entry of entries) {
        if (entry.type === "usage") {
            add(entry.usage);
        } else if (
            entry.type === "message" &&
            entry.message?.role === "assistant"
        ) {
            const usage = entry.message.usage;
            add(usage);
            const promptTokens = usage
                ? usage.input + usage.cacheRead + usage.cacheWrite
                : 0;
            latestCacheHitRate =
                promptTokens > 0
                    ? (usage!.cacheRead / promptTokens) * 100
                    : undefined;
        } else if (
            entry.type === "message" &&
            entry.message?.role === "toolResult"
        ) {
            add(entry.message.usage);
        } else if (
            entry.type === "branch_summary" ||
            entry.type === "compaction"
        ) {
            add(entry.usage);
        }
    }
    return { totals, latestCacheHitRate };
}

/** The gathered facts the footer lines are built from. */
export interface FooterData {
    totals: UsageLike;
    latestCacheHitRate?: number;
    /** Context window of the active model. */
    contextWindow: number;
    /** Context usage percent, or null when unknown (right after compaction). */
    percent: number | null;
    cwd: string;
    home: string;
    branch: string | null;
    sessionName: string | null;
    statuses: ReadonlyMap<string, string>;
}

/** The theme surface the builder needs. */
export interface FooterTheme {
    fg(kind: string, text: string): string;
}

/** Token counts, compact, exactly like pi's built-in footer. */
function fmtTokens(count: number): string {
    if (count < 1000) return `${count}`;
    if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
    if (count < 1000000) return `${Math.round(count / 1000)}k`;
    if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
    return `${Math.round(count / 1000000)}M`;
}

/** cwd with home replaced by ~, exactly like pi's built-in footer. */
function shortenCwd(cwd: string, home: string): string {
    if (!home) return cwd;
    const resolvedCwd = resolve(cwd);
    const resolvedHome = resolve(home);
    const relativeToHome = relative(resolvedHome, resolvedCwd);
    const isInsideHome =
        relativeToHome === "" ||
        (relativeToHome !== ".." &&
            !relativeToHome.startsWith(`..${sep}`) &&
            !isAbsolute(relativeToHome));
    if (!isInsideHome) return cwd;
    return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

/** The Surface footer's three lines: pwd, stats, extension statuses. */
export function buildFooterLines(
    data: FooterData,
    theme: FooterTheme,
    width: number,
): string[] {
    // Line 1: cwd, git branch, session name.
    let pwd = shortenCwd(data.cwd, data.home);
    if (data.branch) pwd = `${pwd} (${data.branch})`;
    if (data.sessionName) pwd = `${pwd} \u2022 ${data.sessionName}`;

    // Line 2: stats and the colored context percentage.
    const parts: string[] = [];
    if (data.totals.input) parts.push(`\u2191${fmtTokens(data.totals.input)}`);
    if (data.totals.output)
        parts.push(`\u2193${fmtTokens(data.totals.output)}`);
    if (data.totals.cacheRead)
        parts.push(`R${fmtTokens(data.totals.cacheRead)}`);
    if (data.totals.cacheWrite)
        parts.push(`W${fmtTokens(data.totals.cacheWrite)}`);
    if (
        (data.totals.cacheRead > 0 || data.totals.cacheWrite > 0) &&
        data.latestCacheHitRate !== undefined
    ) {
        parts.push(`CH${data.latestCacheHitRate.toFixed(1)}%`);
    }
    const percentDisplay =
        data.percent === null
            ? `?/${fmtTokens(data.contextWindow)}`
            : `${data.percent.toFixed(1)}%/${fmtTokens(data.contextWindow)}`;
    const colored =
        data.percent !== null && data.percent > 90
            ? theme.fg("error", percentDisplay)
            : data.percent !== null && data.percent > 70
              ? theme.fg("warning", percentDisplay)
              : percentDisplay;
    const statsLine =
        parts.length > 0
            ? `${theme.fg("dim", parts.join(" "))} ${colored}`
            : colored;

    const lines = [
        truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "...")),
        truncateToWidth(statsLine, width, ""),
    ];

    // Line 3: extension status texts, sorted by key.
    if (data.statuses.size > 0) {
        const text = [...data.statuses.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([, value]) => value)
            .join(" ");
        lines.push(truncateToWidth(text, width, theme.fg("dim", "...")));
    }
    return lines;
}

/**
 * Cached stats. Keyed like pi's built-in footer, minus the entry count:
 * the extension context hides `getEntryCount`, and pi's own memo notes
 * that every append moves the leaf — so the leaf covers entry growth.
 */
interface Memo {
    sessionId: string;
    leafId: string | null;
    modelId: string;
    stats: SessionStats;
    contextWindow: number;
    percent: number | null;
}

/**
 * The Surface footer adapter: gathers from the extension context, keeps
 * pi's memo (session, leaf, entry count, model), and lets the pure
 * builder render. Re-renders on branch change; stateless otherwise.
 */
export function makeSurfaceFooter(
    ctx: ExtensionContext,
    _tui: unknown,
    theme: Theme,
    footerData: {
        getGitBranch(): string | null;
        onBranchChange(callback: () => void): () => void;
        getExtensionStatuses(): ReadonlyMap<string, string>;
    },
) {
    const unsubscribe = footerData.onBranchChange(() => {
        // Re-render on branch change; the component itself is stateless.
    });

    let memo: Memo | undefined;

    return {
        dispose: unsubscribe,
        invalidate(): void {},
        render(width: number): string[] {
            const session = ctx.sessionManager;
            const sessionId = session.getSessionId();
            const leafId = session.getLeafId();
            const modelId = ctx.model?.id ?? "";
            if (
                !memo ||
                memo.sessionId !== sessionId ||
                memo.leafId !== leafId ||
                memo.modelId !== modelId
            ) {
                const stats = computeSessionStats(session.getEntries());
                const usage = ctx.getContextUsage();
                memo = {
                    sessionId,
                    leafId,
                    modelId,
                    stats,
                    contextWindow: usage?.contextWindow ?? 0,
                    percent: usage?.percent ?? null,
                };
            }
            return buildFooterLines(
                {
                    totals: memo.stats.totals,
                    latestCacheHitRate: memo.stats.latestCacheHitRate,
                    contextWindow: memo.contextWindow,
                    percent: memo.percent,
                    cwd: session.getCwd(),
                    home: process.env.HOME ?? "",
                    branch: footerData.getGitBranch(),
                    sessionName: session.getSessionName() ?? null,
                    statuses: footerData.getExtensionStatuses(),
                },
                theme,
                width,
            );
        },
    };
}
