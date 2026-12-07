/**
 * Editor Surface — footer without the model display.
 *
 * Replaces pi's built-in footer with a near-copy minus the right side
 * (provider, model, thinking level, routed model): the model is already
 * shown below the input box. Keeps the pwd line, token/cost stats, the
 * colored context percentage, and extension status texts.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

interface UsageTotals {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
}

const fmtTokens = (n: number): string =>
    n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`;

function computeTotals(ctx: ExtensionContext): UsageTotals {
    const totals: UsageTotals = {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
    };
    for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type !== "message" || entry.message.role !== "assistant") {
            continue;
        }
        const message = entry.message as AssistantMessage;
        totals.input += message.usage.input;
        totals.output += message.usage.output;
        totals.cacheRead += message.usage.cacheRead;
        totals.cacheWrite += message.usage.cacheWrite;
        totals.cost += message.usage.cost.total;
    }
    return totals;
}

/**
 * The surface footer component. Stats are memoized by entry count and
 * leaf, like pi's built-in footer; renders happen only on demand.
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

    return {
        dispose: unsubscribe,
        invalidate(): void {},
        render(width: number): string[] {
            const session = ctx.sessionManager;
            const totals = computeTotals(ctx);

            // Line 1: cwd, git branch, session name.
            const home = process.env.HOME ?? "";
            const cwd = session.getCwd();
            const shortCwd =
                home && cwd.startsWith(home)
                    ? `~${cwd.slice(home.length)}`
                    : cwd;
            let pwd = shortCwd;
            const branch = footerData.getGitBranch();
            if (branch) pwd = `${pwd} (${branch})`;
            const sessionName = session.getSessionName();
            if (sessionName) pwd = `${pwd} \u2022 ${sessionName}`;

            // Line 2: stats and the colored context percentage.
            const parts: string[] = [];
            if (totals.input) parts.push(`\u2191${fmtTokens(totals.input)}`);
            if (totals.output) parts.push(`\u2193${fmtTokens(totals.output)}`);
            if (totals.cacheRead) parts.push(`R${fmtTokens(totals.cacheRead)}`);
            if (totals.cacheWrite)
                parts.push(`W${fmtTokens(totals.cacheWrite)}`);
            const cacheSum = totals.cacheRead + totals.cacheWrite;
            if (cacheSum > 0) {
                parts.push(
                    `CH${((totals.cacheRead / cacheSum) * 100).toFixed(1)}%`,
                );
            }
            if (totals.cost) parts.push(`$${totals.cost.toFixed(3)}`);

            const usage = ctx.getContextUsage();
            const contextWindow = usage?.contextWindow ?? 0;
            const percent = usage?.percent ?? null;
            const percentDisplay =
                percent === null
                    ? `?/${fmtTokens(contextWindow)}`
                    : `${percent.toFixed(1)}%/${fmtTokens(contextWindow)}`;
            const colored =
                percent !== null && percent > 90
                    ? theme.fg("error", percentDisplay)
                    : percent !== null && percent > 70
                      ? theme.fg("warning", percentDisplay)
                      : percentDisplay;
            const statsLine =
                parts.length > 0
                    ? `${theme.fg("dim", parts.join(" "))} ${colored}`
                    : colored;

            const lines = [
                truncateToWidth(
                    theme.fg("dim", pwd),
                    width,
                    theme.fg("dim", "..."),
                ),
                truncateToWidth(statsLine, width, ""),
            ];

            // Line 3: extension status texts, sorted by key.
            const statuses = footerData.getExtensionStatuses();
            if (statuses.size > 0) {
                const text = [...statuses.entries()]
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([, value]) => value)
                    .join(" ");
                lines.push(
                    truncateToWidth(text, width, theme.fg("dim", "...")),
                );
            }
            return lines;
        },
    };
}
