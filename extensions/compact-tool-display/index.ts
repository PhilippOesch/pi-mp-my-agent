/**
 * Compact Tool Display
 *
 * Registers a tool renderer resolver that wraps every tool call. Collapsed,
 * a tool shows exactly two lines: the title line (state icon, tool name,
 * args summary) and the duration line. Expanded, rendering delegates to
 * pi's default renderers with the state icon prepended to the title line.
 */

import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { stateIcon, summarizeArgs } from "./format.ts";

/** Component that renders fixed lines, each cut to the viewport width. */
function linesComponent(lines: () => string[]): Component {
  return {
    render: (width) => lines().map((line) => truncateToWidth(line, width, "...")),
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
      const rest = lines.slice(1).map((line) => truncateToWidth(line, width, "..."));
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
  return summary ? `${icon} ${title} ${theme.fg("muted", summary)}` : `${icon} ${title}`;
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
      return child ? withIconPrefix(child, icon) : linesComponent(() => expandedFallbackLines(toolName, args, theme, icon));
    }
    return linesComponent(() => [collapsedTitleLine(toolName, args, theme, icon)]);
  };
}
