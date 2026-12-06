import { describe, expect, it, vi, beforeEach } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { SubagentDispatch, type ConfirmationAdapter } from "./dispatch.ts";
import * as sharedUtils from "../../../shared/utils.ts";
import * as agentStrategy from "./agentStrategy.ts";
import { type SubagentToolParams } from "../schema/types.ts";
import type {
  AgentConfig,
  AgentIndex,
  AgentRegistry,
  AgentScope,
} from "../discovery/agents.ts";

vi.mock("../../../shared/utils.ts", async (importOriginal) => {
  const original = await importOriginal<typeof sharedUtils>();
  return {
    ...original,
    isReadModeActive: vi.fn(original.isReadModeActive),
  };
});

vi.mock("./agentStrategy.ts", async (importOriginal) => {
  const original = await importOriginal<typeof agentStrategy>();
  return {
    ...original,
    strategies: { ...original.strategies },
  };
});

const makeAgent = (overrides: Partial<AgentConfig> = {}): AgentConfig => ({
  name: "worker",
  description: "worker agent",
  systemPrompt: "",
  source: "user",
  filePath: "/tmp/worker.md",
  ...overrides,
});

const makeIndex = (
  agents: AgentConfig[],
  projectAgentsDir: string | null = null,
  scope: AgentScope = "user",
): AgentIndex => ({
  scope,
  get: (name) => agents.find((a) => a.name === name),
  list: () => agents,
  sourceOf: (name) => agents.find((a) => a.name === name)?.source,
  projectDir: () => projectAgentsDir,
  availabilityText: () =>
    agents.map((a) => `"${a.name}" (${a.source})`).join(", ") || "none",
  filterBy: (criteria) =>
    agents.filter(
      (a) =>
        (criteria.source === undefined || a.source === criteria.source) &&
        (criteria.requiresConfirmation === undefined ||
          a.requiresConfirmation === criteria.requiresConfirmation),
    ),
});

const makeRegistry = (
  agents: AgentConfig[],
  projectAgentsDir: string | null = null,
): AgentRegistry => ({
  resolve: vi.fn((_cwd: string, scope: AgentScope) =>
    makeIndex(agents, projectAgentsDir, scope),
  ),
});

const makeCtx = (overrides: Partial<ExtensionContext> = {}): ExtensionContext =>
  ({
    cwd: "/tmp",
    model: { provider: "default", id: "provider" },
    thinkingLevel: "medium",
    modelRegistry: { getAvailable: () => [] },
    hasUI: true,
    ui: { confirm: vi.fn() },
    sessionManager: { getBranch: () => [] },
    isProjectTrusted: () => true,
    ...overrides,
  }) as unknown as ExtensionContext;

const successResult: AgentToolResult<unknown> = {
  content: [{ type: "text", text: "done" }],
  details: undefined,
  terminate: false,
};

const stubStrategy = vi.fn(async () => successResult);

beforeEach(() => {
  vi.mocked(sharedUtils.isReadModeActive).mockReturnValue(false);
  Object.assign(agentStrategy.strategies, { single: stubStrategy });
  stubStrategy.mockResolvedValue(successResult);
});

const runDispatch = (
  ctx: ExtensionContext,
  params: SubagentToolParams,
  confirm: ConfirmationAdapter = {
    available: true,
    confirm: vi.fn(async () => true),
  },
  registry: AgentRegistry = makeRegistry([makeAgent()]),
) =>
  new SubagentDispatch(
    ctx,
    params,
    undefined,
    undefined,
    confirm,
    undefined,
    registry,
  ).execute();

