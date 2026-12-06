import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register from "./index.ts";
import { setTraceEnabled, shutdownAgents } from "./runner/agentRunner.ts";
import { loadConfig, type Config } from "../../shared/config.ts";

const dispatchExecute = vi.hoisted(() => vi.fn());

vi.mock("./runner/agentRunner.ts", () => ({
  shutdownAgents: vi.fn(),
  runAgent: vi.fn(),
  setTraceEnabled: vi.fn(),
}));

vi.mock("../../shared/config.ts", () => ({
  loadConfig: vi.fn(),
}));

vi.mock("./strategy/dispatch.ts", () => ({
  SubagentDispatch: class {
    execute = dispatchExecute;
  },
}));

function fullConfig(subagents: Config["subagents"]): Config {
  return {
    agents: { whitelist: [] },
    readModeToggle: {},
    commandApproval: { commands: [] },
    subagents,
    lsp: { servers: {} },
  };
}

async function registerTool() {
  const registerTool = vi.fn();
  const on = vi.fn();
  register({ registerTool, on } as unknown as ExtensionAPI);
  return registerTool.mock.calls[0]?.[0] as {
    execute: (
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: unknown,
    ) => Promise<unknown>;
  };
}

async function callExecute(): Promise<unknown> {
  const tool = await registerTool();
  return tool.execute("call-1", {}, undefined, undefined, {
    hasUI: false,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("subagent registration", () => {
  it("is model-only and cleans up owned children on shutdown", async () => {
    const registerToolFn = vi.fn();
    const on = vi.fn();
    register({ registerTool: registerToolFn, on } as unknown as ExtensionAPI);
    expect(registerToolFn).toHaveBeenCalledWith(
      expect.objectContaining({ name: "subagent", exposure: "model-only" }),
    );
    const handler = on.mock.calls.find(
      ([event]) => event === "session_shutdown",
    )?.[1];
    expect(handler).toBeDefined();
    await handler();
    expect(shutdownAgents).toHaveBeenCalled();
  });
});

describe("subagent trace config wiring", () => {
  it("sets the runner trace flag from config before dispatching", async () => {
    vi.mocked(loadConfig).mockResolvedValue(fullConfig({ trace: true }));
    dispatchExecute.mockResolvedValue({
      outcome: "success",
      result: { content: [] },
    });
    await callExecute();
    expect(setTraceEnabled).toHaveBeenCalledWith(true);
    expect(vi.mocked(setTraceEnabled).mock.invocationCallOrder[0]).toBeLessThan(
      dispatchExecute.mock.invocationCallOrder[0],
    );
    expect(dispatchExecute).toHaveBeenCalledTimes(1);
  });

  it("sets the runner trace flag to false when config disables trace", async () => {
    vi.mocked(loadConfig).mockResolvedValue(fullConfig({ trace: false }));
    dispatchExecute.mockResolvedValue({
      outcome: "success",
      result: { content: [] },
    });
    await callExecute();
    expect(setTraceEnabled).toHaveBeenCalledWith(false);
    expect(dispatchExecute).toHaveBeenCalledTimes(1);
  });

  it("keeps the previous flag and still dispatches when config read fails", async () => {
    vi.mocked(loadConfig).mockRejectedValue(new Error("config boom"));
    dispatchExecute.mockResolvedValue({
      outcome: "success",
      result: { content: [] },
    });
    const result = await callExecute();
    expect(setTraceEnabled).not.toHaveBeenCalled();
    expect(dispatchExecute).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ content: [] });
  });
});
