import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
  EXIT_CODE,
  type AgentScope,
  type SingleResult,
  type SubagentDetails,
  type SubagentToolParams,
} from "../schema/types.ts";
import { createUi } from "./ui.ts";
import { renderCollapsible } from "./collapsible.ts";
import { formatToolCall, formatUsageStats } from "../result/format.ts";
import {
  getDisplayItems,
  getFinalOutput,
  isFailedResult,
  type DisplayItem,
} from "../result/result.ts";

/** Cap for collapsed per-result display items; owned by the UI, not the schema. */
const COLLAPSED_ITEM_COUNT = 5;

export function renderCall(
  args: SubagentToolParams,
  theme: Theme,
  _context: unknown,
) {
  const scope: AgentScope = args.agentScope ?? "user";
  if (args.chain && args.chain.length > 0) {
    let text =
      theme.fg("toolTitle", theme.bold("subagent ")) +
      theme.fg("accent", `chain (${args.chain.length} steps)`) +
      theme.fg("muted", ` [${scope}]`);
    for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
      const step = args.chain[i];
      const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
      const preview =
        cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
      text +=
        "\n  " +
        theme.fg("muted", `${i + 1}.`) +
        " " +
        theme.fg("accent", step.agent) +
        theme.fg("dim", ` ${preview}`);
    }
    if (args.chain.length > 3)
      text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
    return new Text(text, 0, 0);
  }
  if (args.tasks && args.tasks.length > 0) {
    let text =
      theme.fg("toolTitle", theme.bold("subagent ")) +
      theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
      theme.fg("muted", ` [${scope}]`);
    for (const t of args.tasks.slice(0, 3)) {
      const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
      text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
    }
    if (args.tasks.length > 3)
      text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
    return new Text(text, 0, 0);
  }
  const agentName = args.agent || "...";
  const preview = args.task
    ? args.task.length > 60
      ? `${args.task.slice(0, 60)}...`
      : args.task
    : "...";
  let text =
    theme.fg("toolTitle", theme.bold("subagent ")) +
    theme.fg("accent", agentName) +
    theme.fg("muted", ` [${scope}]`);
  text += `\n  ${theme.fg("dim", preview)}`;
  return new Text(text, 0, 0);
}

function aggregateUsage(results: SingleResult[]) {
  const total = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    turns: 0,
  };
  for (const r of results) {
    total.input += r.usage.input;
    total.output += r.usage.output;
    total.cacheRead += r.usage.cacheRead;
    total.cacheWrite += r.usage.cacheWrite;
    total.cost += r.usage.cost;
    total.turns += r.usage.turns;
  }
  return total;
}

function addToolCallRows(
  container: Container,
  displayItems: DisplayItem[],
  theme: Theme,
): void {
  for (const item of displayItems) {
    if (item.type !== "toolCall") continue;
    container.addChild(
      new Text(
        theme.fg("muted", "→ ") +
          formatToolCall(item.name, item.args, theme.fg.bind(theme)),
        0,
        0,
      ),
    );
  }
}

function addOutputMarkdown(
  container: Container,
  finalOutput: string,
  mdTheme: ReturnType<typeof getMarkdownTheme>,
): void {
  if (!finalOutput) return;
  container.addChild(new Spacer(1));
  container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
}

function addTotalUsage(
  container: Container,
  results: SingleResult[],
  theme: Theme,
): void {
  const usageStr = formatUsageStats(aggregateUsage(results));
  if (!usageStr) return;
  container.addChild(new Spacer(1));
  container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
}

function renderCollapsedStep(
  theme: Theme,
  ui: ReturnType<typeof createUi>,
  result: SingleResult,
  label: string,
  emptyLabel: string,
): string {
  const icon = ui.icons.singleResultToIcon(result);
  const displayItems = getDisplayItems(result.messages);
  const modelSuffix = result.model
    ? theme.fg("muted", ` (${result.model})`)
    : "";
  const header = `\n${theme.fg("muted", label)}${theme.fg("accent", result.agent)}${modelSuffix} ${icon}`;
  if (displayItems.length === 0) {
    return `${header}\n${theme.fg("muted", emptyLabel)}`;
  }
  return `${header}\n${renderCollapsible(
    theme,
    displayItemRows(theme, displayItems),
    {
      expanded: false,
      maxCollapsedRows: COLLAPSED_ITEM_COUNT,
      hint: "never",
    },
  )}`;
}

