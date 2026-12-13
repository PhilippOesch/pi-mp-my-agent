/**
 * Compact Tool Display
 *
 * Registers a tool renderer resolver that wraps every tool call. Collapsed,
 * a tool shows exactly two lines: the title line (state icon, tool name,
 * args summary) and the duration line. Expanded, rendering delegates to
 * pi's default renderers with the state icon prepended to the title line.
 */

import type {
    ExtensionAPI,
    Theme,
    ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { formatDuration, stateIcon, summarizeArgs } from "./format.ts";

/** Component that renders fixed lines, each cut to the viewport width. */
function linesComponent(lines: () => string[]): Component {
    return {
        render: (width) =>
            lines().map((line) => truncateToWidth(line, width, "...")),
        invalidate: () => {},
    };
}

/** Delegate to a child component, prepending the icon to its first line. */
function withIconPrefix(child: Component, icon: string): Component {
    return {
        render: (width) => {
            const lines = child.render(width);
            if (lines.length === 0) return [icon];
            const first = truncateToWidth(`${icon} ${lines[0]}`, width, "...");
            const rest = lines
                .slice(1)
                .map((line) => truncateToWidth(line, width, "..."));
            return [first, ...rest];
        },
        invalidate: () => child.invalidate(),
    };
}

/** Start the row's clock once execution starts, like pi's render-utils. */
function startClock(state: Record<string, unknown>): void {
    if (state.startedAt === undefined) {
        state.startedAt = Date.now();
    }
}

/** Collapsed title line: icon, tool name, args summary. */
function collapsedTitleLine(
    toolName: string,
    args: unknown,
    theme: Theme,
    icon: string,
): string {
    const title = theme.fg("toolTitle", theme.bold(toolName));
    const summary = summarizeArgs(args);
    return summary
        ? `${icon} ${title} ${theme.fg("muted", summary)}`
        : `${icon} ${title}`;
}

/** Expanded call lines without a base renderer: title plus pretty-printed args. */
function expandedFallbackLines(
    toolName: string,
    args: unknown,
    theme: Theme,
    icon: string,
): string[] {
    const lines = [`${icon} ${theme.fg("toolTitle", theme.bold(toolName))}`];
    const json = JSON.stringify(args, null, 2);
    if (json) {
        lines.push("", ...json.split("\n"));
    }
    return lines;
}

/**
 * Build the wrapped call renderer for one tool. Collapsed, it renders one
 * title line. Expanded, it delegates to the base renderer and prepends the
 * icon, or falls back to pretty-printed JSON args when there is no base.
 */
export function createCallRenderer(
    toolName: string,
    base: ToolRenderers | undefined,
): NonNullable<ToolRenderers["renderCall"]> {
    return (args, theme, context) => {
        if (context.executionStarted) {
            startClock(context.state);
        }
        const icon = stateIcon(context.expanded);
        if (context.expanded) {
            const child = base?.renderCall?.(args, theme, context);
            return child
                ? withIconPrefix(child, icon)
                : linesComponent(() =>
                      expandedFallbackLines(toolName, args, theme, icon),
                  );
        }
        return linesComponent(() => [
            collapsedTitleLine(toolName, args, theme, icon),
        ]);
    };
}

/** Per-row timer state, shared between the call and result renderers. */
interface TimerState {
    startedAt?: number;
    endedAt?: number;
    interval?: ReturnType<typeof setInterval>;
}

/**
 * The duration line: `Took` with the recorded duration for a final result,
 * `Elapsed` from the row's own clock while running. Undefined without any
 * timing information.
 */
function timerLine(
    state: TimerState,
    context: { durationMs: number | undefined },
    isPartial: boolean,
    theme: Theme,
): string | undefined {
    if (!isPartial && context.durationMs !== undefined) {
        return theme.fg(
            "muted",
            `  Took ${formatDuration(context.durationMs)}`,
        );
    }
    if (state.startedAt === undefined) {
        return undefined;
    }
    const endTime = state.endedAt ?? Date.now();
    return theme.fg(
        "muted",
        `  ${isPartial ? "Elapsed" : "Took"} ${formatDuration(endTime - state.startedAt)}`,
    );
}

/** Expanded result lines without a base renderer: the full text output. */
function fallbackResultLines(
    result: { content: Array<{ type: string; text?: string }> },
    theme: Theme,
): string[] {
    const text = result.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
    return text
        ? text.split("\n").map((line) => theme.fg("toolOutput", line))
        : [];
}

/**
 * Build the wrapped result renderer for one tool. Collapsed, it renders
 * exactly one duration line (or nothing without timing information).
 * Expanded, it delegates to the base renderer unchanged, or falls back to
 * the full text output when there is no base.
 */
export function createResultRenderer(
    toolName: string,
    base: ToolRenderers | undefined,
): NonNullable<ToolRenderers["renderResult"]> {
    return (result, options, theme, context) => {
        const state = context.state as TimerState;
        if (
            state.startedAt !== undefined &&
            options.isPartial &&
            !options.expanded &&
            !state.interval
        ) {
            state.interval = setInterval(() => context.invalidate(), 1000);
        }
        if (!options.isPartial || context.isError) {
            if (state.interval) {
                clearInterval(state.interval);
                state.interval = undefined;
            }
            state.endedAt ??= Date.now();
        }
        if (options.expanded) {
            const child = base?.renderResult?.(result, options, theme, context);
            return (
                child ??
                linesComponent(() => fallbackResultLines(result, theme))
            );
        }
        return linesComponent(() => {
            const line = timerLine(state, context, options.isPartial, theme);
            return line ? [line] : [];
        });
    };
}

/**
 * Extension entry: register a resolver that wraps every tool call —
 * built-in, extension, and MCP — with the compact renderers. It runs last
 * in extension load order, so it wraps whatever earlier resolvers and the
 * tool itself produce.
 */
export default function (pi: ExtensionAPI): void {
    pi.registerToolRenderer((toolName, next) => {
        const base = next();
        return {
            renderShell: base?.renderShell ?? "default",
            renderCall: createCallRenderer(toolName, base),
            renderResult: createResultRenderer(toolName, base),
        };
    });
}
