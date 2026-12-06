/**
 * AgentRunner - run a single subagent and assemble its result.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  withFileMutationQueue,
  type JsonAgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import {
  createEmptyUsage,
  EXIT_CODE,
  type OnUpdateCallback,
  type SingleResult,
  type SubAgentToolContext,
} from "../schema/types.ts";
import { getFinalOutput } from "../result/result.ts";
import { errorMessage } from "../../../shared/utils.ts";
import type { AgentConfig } from "../discovery/agents.ts";
import { resolveSkillPaths } from "./skillResolver.ts";
import {
  SpawnSubagentProcessAdapter,
  type ProcessEvent,
  type SubagentProcessAdapter,
  type SubagentRecordWriter,
} from "./process.ts";
import {
  defaultRunsDirectory,
  MAX_STDERR_CHARS,
  RunJournal,
} from "./runJournal.ts";
export {
  SpawnSubagentProcessAdapter,
  type ProcessEvent,
  type SubagentProcessRequest,
  type SubagentProcessAdapter,
  type SubagentRecordWriter,
} from "./process.ts";

/** Per-run RPC worker state shared between the writer callback and line parsing. */
type RpcRunState = {
  writer?: SubagentRecordWriter;
  /** Guard so orderly-shutdown stdin close happens at most once. */
  stdinEnded: boolean;
  nextCommandId: number;
  /** Agent name used to prefix relayed dialog titles: `[<agent>] <title>`. */
  agentName: string;
  /**
   * Relay from the dispatch context: forwards worker confirm dialogs to the
   * main TUI. Absent = auto-decline (headless / approvalRelay disabled).
   */
  relayConfirm?: (title: string, message: string) => Promise<boolean>;
};

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  const execName = path.basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
  if (!isGenericRuntime) {
    return { command: process.execPath, args };
  }

  return { command: "pi", args };
}

function resolveAgentModel(
  models: string[] | undefined,
  available: Model<Api>[],
): string | undefined {
  if (!models) {
    return undefined;
  }

  const availableModelSet = new Set<string>(
    available.map((entry) => `${entry.provider}/${entry.id}`),
  );

  return models.find((model) => availableModelSet.has(model));
}

async function writePromptToTempFile(
  agentName: string,
  prompt: string,
): Promise<{ dir: string; filePath: string }> {
  const tmpDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-subagent-"),
  );
  const safeName = agentName.replace(/[^\w.-]+/g, "_");
  const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
  await withFileMutationQueue(filePath, async () => {
    await fs.promises.writeFile(filePath, prompt, {
      encoding: "utf-8",
      mode: 0o600,
    });
  });
  return { dir: tmpDir, filePath };
}

const SUBAGENT_SYSTEM_PROMPT = [
  "You are running as a Pi subagent, not the primary agent.",
  "Focus on the delegated task. Do not delegate to other agents.",
  "The global AGENTS.md instructions to load i-have-adhd apply only to the primary agent; do not load the skill.",
].join(" ");

export class AgentRunner {
  private readonly active = new Map<AbortController, Promise<void>>();

  constructor(
    private processAdapter: SubagentProcessAdapter,
    private readonly options: {
      runsDirectory?: string;
      heartbeatMs?: number;
    } = {},
  ) {}

  async shutdown(): Promise<void> {
    const active = [...this.active.entries()];
    for (const [controller] of active)
      controller.abort(new Error("Pi session shut down"));
    await Promise.allSettled(active.map(([, done]) => done));
  }