function displayItemRows(theme: Theme, items: DisplayItem[]): string[] {
  return items.map((item) => {
    if (item.type === "text") {
      const preview = item.text.split("\n").slice(0, 3).join("\n");
      return theme.fg("toolOutput", preview);
    }
    return (
      theme.fg("muted", "→ ") +
      formatToolCall(item.name, item.args, theme.fg.bind(theme))
    );
  });
}

function renderResultItem(
  r: SingleResult,
  {
    mode,
    theme,
    mdTheme,
    ui,
  }: {
    mode: "chain" | "parallel";
    theme: Theme;
    mdTheme: ReturnType<typeof getMarkdownTheme>;
    ui: ReturnType<typeof createUi>;
  },
): Container {
  const icon = ui.icons.singleResultToIcon(r);
  const displayItems = getDisplayItems(r.messages);
  const finalOutput = getFinalOutput(r.messages);

  const container = new Container();
  const header =
    mode === "chain"
      ? `${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${icon}`
      : `${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${icon}`;
  container.addChild(new Text(header, 0, 0));
  container.addChild(
    new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0),
  );

  addToolCallRows(container, displayItems, theme);
  addOutputMarkdown(container, finalOutput, mdTheme);

  const usageStr = formatUsageStats(r.usage, r.model);
  if (usageStr) container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));

  return container;
}

function renderExpandedResults(
  header: string,
  details: SubagentDetails,
  mode: "chain" | "parallel",
  theme: Theme,
  mdTheme: ReturnType<typeof getMarkdownTheme>,
  ui: ReturnType<typeof createUi>,
): Container {
  const container = new Container();
  container.addChild(new Text(header, 0, 0));
  for (const r of details.results) {
    container.addChild(new Spacer(1));
    container.addChild(renderResultItem(r, { mode, theme, mdTheme, ui }));
  }
  addTotalUsage(container, details.results, theme);
  return container;
}

