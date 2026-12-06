import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import {
  isConfirmedByGate,
  registerConfirmationGate,
  resetConfirmedCalls,
} from "./confirmation.ts";

type Handler = (
  event: ToolCallEvent,
  ctx: ExtensionContext,
) => Promise<unknown>;

function makeEvent(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown> = {},
): ToolCallEvent {
  return { type: "tool_call", toolCallId, toolName, input } as ToolCallEvent;
}

function makeCtx(
  hasUI: boolean,
  confirm?: ReturnType<typeof vi.fn>,
): ExtensionContext {
  return {
    hasUI,
    ui: { confirm: confirm ?? vi.fn(async () => true) },
  } as unknown as ExtensionContext;
}

function registerGate(
  options: Partial<Parameters<typeof registerConfirmationGate>[1]> = {},
): Handler {
  const on = vi.fn();
  registerConfirmationGate({ on } as unknown as ExtensionAPI, {
    tools: ["bash"],
    match: (event) => `preview-${event.toolCallId}`,
    title: "Allow bash?",
    ...options,
  });
  const call = on.mock.calls.find(([event]) => event === "tool_call");
  expect(call).toBeDefined();
  return call![1] as Handler;
}

describe("confirmation gate", () => {
  beforeEach(() => {
    resetConfirmedCalls();
  });

  it("passes through non-matching tool names", async () => {
    const confirm = vi.fn();
    const handler = registerGate();
    const result = await handler(
      makeEvent("call-1", "read", { path: "some.ts" }),
      makeCtx(true, confirm),
    );
    expect(result).toBeUndefined();
    expect(confirm).not.toHaveBeenCalled();
    expect(isConfirmedByGate("call-1")).toBe(false);
  });

  it("passes through when match returns undefined", async () => {
    const confirm = vi.fn();
    const handler = registerGate({ match: () => undefined });
    const result = await handler(
      makeEvent("call-2", "bash", { command: "ls" }),
      makeCtx(true, confirm),
    );
    expect(result).toBeUndefined();
    expect(confirm).not.toHaveBeenCalled();
    expect(isConfirmedByGate("call-2")).toBe(false);
  });

  it("blocks with the custom headless reason when hasUI is false", async () => {
    const handler = registerGate({ headlessReason: "No UI, no run" });
    const result = await handler(
      makeEvent("call-3", "bash", { command: "ls" }),
      makeCtx(false),
    );
    expect(result).toEqual({ block: true, reason: "No UI, no run" });
    expect(isConfirmedByGate("call-3")).toBe(false);
  });

  it("blocks with a default headless reason when hasUI is false", async () => {
    const handler = registerGate();
    const result = await handler(
      makeEvent("call-4", "bash", { command: "ls" }),
      makeCtx(false),
    );
    expect(result).toEqual({
      block: true,
      reason: expect.stringContaining("UI"),
    });
  });

  it("records the call when the user confirms", async () => {
    const confirm = vi.fn(async () => true);
    const handler = registerGate({ title: "Allow bash?" });
    const result = await handler(
      makeEvent("call-5", "bash", { command: "ls" }),
      makeCtx(true, confirm),
    );
    expect(result).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith("Allow bash?", "preview-call-5");
    expect(isConfirmedByGate("call-5")).toBe(true);
  });

  it("blocks when the user declines", async () => {
    const confirm = vi.fn(async () => false);
    const handler = registerGate();
    const result = await handler(
      makeEvent("call-6", "bash", { command: "ls" }),
      makeCtx(true, confirm),
    );
    expect(result).toEqual({
      block: true,
      reason: expect.stringContaining("Declined"),
    });
    expect(isConfirmedByGate("call-6")).toBe(false);
  });

  it("clears recorded approvals on resetConfirmedCalls", async () => {
    const confirm = vi.fn(async () => true);
    const handler = registerGate();
    await handler(
      makeEvent("call-7", "bash", { command: "ls" }),
      makeCtx(true, confirm),
    );
    expect(isConfirmedByGate("call-7")).toBe(true);
    resetConfirmedCalls();
    expect(isConfirmedByGate("call-7")).toBe(false);
  });
});

describe("cross-module-instance sharing", () => {
  // pi loads every extension with moduleCache: false, so each importer
  // evaluates this file separately. Approved calls must still be shared,
  // or read-mode-toggle re-asks for calls a gate already approved.
  it("shares approved calls between separate module instances", async () => {
    // @ts-expect-error — query busts the module cache to get a second evaluation; TS cannot resolve it
    const modA = await import("./confirmation.ts?instance=a");
    // @ts-expect-error — same cache-bust trick for the consumer side
    const modB = await import("./confirmation.ts?instance=b");
    modA.resetConfirmedCalls();
    modB.resetConfirmedCalls();

    const handlers: Handler[] = [];
    modA.registerConfirmationGate(
      {
        on: (_event: string, handler: Handler) => {
          handlers.push(handler);
        },
      } as unknown as ExtensionAPI,
      { tools: ["bash"], match: () => "$ git commit", title: "Allow command?" },
    );
    expect(handlers).toHaveLength(1);
    await handlers[0](makeEvent("shared-1", "bash"), makeCtx(true));

    expect(modB.isConfirmedByGate("shared-1")).toBe(true);
  });
});