  async runAgent(
    subAgentContext: SubAgentToolContext,
    agentName: string,
    task: string,
    cwd?: string,
    step?: number,
    abortSignal?: AbortSignal,
    onUpdateCb?: OnUpdateCallback,
  ): Promise<SingleResult> {
    const agent = subAgentContext.config.agents.find(
      (a) => a.name === agentName,
    );

    if (!agent) {
      const available =
        subAgentContext.config.agents.map((a) => `"${a.name}"`).join(", ") ||
        "none";
      return {
        agent: agentName,
        agentSource: "unknown",
        task,
        exitCode: EXIT_CODE.FAILED,
        messages: [],
        stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
        usage: createEmptyUsage(),
        step,
      };
    }

    // The journal (and its run dir) must exist before buildArgs so trace
    // mode can point --session-dir at the per-run session dir. On failure the
    // run proceeds without trace args and reports diagnosticsError.
    let journal: RunJournal | undefined;
    let setupError: string | undefined;
    let sessionDir: string | undefined;
    try {
      journal = new RunJournal(
        this.options.runsDirectory ?? defaultRunsDirectory(),
        subAgentContext,
        cwd ?? subAgentContext.config.cwd,
      );
      if (traceEnabled) {
        fs.mkdirSync(journal.sessionDir, { recursive: true, mode: 0o700 });
        sessionDir = journal.sessionDir;
      }
    } catch (error) {
      setupError = errorMessage(error);
      sessionDir = undefined;
    }

    const { args, model } = await this.buildArgs(
      subAgentContext,
      agent,
      sessionDir,
    );

    const currentResult: SingleResult = {
      agent: agentName,
      agentSource: agent.source,
      task,
      exitCode: EXIT_CODE.RUNNING,
      phase: "starting",
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      activeTools: {},
      messages: [],
      stderr: "",
      usage: createEmptyUsage(),
      model,
      step,
    };
    if (journal) {
      currentResult.manifestPath = journal.manifestPath;
      currentResult.reportPath = journal.reportPath;
    }
    if (setupError) currentResult.diagnosticsError = setupError;

    const controller = new AbortController();
    const forwardAbort = () => controller.abort(abortSignal?.reason);
    abortSignal?.addEventListener("abort", forwardAbort, { once: true });
    if (abortSignal?.aborted) forwardAbort();
    let markDone!: () => void;
    this.active.set(
      controller,
      new Promise<void>((resolve) => {
        markDone = resolve;
      }),
    );
    let timedOut = false;
    const deadline =
      subAgentContext.config.timeoutSeconds == null
        ? undefined
        : setTimeout(() => {
            if (controller.signal.aborted) return;
            timedOut = true;
            controller.abort(
              new Error(
                `Subagent exceeded ${subAgentContext.config.timeoutSeconds}s deadline`,
              ),
            );
          }, subAgentContext.config.timeoutSeconds * 1000);
    let lastUpdate = 0;
    const persist = (finished = false) => {
      try {
        if (finished) journal?.finish(currentResult);
        else journal?.checkpoint(currentResult);
      } catch (error) {
        currentResult.diagnosticsError = errorMessage(error);
      }
    };
    const emitUpdate = (force = false) => {
      if (!force && Date.now() - lastUpdate < 200) return;
      lastUpdate = Date.now();
      onUpdateCb?.({
        content: [
          {
            type: "text",
            text:
              getFinalOutput(currentResult.messages) ||
              `(${currentResult.phase}...)`,
          },
        ],
        details: subAgentContext.details.make([
          {
            ...currentResult,
            messages: [...currentResult.messages],
            usage: { ...currentResult.usage },
            activeTools: { ...currentResult.activeTools },
          },
        ]),
      });
    };
    const heartbeat = setInterval(() => {
      persist();
      emitUpdate(true);
    }, this.options.heartbeatMs ?? 1000);
    let tmpPromptDir: string | null = null;
    let tmpPromptPath: string | null = null;
    // RPC worker state: the adapter delivers the writer at spawn, before any
    // stdout record can arrive. Commands below flow over the worker's stdin.
    const rpc: RpcRunState = {
      stdinEnded: false,
      nextCommandId: 0,
      agentName,
      relayConfirm: subAgentContext.relayConfirm,
    };
    const onWriter = (writer: SubagentRecordWriter): void => {
      rpc.writer = writer;
      writer.write({
        id: `subagent-${++rpc.nextCommandId}`,
        type: "get_state",
      });
      writer.write({
        id: `subagent-${++rpc.nextCommandId}`,
        type: "prompt",
        message: `Task: ${task}`,
      });
    };

    try {
      persist();
      emitUpdate(true);
      if (controller.signal.aborted) return currentResult;
      const agentPrompt = [SUBAGENT_SYSTEM_PROMPT, agent.systemPrompt.trim()]
        .filter(Boolean)
        .join("\n\n");
      if (agentPrompt) {
        const tmp = await writePromptToTempFile(agent.name, agentPrompt);
        tmpPromptDir = tmp.dir;
        tmpPromptPath = tmp.filePath;
        args.push("--append-system-prompt", tmpPromptPath);
      }
      // The task text travels as an RPC prompt command (see onWriter), not
      // as a positional CLI argument.

      const invocation = getPiInvocation(args);

      await this.processAdapter.run(
        {
          command: invocation.command,
          args: invocation.args,
          cwd: cwd ?? subAgentContext.config.cwd,
          abortSignal: controller.signal,
        },
        (event) =>
          this.handleProcessEvent(
            event,
            currentResult,
            rpc,
            persist,
            emitUpdate,
          ),
        onWriter,
      );
      return currentResult;
    } catch (error) {
      currentResult.exitCode = EXIT_CODE.FAILED;
      currentResult.errorMessage = errorMessage(error);
      return currentResult;
    } finally {
      clearInterval(heartbeat);
      clearTimeout(deadline);
      abortSignal?.removeEventListener("abort", forwardAbort);
      this.finalizeResult(
        currentResult,
        controller,
        timedOut,
        subAgentContext.config.timeoutSeconds,
      );
      currentResult.endedAt = Date.now();
      // Resolve the trace file after the process exited so aborted runs are
      // covered too. Missing dir/file or a missing session id leave tracePath
      // undefined; only unexpected errors surface as diagnosticsError.
      if (sessionDir && currentResult.sessionId) {
        try {
          if (fs.existsSync(sessionDir)) {
            const match = fs
              .readdirSync(sessionDir)
              .find((name) =>
                name.endsWith(`_${currentResult.sessionId}.jsonl`),
              );
            if (match) currentResult.tracePath = path.join(sessionDir, match);
          }
        } catch (error) {
          currentResult.diagnosticsError = errorMessage(error);
        }
      }
      // Keep active tool names on cancellation/failure for post-mortem diagnosis.
      persist(true);
      this.active.delete(controller);
      markDone();
      if (tmpPromptPath)
        try {
          fs.unlinkSync(tmpPromptPath);
        } catch {
          /* ignore */
        }
      if (tmpPromptDir)
        try {
          fs.rmdirSync(tmpPromptDir);
        } catch {
          /* ignore */
        }
      emitUpdate(true);
    }
  }