function renderResultBody(
  result: AgentToolResult<unknown>,
  { expanded }: { expanded: boolean },
  theme: Theme,
  _context: unknown,
) {
  const ui = createUi(theme);
  const details = result.details as SubagentDetails | undefined;
  if (!details || details.results.length === 0) {
    const text = result.content[0];
    return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
  }

  const mdTheme = getMarkdownTheme();

  if (details.mode === "single" && details.results.length === 1) {
    const r = details.results[0];
    const isError = isFailedResult(r);
    const icon = ui.icons.singleResultToIcon(r);
    const displayItems = getDisplayItems(r.messages);
    const finalOutput = getFinalOutput(r.messages);

    if (expanded) {
      const container = new Container();
      let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
      if (isError && r.stopReason)
        header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
      container.addChild(new Text(header, 0, 0));
      if (isError && r.errorMessage)
        container.addChild(
          new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0),
        );
      container.addChild(new Spacer(1));
      container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
      container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
      container.addChild(new Spacer(1));
      container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
      if (displayItems.length === 0 && !finalOutput) {
        container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
      } else {
        addToolCallRows(container, displayItems, theme);
        addOutputMarkdown(container, finalOutput, mdTheme);
      }
      const usageStr = formatUsageStats(r.usage, r.model);
      if (usageStr) {
        container.addChild(new Spacer(1));
        container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
      }
      return container;
    }

    let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
    if (isError && r.stopReason)
      text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
    const usageStr = formatUsageStats(r.usage, r.model);
    if (isError && r.errorMessage) {
      text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
      if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
    } else if (displayItems.length === 0) {
      text += `\n${theme.fg("muted", "(no output)")}`;
      if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
    } else {
      text += `\n${renderCollapsible(
        theme,
        displayItemRows(theme, displayItems),
        {
          expanded: false,
          maxCollapsedRows: COLLAPSED_ITEM_COUNT,
          footer: usageStr ? [theme.fg("dim", usageStr)] : undefined,
          hint: "skipped",
        },
      )}`;
    }
    return new Text(text, 0, 0);
  }

  if (details.mode === "chain") {
    const successCount = details.results.filter(
      (r) => r.exitCode === EXIT_CODE.SUCCESS && !isFailedResult(r),
    ).length;
    const totalSteps = details.totalSteps ?? details.results.length;
    const running = details.results.some(
      (r) => r.exitCode === EXIT_CODE.RUNNING,
    );
    const icon = running
      ? ui.icons.waiting()
      : successCount === totalSteps
        ? ui.icons.success()
        : ui.icons.error();

    if (expanded) {
      return renderExpandedResults(
        icon +
          " " +
          theme.fg("toolTitle", theme.bold("chain ")) +
          theme.fg("accent", `${successCount}/${totalSteps} steps`),
        details,
        "chain",
        theme,
        mdTheme,
        ui,
      );
    }

    const header =
      icon +
      " " +
      theme.fg("toolTitle", theme.bold("chain ")) +
      theme.fg("accent", `${successCount}/${totalSteps} steps`);
    const rows = details.results.map((r) =>
      renderCollapsedStep(theme, ui, r, `─── Step ${r.step}: `, "(no output)"),
    );
    const usageStr = formatUsageStats(aggregateUsage(details.results));
    const body = renderCollapsible(theme, rows, {
      expanded: false,
      maxCollapsedRows: rows.length,
      footer: usageStr
        ? [`\n${theme.fg("dim", `Total: ${usageStr}`)}`]
        : undefined,
      hint: "always",
    });
    return new Text(header + "\n" + body, 0, 0);
  }

  if (details.mode === "parallel") {
    const running = details.results.filter(
      (r) => r.exitCode === EXIT_CODE.RUNNING && r.phase !== "queued",
    ).length;
    const queued = details.results.filter((r) => r.phase === "queued").length;
    const successCount = details.results.filter(
      (r) => r.exitCode !== EXIT_CODE.RUNNING && !isFailedResult(r),
    ).length;
    const failCount = details.results.filter(
      (r) => r.exitCode !== EXIT_CODE.RUNNING && isFailedResult(r),
    ).length;
    const isRunning = running > 0 || queued > 0;
    const icon = isRunning
      ? ui.icons.waiting()
      : failCount > 0
        ? ui.icons.partialFail()
        : ui.icons.success();
    const status = isRunning
      ? `${successCount + failCount}/${details.results.length} done, ${running} running, ${queued} queued`
      : `${successCount}/${details.results.length} tasks`;

    if (expanded && !isRunning) {
      return renderExpandedResults(
        `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
        details,
        "parallel",
        theme,
        mdTheme,
        ui,
      );
    }

    const header = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
    const rows = details.results.map((r) =>
      renderCollapsedStep(
        theme,
        ui,
        r,
        "─── ",
        r.exitCode === EXIT_CODE.RUNNING ? "(running...)" : "(no output)",
      ),
    );
    let footer: string[] | undefined;
    if (!isRunning) {
      const usageStr = formatUsageStats(aggregateUsage(details.results));
      if (usageStr) footer = [`\n${theme.fg("dim", `Total: ${usageStr}`)}`];
    }
    const body = renderCollapsible(theme, rows, {
      expanded,
      maxCollapsedRows: rows.length,
      footer,
      hint: "always",
    });
    return new Text(header + "\n" + body, 0, 0);
  }

  const text = result.content[0];
  return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
}

export function formatProgress(result: SingleResult, now = Date.now()): string {
  if (result.startedAt == null) return `${result.agent}: queued`;
  const elapsed = Math.max(
    0,
    Math.floor(((result.endedAt ?? now) - result.startedAt) / 1000),
  );
  const idle = Math.max(
    0,
    Math.floor(
      ((result.endedAt ?? now) - (result.lastActivityAt ?? result.startedAt)) /
        1000,
    ),
  );
  const tools = Object.values(result.activeTools ?? {}).join(", ");
  return `${result.agent}${result.step ? ` step ${result.step}` : ""}: ${result.phase ?? "running"}${tools ? ` (${tools})` : ""} · ${elapsed}s elapsed · last activity ${idle}s ago${result.pid ? ` · PID ${result.pid}` : ""}${result.model ? ` · ${result.model}` : ""}`;
}

export function renderResult(
  result: AgentToolResult<unknown>,
  options: { expanded: boolean },
  theme: Theme,
  context: unknown,
) {
  const body = renderResultBody(result, options, theme, context);
  const details = result.details as SubagentDetails | undefined;
  if (!details?.results.some((r) => r.startedAt != null)) return body;
  const container = new Container();
  for (const r of details.results) {
    container.addChild(new Text(theme.fg("muted", formatProgress(r)), 0, 0));
    if (r.manifestPath)
      container.addChild(
        new Text(theme.fg("dim", `Diagnostics: ${r.manifestPath}`), 0, 0),
      );
    if (r.diagnosticsError)
      container.addChild(
        new Text(
          theme.fg("warning", `Diagnostics unavailable: ${r.diagnosticsError}`),
          0,
          0,
        ),
      );
  }
  container.addChild(body);
  return container;
}
