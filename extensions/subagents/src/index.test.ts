import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register from "./index.ts";
import { setTraceEnabled, shutdownAgents } from "./runner/agentRunner.ts";
import { loadConfig, type Config } from "../../shared/config.ts";

const dispatchExecute = vi.hoisted(() => vi.fn());
const dispatchConstructorArgs = vi.hoisted(() => [] as unknown[][]);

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
    constructor(...args: unknown[]) {
      dispatchConstructorArgs.push(args);
    }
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

type ExecuteCtx = {
  hasUI: boolean;
  ui?: { confirm: (title: string, message: string) => Promise<boolean> };
};

async function callExecuteWith(ctx: ExecuteCtx): Promise<unknown> {
  const tool = await registerTool();
  return tool.execute("call-1", {}, undefined, undefined, ctx);
}

async function callExecute(): Promise<unknown> {
  return callExecuteWith({ hasUI: false });
}

beforeEach(() => {
  vi.clearAllMocks();
  dispatchConstructorArgs.length = 0;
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
    vi.mocked(loadConfig).mockResolvedValue(
      fullConfig({ trace: true, approvalRelay: true }),
    );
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
    vi.mocked(loadConfig).mockResolvedValue(
      fullConfig({ trace: false, approvalRelay: true }),
    );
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
    const result = await callExecuteWith({
      hasUI: true,
      ui: { confirm: vi.fn(async () => true) },
    });
    expect(setTraceEnabled).not.toHaveBeenCalled();
    expect(dispatchExecute).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ content: [] });
    // Without a config read there is no relay: the runner auto-declines.
    expect(dispatchConstructorArgs.at(-1)?.[5]).toBeUndefined();
  });
});

describe("subagent approval relay wiring", () => {
  it("passes a relay confirm callback when the UI is present and approvalRelay is on", async () => {
    vi.mocked(loadConfig).mockResolvedValue(
      fullConfig({ trace: false, approvalRelay: true }),
    );
    dispatchExecute.mockResolvedValue({
      outcome: "success",
      result: { content: [] },
    });
    const uiConfirm = vi.fn(async () => true);
    await callExecuteWith({ hasUI: true, ui: { confirm: uiConfirm } });

    const args = dispatchConstructorArgs.at(-1);
    expect(args).toBeDefined();
    const relayConfirm = args![5] as unknown as (
      title: string,
      message: string,
    ) => Promise<boolean>;
    expect(typeof relayConfirm).toBe("function");

    // The relay is a pass-through: the runner prefixes the agent name.
    await expect(relayConfirm("[worker] Allow?", "message")).resolves.toBe(
      true,
    );
    expect(uiConfirm).toHaveBeenCalledWith("[worker] Allow?", "message");
  });

  it("passes no relay callback when approvalRelay is disabled", async () => {
    vi.mocked(loadConfig).mockResolvedValue(
      fullConfig({ trace: false, approvalRelay: false }),
    );
    dispatchExecute.mockResolvedValue({
      outcome: "success",
      result: { content: [] },
    });
    await callExecuteWith({
      hasUI: true,
      ui: { confirm: vi.fn(async () => true) },
    });

    expect(dispatchConstructorArgs.at(-1)?.[5]).toBeUndefined();
  });

  it("passes no relay callback when headless", async () => {
    vi.mocked(loadConfig).mockResolvedValue(
      fullConfig({ trace: false, approvalRelay: true }),
    );
    dispatchExecute.mockResolvedValue({
      outcome: "success",
      result: { content: [] },
    });
    await callExecuteWith({ hasUI: false });

    expect(dispatchConstructorArgs.at(-1)?.[5]).toBeUndefined();
  });
});