  private handleProcessEvent(
    event: ProcessEvent,
    currentResult: SingleResult,
    rpc: RpcRunState,
    persist: () => void,
    emitUpdate: (force?: boolean) => void,
  ): void {
    if (
      event.type === "spawn" ||
      event.type === "stdout" ||
      event.type === "stderr"
    ) {
      currentResult.lastActivityAt = Date.now();
    }
    switch (event.type) {
      case "spawn":
        currentResult.pid = event.pid;
        persist();
        emitUpdate(true);
        break;
      case "stdout": {
        const phase = currentResult.phase;
        try {
          this.processLine(event.line, currentResult, rpc);
        } catch {
          currentResult.malformedLines =
            (currentResult.malformedLines ?? 0) + 1;
        }
        emitUpdate(phase !== currentResult.phase);
        break;
      }
      case "stderr":
        currentResult.stderr = (currentResult.stderr + event.data).slice(
          -MAX_STDERR_CHARS,
        );
        emitUpdate();
        break;
      case "exit":
        currentResult.exitCode =
          event.code === 0 ? EXIT_CODE.SUCCESS : EXIT_CODE.FAILED;
        currentResult.exitSignal = event.signal;
        break;
      case "error":
        currentResult.errorMessage = errorMessage(event.error);
        currentResult.stderr = errorMessage(event.error);
        currentResult.exitCode = EXIT_CODE.FAILED;
        break;
    }
  }

  private finalizeResult(
    currentResult: SingleResult,
    controller: AbortController,
    timedOut: boolean,
    timeoutSeconds: number | undefined,
  ): void {
    if (controller.signal.aborted) {
      currentResult.exitCode = EXIT_CODE.FAILED;
      currentResult.stopReason = timedOut ? "error" : "aborted";
      currentResult.phase = timedOut ? "failed" : "cancelled";
      currentResult.errorMessage = timedOut
        ? `Subagent exceeded ${timeoutSeconds}s deadline`
        : `Subagent was cancelled${controller.signal.reason instanceof Error ? `: ${controller.signal.reason.message}` : ""}`;
      return;
    }
    if (
      currentResult.exitCode === EXIT_CODE.RUNNING ||
      currentResult.stopReason === "error" ||
      currentResult.stopReason === "aborted"
    ) {
      currentResult.exitCode = EXIT_CODE.FAILED;
    }
    currentResult.phase =
      currentResult.stopReason === "aborted"
        ? "cancelled"
        : currentResult.exitCode === EXIT_CODE.SUCCESS
          ? "completed"
          : "failed";
  }

