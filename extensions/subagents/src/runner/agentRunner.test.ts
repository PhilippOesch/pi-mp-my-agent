import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model, Api } from "@earendil-works/pi-ai";
import {
  AgentRunner,
  setTraceEnabled,
  type ProcessEvent,
  type SubagentProcessRequest,
  type SubagentRecordWriter,
} from "./agentRunner.ts";
import {
  EXIT_CODE,
  type SingleResult,
  type SubAgentToolContext,
  type SubagentDetails,
  type SubagentInvocation,
  type SubagentSession,
} from "../schema/types.ts";
import type { AgentConfig, AgentIndex } from "../discovery/agents.ts";

class FakeProcessAdapter {
  events: ProcessEvent[] = [];
  promptContent: string | undefined;
  writtenRecords: Record<string, unknown>[] = [];
  writerEnded = false;
  writerEndCalls = 0;
  readonly writer: SubagentRecordWriter = {
    write: (record: object) => {
      this.writtenRecords.push(record as Record<string, unknown>);
    },
    end: () => {
      this.writerEnded = true;
      this.writerEndCalls++;
    },
  };
  run = vi.fn(
    async (
      request: SubagentProcessRequest,
      onEvent: (event: ProcessEvent) => void,
      onWriter?: (writer: SubagentRecordWriter) => void,
    ) => {
      const promptIndex = request.args.indexOf("--append-system-prompt");
      if (promptIndex >= 0) {
        this.promptContent = fs.readFileSync(
          request.args[promptIndex + 1] as string,
          "utf-8",
        );
      }
      // The real adapter delivers the writer at spawn, before any stdout
      // record can arrive; mirror that ordering here.
      onWriter?.(this.writer);
      for (const event of this.events) {
        onEvent(event);
      }
    },
  );
}

const makeAgent = (overrides: Partial<AgentConfig> = {}): AgentConfig => ({
  name: "worker",
  description: "worker agent",
  systemPrompt: "",
  source: "user",
  filePath: "/tmp/worker.md",
  ...overrides,
});

const makeIndex = (agents: AgentConfig[]): AgentIndex => ({
  scope: "user",
  get: (name) => agents.find((a) => a.name === name),
  list: () => agents,
  sourceOf: (name) => agents.find((a) => a.name === name)?.source,
  projectDir: () => null,
  availabilityText: () =>
    agents.map((a) => `"${a.name}" (${a.source})`).join(", ") || "none",
  filterBy: () => agents,
});

const makeSession = (): SubagentSession => ({
  cwd: "/tmp",
  agentDir: "/tmp/agent",
  dispatchDefaults: {
    model: "default/provider",
    thinkingLevel: "medium",
  },
  availableModels: [
    { provider: "preferred", id: "model-a" },
    { provider: "fallback", id: "model-b" },
    { provider: "default", id: "provider" },
  ] as Model<Api>[],
  projectTrusted: true,
});

const makeInvocation = (): SubagentInvocation => ({
  mode: "single",
  requestedAgentNames: [],
  confirmProjectAgents: false,
});

const makeCtx = (agents: AgentConfig[]): SubAgentToolContext => ({
  index: makeIndex(agents),
  session: makeSession(),
  invocation: makeInvocation(),
  details: {
    make: (results: SingleResult[]) =>
      ({
        mode: "single",
        agentScope: "user",
        projectAgentsDir: null,
        results,
      }) as SubagentDetails,
  },
});

const stdoutEvent = (line: string): ProcessEvent => ({ type: "stdout", line });
const exitEvent = (code: number): ProcessEvent => ({ type: "exit", code });
const sessionHeaderEvent = (id: string): ProcessEvent =>
  stdoutEvent(
    JSON.stringify({
      type: "session",
      version: 3,
      id,
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/tmp",
    }),
  );