describe("SubagentDispatch", () => {
  it("returns invalid outcome when no mode is provided", async () => {
    const outcome = await runDispatch(makeCtx(), {});
    expect(outcome.outcome).toBe("invalid");
    if (outcome.outcome === "invalid") {
      expect(outcome.text).toContain("Invalid parameters");
      expect(outcome.context.invocation.mode).toBe("single");
    }
  });

  it("returns invalid outcome when multiple modes are provided", async () => {
    const outcome = await runDispatch(makeCtx(), {
      agent: "worker",
      task: "do it",
      tasks: [{ agent: "worker", task: "also" }],
    });
    expect(outcome.outcome).toBe("invalid");
  });

  it("runs the strategy for a single task", async () => {
    const outcome = await runDispatch(makeCtx(), {
      agent: "worker",
      task: "do it",
    });
    expect(outcome.outcome).toBe("success");
    expect(stubStrategy).toHaveBeenCalledTimes(1);
  });

  it("resolves the registry exactly once per execute call", async () => {
    const registry = makeRegistry([makeAgent()]);

    await runDispatch(
      makeCtx(),
      { agent: "worker", task: "do it" },
      { available: true, confirm: vi.fn(async () => true) },
      registry,
    );

    expect(registry.resolve).toHaveBeenCalledTimes(1);
    expect(registry.resolve).toHaveBeenCalledWith("/tmp", "user");
  });

  it("resolves with the requested agent scope", async () => {
    const registry = makeRegistry([makeAgent({ source: "project" })], "/p/a");

    await runDispatch(
      makeCtx(),
      { agent: "worker", task: "do it", agentScope: "project" },
      { available: false, confirm: vi.fn(async () => false) },
      registry,
    );

    expect(registry.resolve).toHaveBeenCalledWith("/tmp", "project");
  });

  it("takes unknown-agent error text from the index availabilityText", async () => {
    const registry: AgentRegistry = {
      resolve: () => ({
        ...makeIndex([makeAgent()]),
        availabilityText: () => "AVAILABILITY-MARKER",
      }),
    };

    Object.assign(agentStrategy.strategies, { single: undefined });
    const outcome = await runDispatch(
      makeCtx(),
      { agent: "worker", task: "do it" },
      { available: true, confirm: vi.fn(async () => true) },
      registry,
    );

    expect(outcome.outcome).toBe("strategyError");
    if (outcome.outcome === "strategyError") {
      expect(outcome.text).toContain("AVAILABILITY-MARKER");
    }
  });

  it("blocks privileged agents in save mode without UI", async () => {
    vi.mocked(sharedUtils.isReadModeActive).mockReturnValue(true);

    const outcome = await runDispatch(
      makeCtx({ hasUI: false }),
      { agent: "worker", task: "do it" },
      { available: false, confirm: vi.fn(async () => false) },
      makeRegistry([makeAgent({ requiresConfirmation: true })]),
    );

    expect(outcome.outcome).toBe("blocked");
    expect(stubStrategy).not.toHaveBeenCalled();
  });

  it("blocks privileged agents in save mode when user denies", async () => {
    vi.mocked(sharedUtils.isReadModeActive).mockReturnValue(true);

    const outcome = await runDispatch(
      makeCtx(),
      { agent: "worker", task: "do it" },
      { available: true, confirm: vi.fn(async () => false) },
      makeRegistry([makeAgent({ requiresConfirmation: true })]),
    );

    expect(outcome.outcome).toBe("blocked");
    expect(stubStrategy).not.toHaveBeenCalled();
  });

  it("runs privileged agents in save mode when user approves", async () => {
    vi.mocked(sharedUtils.isReadModeActive).mockReturnValue(true);

    const outcome = await runDispatch(
      makeCtx(),
      { agent: "worker", task: "do it" },
      { available: true, confirm: vi.fn(async () => true) },
      makeRegistry([makeAgent({ requiresConfirmation: true })]),
    );

    expect(outcome.outcome).toBe("success");
  });

  it("skips privileged gate when not in save mode", async () => {
    const outcome = await runDispatch(
      makeCtx(),
      { agent: "worker", task: "do it" },
      { available: false, confirm: vi.fn(async () => false) },
      makeRegistry([makeAgent({ requiresConfirmation: true })]),
    );

    expect(outcome.outcome).toBe("success");
  });

  it("skips project-local gate when no UI is available", async () => {
    const outcome = await runDispatch(
      makeCtx({ hasUI: false }),
      { agent: "worker", task: "do it", agentScope: "project" },
      { available: false, confirm: vi.fn(async () => false) },
      makeRegistry([makeAgent({ source: "project" })], "/project/.pi/agents"),
    );

    expect(outcome.outcome).toBe("success");
  });

  it("blocks project-local agents when user denies", async () => {
    const outcome = await runDispatch(
      makeCtx(),
      { agent: "worker", task: "do it", agentScope: "project" },
      { available: true, confirm: vi.fn(async () => false) },
      makeRegistry([makeAgent({ source: "project" })], "/project/.pi/agents"),
    );

    expect(outcome.outcome).toBe("blocked");
    expect(stubStrategy).not.toHaveBeenCalled();
  });

  it("runs project-local agents when user approves", async () => {
    const outcome = await runDispatch(
      makeCtx(),
      { agent: "worker", task: "do it", agentScope: "project" },
      { available: true, confirm: vi.fn(async () => true) },
      makeRegistry([makeAgent({ source: "project" })], "/project/.pi/agents"),
    );

    expect(outcome.outcome).toBe("success");
  });

  it("sets relayConfirm on the built subagent context", async () => {
    const relayConfirm = vi.fn(async () => true);

    const outcome = await new SubagentDispatch(
      makeCtx(),
      {},
      undefined,
      undefined,
      { available: true, confirm: vi.fn(async () => true) },
      relayConfirm,
    ).execute();

    expect(outcome.outcome).toBe("invalid");
    if (outcome.outcome === "invalid") {
      expect(outcome.context.relayConfirm).toBe(relayConfirm);
    }
  });

  it("leaves relayConfirm undefined when no relay is passed", async () => {
    const outcome = await runDispatch(makeCtx(), {});

    expect(outcome.outcome).toBe("invalid");
    if (outcome.outcome === "invalid") {
      expect(outcome.context.relayConfirm).toBeUndefined();
    }
  });

  it("returns strategyError when no strategy matches the mode", async () => {
    Object.assign(agentStrategy.strategies, { single: undefined });

    const outcome = await runDispatch(makeCtx(), {
      agent: "worker",
      task: "do it",
    });

    expect(outcome.outcome).toBe("strategyError");
    expect(stubStrategy).not.toHaveBeenCalled();
  });

  it("passes signal and onUpdate to the strategy", async () => {
    const signal = new AbortController().signal;
    const onUpdate = vi.fn();
    const confirm: ConfirmationAdapter = {
      available: true,
      confirm: vi.fn(async () => true),
    };

    const dispatch = new SubagentDispatch(
      makeCtx(),
      { agent: "worker", task: "do it" },
      signal,
      onUpdate,
      confirm,
    );
    await dispatch.execute();

    expect(stubStrategy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ kind: "single" }),
      signal,
      onUpdate,
    );
  });
});