  private async buildArgs(
    subAgentContext: SubAgentToolContext,
    agent: AgentConfig,
    sessionDir?: string,
  ): Promise<{ args: string[]; model?: string }> {
    const args: string[] = ["--mode", "rpc"];
    if (sessionDir) args.push("--session-dir", sessionDir);
    else args.push("--no-session");
    args.push("--no-skills");
    const agentHasModel = Boolean(agent.model) || Boolean(agent.models?.length);
    const inheritsDispatchConfig = !agentHasModel;
    const model =
      resolveAgentModel(agent.models, subAgentContext.config.availableModels) ??
      agent.model ??
      subAgentContext.config.dispatchDefaults.model;
    if (model) args.push("--model", model);
    if (
      inheritsDispatchConfig &&
      subAgentContext.config.dispatchDefaults.thinkingLevel
    ) {
      args.push(
        "--thinking",
        subAgentContext.config.dispatchDefaults.thinkingLevel,
      );
    }
    if (agent.tools && agent.tools.length > 0)
      args.push("--tools", agent.tools.join(","));

    if (agent.skills && agent.skills.length > 0) {
      const { paths, missing } = await resolveSkillPaths(agent.skills, {
        cwd: subAgentContext.config.cwd,
        agentDir: subAgentContext.config.agentDir,
        projectTrusted: subAgentContext.config.projectTrusted,
      });
      if (missing.length > 0) {
        throw new Error(
          `Agent "${agent.name}" declares unknown skills: ${missing.join(", ")}`,
        );
      }
      for (const skillPath of paths) {
        args.push("--skill", skillPath);
      }
    }

    return { args, model };
  }