describe("AgentRunner", () => {
  let adapter: FakeProcessAdapter;
  let runner: AgentRunner;
  let runsDirectory: string;

  beforeEach(() => {
    runsDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-test-"));
    adapter = new FakeProcessAdapter();
    runner = new AgentRunner(adapter, { runsDirectory, heartbeatMs: 20 });
  });
  afterEach(async () => {
    setTraceEnabled(false);
    await runner.shutdown();
    fs.rmSync(runsDirectory, { recursive: true, force: true });
  });

  it("returns an error for an unknown agent without running", async () => {
    const result = await runner.runAgent(makeCtx([]), "missing", "task");
    expect(adapter.run).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(EXIT_CODE.FAILED);
    expect(result.stderr).toContain("Unknown agent");
    expect(result.stderr).toContain("missing");
  });

  it("includes base args in the process request", async () => {
    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];

    await runner.runAgent(makeCtx([makeAgent()]), "worker", "do it");

    const request = adapter.run.mock.calls[0]![0];
    expect(request.args).toEqual(
      expect.arrayContaining(["--mode", "rpc", "--no-session", "--no-skills"]),
    );
    expect(request.args).not.toContain("-p");
    expect(request.args).not.toContain("Task: do it");
    expect(adapter.promptContent).toContain("You are running as a Pi subagent");
    expect(adapter.promptContent).toContain("do not load the skill");
    expect(adapter.promptContent).not.toContain("caveman");
  });

  it("omits --session-dir while keeping --no-session when trace is disabled", async () => {
    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];

    await runner.runAgent(makeCtx([makeAgent()]), "worker", "do it");

    const request = adapter.run.mock.calls[0]![0];
    expect(request.args).toContain("--no-session");
    expect(request.args).not.toContain("--session-dir");
  });

  it("passes the run session dir and drops --no-session when trace is enabled", async () => {
    setTraceEnabled(true);
    let sessionDirAtSpawn: string | undefined;
    let sessionDirExistedAtSpawn = false;
    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];
    adapter.run.mockImplementation(async (request, onEvent) => {
      const sessionIndex = request.args.indexOf("--session-dir");
      if (sessionIndex >= 0) {
        sessionDirAtSpawn = request.args[sessionIndex + 1] as string;
        sessionDirExistedAtSpawn = fs.existsSync(sessionDirAtSpawn);
      }
      for (const event of adapter.events) onEvent(event);
    });

    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );

    const request = adapter.run.mock.calls[0]![0];
    expect(request.args).not.toContain("--no-session");
    expect(sessionDirAtSpawn).toBe(
      path.join(path.dirname(result.manifestPath!), "session"),
    );
    expect(sessionDirExistedAtSpawn).toBe(true);
    expect(fs.existsSync(sessionDirAtSpawn!)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(sessionDirAtSpawn!).mode & 0o777).toBe(0o700);
    }
  });

  it("captures the session id once and resolves trace path, manifest and report", async () => {
    setTraceEnabled(true);
    const sessionId = "11111111-2222-3333-4444-555555555555";
    adapter.run.mockImplementation(async (request, onEvent, onWriter) => {
      const sessionIndex = request.args.indexOf("--session-dir");
      const sessionDir = request.args[sessionIndex + 1] as string;
      onWriter?.(adapter.writer);
      onEvent(sessionHeaderEvent(sessionId));
      onEvent(sessionHeaderEvent("99999999-9999-9999-9999-999999999999"));
      // A get_state response must not overwrite the session-header id.
      onEvent(
        stdoutEvent(
          JSON.stringify({
            type: "response",
            command: "get_state",
            success: true,
            data: { sessionId: "from-get-state" },
          }),
        ),
      );
      onEvent(exitEvent(EXIT_CODE.SUCCESS));
      fs.writeFileSync(
        path.join(sessionDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`),
        "{}\n",
        "utf-8",
      );
    });

    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "trace task",
    );

    const expectedTrace = path.join(
      path.dirname(result.manifestPath!),
      "session",
      `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`,
    );
    expect(result.sessionId).toBe(sessionId);
    expect(result.tracePath).toBe(expectedTrace);
    expect(result.diagnosticsError).toBeUndefined();
    const manifest = JSON.parse(fs.readFileSync(result.manifestPath!, "utf8"));
    expect(manifest.task).toBe("trace task");
    expect(manifest.tracePath).toBe(expectedTrace);
    const report = fs.readFileSync(result.reportPath!, "utf8");
    expect(report).toContain(`Trace: ${expectedTrace}`);
    expect(report).toContain(`Manifest: ${result.manifestPath}`);
  });

  it("leaves tracePath undefined when the run aborts before the session header", async () => {
    setTraceEnabled(true);
    const controller = new AbortController();
    adapter.run.mockImplementation(async (_request, onEvent) => {
      controller.abort();
      onEvent({ type: "exit", code: null, signal: "SIGTERM" });
    });

    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
      undefined,
      undefined,
      controller.signal,
    );

    expect(result.sessionId).toBeUndefined();
    expect(result.tracePath).toBeUndefined();
    const manifest = JSON.parse(fs.readFileSync(result.manifestPath!, "utf8"));
    expect(manifest.task).toBe("task");
    expect(manifest.tracePath).toBeNull();
  });

  it("leaves tracePath undefined when no session file matches the id", async () => {
    setTraceEnabled(true);
    const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    adapter.run.mockImplementation(async (_request, onEvent) => {
      onEvent(sessionHeaderEvent(sessionId));
      onEvent(exitEvent(EXIT_CODE.SUCCESS));
    });

    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );

    expect(result.sessionId).toBe(sessionId);
    expect(result.tracePath).toBeUndefined();
    expect(result.diagnosticsError).toBeUndefined();
  });

  it("falls back to --no-session when journal creation fails with trace enabled", async () => {
    setTraceEnabled(true);
    const file = path.join(runsDirectory, "not-a-directory-trace");
    fs.writeFileSync(file, "x");
    const brokenJournalRunner = new AgentRunner(adapter, {
      runsDirectory: file,
    });
    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];

    const result = await brokenJournalRunner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );

    const request = adapter.run.mock.calls[0]![0];
    expect(request.args).toContain("--no-session");
    expect(request.args).not.toContain("--session-dir");
    expect(result.exitCode).toBe(EXIT_CODE.SUCCESS);
    expect(result.diagnosticsError).toBeTruthy();
  });

  it("prefers the first available model from agent.models", async () => {
    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];

    await runner.runAgent(
      makeCtx([
        makeAgent({
          models: ["preferred/model-a", "fallback/model-b"],
          model: "fallback/model-b",
        }),
      ]),
      "worker",
      "task",
    );

    const request = adapter.run.mock.calls[0]![0];
    const modelIndex = request.args.indexOf("--model");
    expect(modelIndex).toBeGreaterThan(-1);
    expect(request.args[modelIndex + 1]).toBe("preferred/model-a");
  });

  it("falls back to agent.model when models has no available match", async () => {
    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];

    await runner.runAgent(
      makeCtx([
        makeAgent({
          models: ["unavailable/x"],
          model: "fallback/model-b",
        }),
      ]),
      "worker",
      "task",
    );

    const request = adapter.run.mock.calls[0]![0];
    const modelIndex = request.args.indexOf("--model");
    expect(request.args[modelIndex + 1]).toBe("fallback/model-b");
  });

  it("falls back to dispatchDefaults.model when agent has no model", async () => {
    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];

    await runner.runAgent(makeCtx([makeAgent()]), "worker", "task");

    const request = adapter.run.mock.calls[0]![0];
    const modelIndex = request.args.indexOf("--model");
    expect(request.args[modelIndex + 1]).toBe("default/provider");
  });

  it("pushes --thinking only when the agent does not declare a model", async () => {
    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];

    await runner.runAgent(
      makeCtx([makeAgent({ model: "fallback/model-b" })]),
      "worker",
      "task",
    );
    const argsWithModel = adapter.run.mock.calls[0]![0].args;
    expect(argsWithModel).not.toContain("--thinking");

    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];
    await runner.runAgent(makeCtx([makeAgent()]), "worker", "task");
    const argsWithoutModel = adapter.run.mock.calls[1]![0].args;
    const thinkingIndex = argsWithoutModel.indexOf("--thinking");
    expect(thinkingIndex).toBeGreaterThan(-1);
    expect(argsWithoutModel[thinkingIndex + 1]).toBe("medium");
  });

  it("pushes --tools when the agent declares tools", async () => {
    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];

    await runner.runAgent(
      makeCtx([makeAgent({ tools: ["read", "bash"] })]),
      "worker",
      "task",
    );

    const request = adapter.run.mock.calls[0]![0];
    const toolsIndex = request.args.indexOf("--tools");
    expect(toolsIndex).toBeGreaterThan(-1);
    expect(request.args[toolsIndex + 1]).toBe("read,bash");
  });

  it("pushes --skill for each declared skill", async () => {
    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-dir-"));
    const skillDir = path.join(agentDir, "skills", "tdd");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: tdd\ndescription: TDD skill\n---\nUse TDD.\n",
      "utf-8",
    );

    const ctx = makeCtx([makeAgent({ skills: ["tdd"] })]);
    ctx.session.agentDir = agentDir;
    await runner.runAgent(ctx, "worker", "task");

    const request = adapter.run.mock.calls[0]![0];
    const skillIndex = request.args.indexOf("--skill");
    expect(skillIndex).toBeGreaterThan(-1);
    expect(request.args[skillIndex + 1]).toBe(path.join(skillDir, "SKILL.md"));

    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("sends get_state and prompt commands over the writer after spawn", async () => {
    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];

    await runner.runAgent(makeCtx([makeAgent()]), "worker", "do it");

    const commands = adapter.writtenRecords.filter(
      (record) => record.type !== "extension_ui_response",
    );
    expect(commands).toEqual([
      { id: expect.any(String), type: "get_state" },
      { id: expect.any(String), type: "prompt", message: "Task: do it" },
    ]);
    expect(commands[0]!.id).not.toBe(commands[1]!.id);
  });

  it("captures the session id from a get_state response when no session header arrives", async () => {
    adapter.events = [
      stdoutEvent(
        JSON.stringify({
          type: "response",
          command: "get_state",
          success: true,
          data: { sessionId: "from-get-state" },
        }),
      ),
      exitEvent(EXIT_CODE.SUCCESS),
    ];

    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );

    expect(result.sessionId).toBe("from-get-state");
  });

  it("keeps the session header id when a get_state response also arrives", async () => {
    adapter.events = [
      sessionHeaderEvent("from-header"),
      stdoutEvent(
        JSON.stringify({
          type: "response",
          command: "get_state",
          success: true,
          data: { sessionId: "from-get-state" },
        }),
      ),
      exitEvent(EXIT_CODE.SUCCESS),
    ];

    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );

    expect(result.sessionId).toBe("from-header");
  });

  it("writes a temp prompt file and passes --append-system-prompt", async () => {
    adapter.events = [exitEvent(EXIT_CODE.SUCCESS)];

    await runner.runAgent(
      makeCtx([makeAgent({ systemPrompt: "Be helpful." })]),
      "worker",
      "task",
    );

    const request = adapter.run.mock.calls[0]![0];
    const promptIndex = request.args.indexOf("--append-system-prompt");
    expect(promptIndex).toBeGreaterThan(-1);
    const promptPath = request.args[promptIndex + 1] as string;
    expect(promptPath).toMatch(/prompt-worker\.md$/);
    expect(adapter.promptContent).toContain("You are running as a Pi subagent");
    expect(adapter.promptContent).toContain("Be helpful.");
    expect(fs.existsSync(promptPath)).toBe(false);
  });

  it("fails the run when the prompt command is rejected", async () => {
    adapter.events = [
      stdoutEvent(
        JSON.stringify({
          type: "response",
          command: "prompt",
          success: false,
          error: "No prompt handler available",
        }),
      ),
      exitEvent(0),
    ];

    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );

    expect(result.exitCode).toBe(EXIT_CODE.FAILED);
    expect(result.phase).toBe("failed");
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("No prompt handler available");
    // No run was accepted, so agent_settled will never arrive; stdin must be
    // closed so the worker can exit.
    expect(adapter.writerEnded).toBe(true);
  });

  it("closes the worker stdin once on agent_settled and takes the exit code", async () => {
    adapter.events = [
      stdoutEvent(JSON.stringify({ type: "agent_settled", aborted: false })),
      stdoutEvent(JSON.stringify({ type: "agent_settled", aborted: false })),
      exitEvent(0),
    ];

    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );

    expect(adapter.writerEndCalls).toBe(1);
    expect(result.exitCode).toBe(EXIT_CODE.SUCCESS);
    expect(result.phase).toBe("completed");
  });

  it("auto-declines confirm requests and cancels other dialog requests", async () => {
    adapter.events = [
      stdoutEvent(
        JSON.stringify({
          type: "extension_ui_request",
          id: "c1",
          method: "confirm",
          title: "Allow git commit?",
        }),
      ),
      stdoutEvent(
        JSON.stringify({
          type: "extension_ui_request",
          id: "s1",
          method: "select",
          title: "Pick",
          options: ["a", "b"],
        }),
      ),
      stdoutEvent(
        JSON.stringify({
          type: "extension_ui_request",
          id: "n1",
          method: "notify",
          message: "Command blocked by user",
        }),
      ),
      stdoutEvent(
        JSON.stringify({
          type: "extension_ui_request",
          id: "e1",
          method: "editor",
          title: "Edit",
        }),
      ),
      stdoutEvent(
        JSON.stringify({
          type: "extension_ui_request",
          id: "i1",
          method: "input",
          title: "Enter",
        }),
      ),
      exitEvent(EXIT_CODE.SUCCESS),
    ];

    await runner.runAgent(makeCtx([makeAgent()]), "worker", "task");

    const responses = adapter.writtenRecords.filter(
      (record) => record.type === "extension_ui_response",
    );
    expect(responses).toEqual([
      { type: "extension_ui_response", id: "c1", confirmed: false },
      { type: "extension_ui_response", id: "s1", cancelled: true },
      { type: "extension_ui_response", id: "e1", cancelled: true },
      { type: "extension_ui_response", id: "i1", cancelled: true },
    ]);
  });

  const makeRelayCtx = (): SubAgentToolContext & {
    relayCalls: { title: string; message: string }[];
    resolveRelay: (verdict: boolean) => void;
  } => {
    const ctx = makeCtx([makeAgent()]);
    const relayCalls: { title: string; message: string }[] = [];
    let resolveRelay!: (verdict: boolean) => void;
    ctx.relayConfirm = (title: string, message: string) =>
      new Promise<boolean>((resolve) => {
        relayCalls.push({ title, message });
        resolveRelay = resolve;
      });
    return Object.assign(ctx, {
      relayCalls,
      resolveRelay: (verdict: boolean) => resolveRelay(verdict),
    });
  };

  const confirmRequestEvent = (
    id: string,
    title: string,
    message: string,
  ): ProcessEvent =>
    stdoutEvent(
      JSON.stringify({
        type: "extension_ui_request",
        id,
        method: "confirm",
        title,
        message,
      }),
    );

  it("relays confirm requests to the callback and writes an approved verdict", async () => {
    const ctx = makeRelayCtx();
    adapter.run.mockImplementation(async (_request, onEvent, onWriter) => {
      onWriter?.(adapter.writer);
      onEvent(
        confirmRequestEvent(
          "c1",
          "Allow git commit?",
          "worker wants to run git commit",
        ),
      );
      expect(ctx.relayCalls).toEqual([
        {
          title: "[worker] Allow git commit?",
          message: "worker wants to run git commit",
        },
      ]);
      ctx.resolveRelay(true);
      // Let the fired relay continuation run before the worker settles.
      await new Promise((resolve) => setImmediate(resolve));
      onEvent(
        stdoutEvent(JSON.stringify({ type: "agent_settled", aborted: false })),
      );
      onEvent(exitEvent(EXIT_CODE.SUCCESS));
    });

    const result = await runner.runAgent(ctx, "worker", "task");

    expect(adapter.writtenRecords).toContainEqual({
      type: "extension_ui_response",
      id: "c1",
      confirmed: true,
    });
    expect(result.exitCode).toBe(EXIT_CODE.SUCCESS);
    expect(result.phase).toBe("completed");
    expect(adapter.writerEndCalls).toBe(1);
  });

  it("relays confirm requests and writes a declined verdict", async () => {
    const ctx = makeRelayCtx();
    adapter.run.mockImplementation(async (_request, onEvent, onWriter) => {
      onWriter?.(adapter.writer);
      onEvent(
        confirmRequestEvent(
          "c2",
          "Allow git commit?",
          "worker wants to run git commit",
        ),
      );
      ctx.resolveRelay(false);
      await new Promise((resolve) => setImmediate(resolve));
      onEvent(
        stdoutEvent(JSON.stringify({ type: "agent_settled", aborted: false })),
      );
      onEvent(exitEvent(EXIT_CODE.SUCCESS));
    });

    const result = await runner.runAgent(ctx, "worker", "task");

    expect(adapter.writtenRecords).toContainEqual({
      type: "extension_ui_response",
      id: "c2",
      confirmed: false,
    });
    expect(result.exitCode).toBe(EXIT_CODE.SUCCESS);
    expect(result.phase).toBe("completed");
  });

  it("drops the relay verdict when the run ended before the callback resolved", async () => {
    const ctx = makeRelayCtx();
    adapter.run.mockImplementation(async (_request, onEvent, onWriter) => {
      onWriter?.(adapter.writer);
      onEvent(confirmRequestEvent("c3", "Allow?", "worker wants something"));
      // The run settles and exits while the main-TUI dialog is still open.
      onEvent(
        stdoutEvent(JSON.stringify({ type: "agent_settled", aborted: false })),
      );
      onEvent(exitEvent(EXIT_CODE.SUCCESS));
    });

    const result = await runner.runAgent(ctx, "worker", "task");
    expect(result.exitCode).toBe(EXIT_CODE.SUCCESS);
    expect(adapter.writerEndCalls).toBe(1);

    // The dialog is answered only after the run already ended.
    ctx.resolveRelay(true);
    await new Promise((resolve) => setImmediate(resolve));

    const responses = adapter.writtenRecords.filter(
      (record) => record.type === "extension_ui_response",
    );
    expect(responses).toEqual([]);
  });

  it("drops dialog requests that arrive before the writer exists", async () => {
    adapter.run.mockImplementation(async (_request, onEvent) => {
      onEvent(
        stdoutEvent(
          JSON.stringify({
            type: "extension_ui_request",
            id: "c1",
            method: "confirm",
            title: "Allow?",
          }),
        ),
      );
      onEvent(exitEvent(EXIT_CODE.SUCCESS));
    });

    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );

    expect(result.exitCode).toBe(EXIT_CODE.SUCCESS);
    expect(result.stderr).toContain("c1");
    expect(adapter.writtenRecords).toEqual([]);
  });

  it("collects messages from stdout events", async () => {
    adapter.events = [
      stdoutEvent(
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "hello" }],
            usage: {
              input: 10,
              output: 5,
              totalTokens: 15,
              cost: { total: 0.001 },
            },
          },
        }),
      ),
      exitEvent(EXIT_CODE.SUCCESS),
    ];

    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );

    expect(result.messages).toHaveLength(1);
    expect(result.exitCode).toBe(EXIT_CODE.SUCCESS);
    expect(result.usage.input).toBe(10);
    expect(result.usage.output).toBe(5);
    expect(result.usage.turns).toBe(1);
    expect(result.usage.cost).toBe(0.001);
  });

  it("captures stderr from stderr events", async () => {
    adapter.events = [
      { type: "stderr", data: "something went wrong\n" },
      exitEvent(EXIT_CODE.FAILED),
    ];

    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );

    expect(result.stderr).toBe("something went wrong\n");
    expect(result.exitCode).toBe(EXIT_CODE.FAILED);
  });

  it("streams live phases and PID before exit without treating them as success", async () => {
    adapter.events = [
      { type: "spawn", pid: 123 },
      stdoutEvent(
        JSON.stringify({
          type: "message_update",
          assistantMessageEvent: {
            type: "thinking_delta",
            delta: "private reasoning",
          },
        }),
      ),
      stdoutEvent(
        JSON.stringify({
          type: "tool_execution_start",
          toolCallId: "t1",
          toolName: "bash",
        }),
      ),
      stdoutEvent(JSON.stringify({ type: "auto_retry_start" })),
      stdoutEvent(JSON.stringify({ type: "compaction_start" })),
      stdoutEvent(JSON.stringify({ type: "agent_settled", aborted: false })),
      exitEvent(0),
    ];
    const updates: SingleResult[] = [];
    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
      undefined,
      1,
      undefined,
      (update) => updates.push(update.details.results[0]!),
    );
    expect(updates.map((r) => r.phase)).toEqual([
      "starting",
      "starting",
      "thinking",
      "tool",
      "retrying",
      "compacting",
      "finishing",
      "completed",
    ]);
    expect(
      updates.slice(0, -1).every((r) => r.exitCode === EXIT_CODE.RUNNING),
    ).toBe(true);
    expect(result.pid).toBe(123);
    expect(fs.readFileSync(result.manifestPath!, "utf8")).not.toContain(
      "private reasoning",
    );
  });

  it("preserves a readable report and cancellation diagnostics", async () => {
    const controller = new AbortController();
    adapter.run.mockImplementation(async (_request, onEvent) => {
      onEvent(
        stdoutEvent(
          JSON.stringify({
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Work saved in commit abc" }],
            },
          }),
        ),
      );
      onEvent(
        stdoutEvent(
          JSON.stringify({
            type: "tool_execution_start",
            toolCallId: "t1",
            toolName: "bash",
          }),
        ),
      );
      controller.abort();
      onEvent({ type: "exit", code: null, signal: "SIGTERM" });
    });
    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "secret task",
      undefined,
      2,
      controller.signal,
    );
    expect(result.phase).toBe("cancelled");
    expect(result.exitCode).toBe(EXIT_CODE.FAILED);
    expect(fs.readFileSync(result.reportPath!, "utf8")).toContain("commit abc");
    const manifest = JSON.parse(fs.readFileSync(result.manifestPath!, "utf8"));
    expect(manifest).toMatchObject({
      phase: "cancelled",
      exitSignal: "SIGTERM",
      step: 2,
    });
    expect(manifest.endedAt).toBeDefined();
    expect(manifest.activeTools).toEqual(["bash"]);
    expect(fs.readFileSync(result.reportPath!, "utf8")).not.toContain(
      "secret task",
    );
  });

  it("does not launch a pre-aborted request", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
      undefined,
      undefined,
      controller.signal,
    );
    expect(adapter.run).not.toHaveBeenCalled();
    expect(result.phase).toBe("cancelled");
  });

  it("refreshes elapsed display without inventing child activity", async () => {
    adapter.run.mockImplementation(async (_request, onEvent) => {
      await new Promise((resolve) => setTimeout(resolve, 65));
      onEvent(exitEvent(0));
    });
    const updates: SingleResult[] = [];
    await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
      undefined,
      undefined,
      undefined,
      (update) => updates.push(update.details.results[0]!),
    );
    expect(updates.length).toBeGreaterThanOrEqual(4);
    expect(
      new Set(updates.slice(0, -1).map((r) => r.lastActivityAt)).size,
    ).toBe(1);
  });

  it("enforces an explicit per-child deadline and persists the reason", async () => {
    adapter.run.mockImplementation(async (request, onEvent) => {
      await new Promise<void>((resolve) =>
        request.abortSignal!.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      onEvent({ type: "exit", code: null, signal: "SIGTERM" });
    });
    const context = makeCtx([makeAgent()]);
    context.invocation.timeoutSeconds = 0.03;
    const result = await runner.runAgent(context, "worker", "task");
    expect(result.phase).toBe("failed");
    expect(result.errorMessage).toContain("deadline");
    expect(
      JSON.parse(fs.readFileSync(result.manifestPath!, "utf8")).errorMessage,
    ).toContain("deadline");
  });

  it("cancels active children on session shutdown", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    adapter.run.mockImplementation(async (request) => {
      started();
      await new Promise<void>((resolve) =>
        request.abortSignal!.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
    });
    const run = runner.runAgent(makeCtx([makeAgent()]), "worker", "task");
    await ready;
    await runner.shutdown();
    expect((await run).phase).toBe("cancelled");
  });

  it("bounds stderr and counts malformed lines", async () => {
    adapter.events = [
      { type: "stderr", data: "x".repeat(100_000) },
      stdoutEvent("not json"),
      exitEvent(1),
    ];
    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );
    expect(result.stderr.length).toBe(16 * 1024);
    expect(result.malformedLines).toBe(1);
  });

  it("tracks concurrent tool completion and does not settle on agent_end", async () => {
    adapter.events = [
      stdoutEvent(
        JSON.stringify({
          type: "tool_execution_start",
          toolCallId: "a",
          toolName: "read",
        }),
      ),
      stdoutEvent(
        JSON.stringify({
          type: "tool_execution_start",
          toolCallId: "b",
          toolName: "bash",
        }),
      ),
      stdoutEvent(
        JSON.stringify({
          type: "tool_execution_update",
          toolCallId: "b",
          toolName: "bash",
        }),
      ),
      stdoutEvent(
        JSON.stringify({ type: "tool_execution_end", toolCallId: "a" }),
      ),
      stdoutEvent(JSON.stringify({ type: "agent_end", willRetry: true })),
    ];
    adapter.run.mockImplementation(async (_request, onEvent) => {
      for (const event of adapter.events) onEvent(event);
      await new Promise((resolve) => setTimeout(resolve, 30));
      onEvent(
        stdoutEvent(
          JSON.stringify({ type: "tool_execution_end", toolCallId: "b" }),
        ),
      );
      onEvent(
        stdoutEvent(JSON.stringify({ type: "agent_settled", aborted: false })),
      );
      onEvent(exitEvent(0));
    });
    const updates: SingleResult[] = [];
    await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
      undefined,
      undefined,
      undefined,
      (update) => updates.push(update.details.results[0]!),
    );
    expect(
      updates.some(
        (r) =>
          r.phase === "tool" &&
          JSON.stringify(r.activeTools) === '{"b":"bash"}' &&
          r.exitCode === EXIT_CODE.RUNNING,
      ),
    ).toBe(true);
    expect(updates.at(-1)?.activeTools).toEqual({});
  });

  it("clears a transient provider error after a successful retry", async () => {
    adapter.events = [
      stdoutEvent(
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "rate limited",
          },
        }),
      ),
      stdoutEvent(JSON.stringify({ type: "auto_retry_start" })),
      stdoutEvent(JSON.stringify({ type: "auto_retry_end", success: true })),
      stdoutEvent(
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            stopReason: "stop",
          },
        }),
      ),
      exitEvent(0),
    ];
    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );
    expect(result.phase).toBe("completed");
    expect(result.errorMessage).toBeUndefined();
  });

  it("reports diagnostics write failures without losing successful work", async () => {
    const file = path.join(runsDirectory, "not-a-directory");
    fs.writeFileSync(file, "x");
    const brokenJournalRunner = new AgentRunner(adapter, {
      runsDirectory: file,
    });
    adapter.events = [exitEvent(0)];
    const result = await brokenJournalRunner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );
    expect(result.exitCode).toBe(EXIT_CODE.SUCCESS);
    expect(result.diagnosticsError).toBeTruthy();
  });

  it("captures spawn errors", async () => {
    adapter.events = [
      { type: "error", error: new Error("spawn failed") },
      exitEvent(EXIT_CODE.FAILED),
    ];

    const result = await runner.runAgent(
      makeCtx([makeAgent()]),
      "worker",
      "task",
    );

    expect(result.stderr).toBe("spawn failed");
    expect(result.exitCode).toBe(EXIT_CODE.FAILED);
  });
});