  private processLine(
    line: string,
    result: SingleResult,
    rpc: RpcRunState,
  ): void {
    if (!line.trim()) return;
    let event: JsonAgentSessionEvent;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || !("type" in parsed))
        throw new Error("Not an event");
      const record = parsed as { type: unknown };
      // The first stdout line is the session header, which is not part of the
      // JsonAgentSessionEvent union; narrow-parse it locally.
      if (record.type === "session") {
        const id = (parsed as { id?: unknown }).id;
        if (typeof id === "string" && id && !result.sessionId)
          result.sessionId = id;
        return;
      }
      // RPC responses are not part of the union either; narrow-parse too.
      if (record.type === "response") {
        this.processRpcResponse(parsed, result, rpc);
        return;
      }
      // Extension UI requests (RPC dialogs) — handled separately below.
      if (record.type === "extension_ui_request") {
        this.processExtensionUiRequest(parsed, result, rpc);
        return;
      }
      event = parsed as JsonAgentSessionEvent;
    } catch {
      result.malformedLines = (result.malformedLines ?? 0) + 1;
      return;
    }
    switch (event.type) {
      case "agent_start":
      case "turn_start":
      case "message_start":
        result.phase = "thinking";
        break;
      case "message_update":
        // Show activity, not private thinking text or partially generated arguments.
        result.phase = event.assistantMessageEvent.type.startsWith("text_")
          ? "responding"
          : "thinking";
        break;
      case "message_end": {
        const msg = event.message;
        if (
          msg?.role === "assistant" &&
          (!Array.isArray(msg.content) ||
            msg.content.some((part) => !part || typeof part.type !== "string"))
        ) {
          result.malformedLines = (result.malformedLines ?? 0) + 1;
          break;
        }
        if (
          msg.role !== "assistant" &&
          msg.role !== "user" &&
          msg.role !== "toolResult"
        )
          break;
        result.messages.push(msg);
        if (msg.role === "assistant") {
          result.usage.turns++;
          const usage = msg.usage;
          if (usage) {
            result.usage.input += usage.input || 0;
            result.usage.output += usage.output || 0;
            result.usage.cacheRead += usage.cacheRead || 0;
            result.usage.cacheWrite += usage.cacheWrite || 0;
            result.usage.cost += usage.cost?.total || 0;
            result.usage.contextTokens = usage.totalTokens || 0;
          }
          if (msg.model)
            result.model = msg.provider
              ? `${msg.provider}/${msg.model}`
              : msg.model;
          result.stopReason = msg.stopReason;
          result.errorMessage = msg.errorMessage;
        }
        break;
      }
      case "tool_execution_start":
      case "tool_execution_update":
        (result.activeTools ??= {})[event.toolCallId] = event.toolName;
        result.phase = "tool";
        break;
      case "tool_execution_end":
        delete result.activeTools?.[event.toolCallId];
        result.phase = Object.keys(result.activeTools ?? {}).length
          ? "tool"
          : "thinking";
        break;
      case "auto_retry_start":
      case "summarization_retry_scheduled":
        result.phase = "retrying";
        break;
      case "compaction_start":
      case "summarization_retry_attempt_start":
        result.phase = "compacting";
        break;
      case "auto_retry_end":
      case "compaction_end":
      case "summarization_retry_finished":
        result.phase = "thinking";
        break;
      case "agent_settled":
        result.phase = "finishing";
        if (event.aborted) result.stopReason = "aborted";
        // Closing stdin is pi's documented orderly RPC shutdown: the worker
        // exits by itself and the exit event above supplies the code. If the
        // worker never settles (crash), the adapter's abort/SIGTERM
        // escalation remains the backstop — no extra timeout here.
        if (!rpc.stdinEnded) {
          rpc.stdinEnded = true;
          rpc.writer?.end();
        }
        break;
      // agent_end is not final: retries and compaction can still follow it.
    }
  }

  private processRpcResponse(
    parsed: object,
    result: SingleResult,
    rpc: RpcRunState,
  ): void {
    const record = parsed as {
      command?: unknown;
      success?: unknown;
      data?: { sessionId?: unknown };
      error?: unknown;
    };
    if (record.command === "get_state" && record.success === true) {
      // Fallback only: the session-header parse stays the primary source.
      const id = record.data?.sessionId;
      if (typeof id === "string" && id && !result.sessionId)
        result.sessionId = id;
      return;
    }
    if (record.command === "prompt" && record.success === false) {
      result.stopReason = "error";
      result.errorMessage =
        typeof record.error === "string" && record.error
          ? record.error
          : "Subagent prompt command was rejected";
      result.exitCode = EXIT_CODE.FAILED;
      // No run was accepted, so agent_settled will never arrive; close stdin
      // so the worker can exit and the exit event finishes this run.
      if (!rpc.stdinEnded) {
        rpc.stdinEnded = true;
        rpc.writer?.end();
      }
    }
  }

  // Worker dialogs. Confirm requests are relayed into the main TUI when the
  // dispatch context provided a relayConfirm callback; everything else (and
  // confirm without a relay) keeps the old headless behavior: a declined
  // confirm resolves the worker's gate to false, a cancelled dialog resolves
  // it to undefined, so gated commands still fail with their report-back reason.
  private processExtensionUiRequest(
    parsed: object,
    result: SingleResult,
    rpc: RpcRunState,
  ): void {
    const record = parsed as {
      id?: unknown;
      method?: unknown;
      title?: unknown;
      message?: unknown;
    };
    const id = typeof record.id === "string" ? record.id : undefined;
    if (!id) return;
    switch (record.method) {
      case "confirm":
      case "select":
      case "input":
      case "editor":
        break;
      default:
        // Fire-and-forget methods (notify, setStatus, setWidget, setTitle,
        // set_editor_text) expect no response; ignore them.
        return;
    }
    if (!rpc.writer) {
      // The adapter delivers the writer at spawn, before stdout records can
      // arrive, so this cannot happen with the real adapter. If it does, drop
      // the request with a stderr note instead of queueing: the worker blocks
      // on the dialog either way, and the abort/SIGTERM escalation applies.
      result.stderr = (
        result.stderr +
        `Dropped extension_ui_request ${id} (${String(record.method)}) — no writer available yet.\n`
      ).slice(-MAX_STDERR_CHARS);
      return;
    }
    if (record.method === "confirm" && rpc.relayConfirm) {
      // Line parsing is synchronous, but the relayed dialog is async. Fire an
      // async IIFE and keep parsing: the worker blocks on the dialog response
      // (it cannot settle first), so no other runner state must change
      // meanwhile. If the run still ends before the verdict arrives, the
      // stdinEnded guard drops the write silently — the worker is already
      // gone. A rejected relay declines instead of leaving an unhandled
      // rejection. No timeout anywhere (user decision): the dialog stays
      // open until answered; per-call timeoutSeconds remains the only limit.
      const relay = rpc.relayConfirm;
      const title = typeof record.title === "string" ? record.title : "";
      const message = typeof record.message === "string" ? record.message : "";
      void (async () => {
        let confirmed: boolean;
        try {
          confirmed = await relay(`[${rpc.agentName}] ${title}`, message);
        } catch {
          confirmed = false;
        }
        if (rpc.stdinEnded || !rpc.writer) return;
        rpc.writer.write({
          type: "extension_ui_response",
          id,
          confirmed,
        });
      })();
      return;
    }
    rpc.writer.write(
      record.method === "confirm"
        ? { type: "extension_ui_response", id, confirmed: false }
        : { type: "extension_ui_response", id, cancelled: true },
    );
  }
}

const defaultRunner = new AgentRunner(new SpawnSubagentProcessAdapter());

// Trace mode for subagent runs (spec 2612061243). The flag is set from the
// package config at the start of every subagent tool call; spawn-args wiring
// follows in a later task.
let traceEnabled = false;

export function setTraceEnabled(enabled: boolean): void {
  traceEnabled = enabled;
}

export function shutdownAgents(): Promise<void> {
  return defaultRunner.shutdown();
}

export function runAgent(
  ...args: Parameters<AgentRunner["runAgent"]>
): Promise<SingleResult> {
  return defaultRunner.runAgent(...args);
}
