import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
    ExtensionAPI,
    ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { CONFIG_FILE_NAME } from "../shared/config.ts";
import {
    isConfirmedByGate,
    registerConfirmationGate,
    resetConfirmedCalls,
} from "../shared/confirmation.ts";
import readModeToggleExtension from "./index.ts";

const agentDir = vi.hoisted(() => ({ value: "" }));
vi.mock("../shared/config.ts", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../shared/config.ts")>();
    return { ...actual, loadConfig: () => actual.loadConfig(agentDir.value) };
});

describe("read-mode-toggle shortcut", () => {
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        agentDir.value = fs.mkdtempSync(
            path.join(os.tmpdir(), "read-mode-toggle-test-"),
        );
        warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
    });

    afterEach(() => {
        warn.mockRestore();
        fs.rmSync(agentDir.value, { recursive: true, force: true });
    });

    async function register(config?: unknown) {
        if (config !== undefined)
            fs.writeFileSync(
                path.join(agentDir.value, CONFIG_FILE_NAME),
                JSON.stringify(config),
            );
        const registerShortcut = vi.fn();
        const registerCommand = vi.fn();
        const on = vi.fn();
        await readModeToggleExtension({
            registerShortcut,
            registerCommand,
            on,
        } as unknown as ExtensionAPI);
        expect(registerShortcut).toHaveBeenCalledTimes(1);
        expect(registerCommand).toHaveBeenCalledWith(
            "mode",
            expect.any(Object),
        );
        return registerShortcut;
    }

    it("registers the existing default when unset", async () => {
        expect((await register()).mock.calls[0]?.[0]).toBe("ctrl+shift+m");
        expect(warn).not.toHaveBeenCalled();
    });

    it("replaces the default with the configured shortcut", async () => {
        expect(
            (await register({ readModeToggle: { keybinding: "alt+ctrl+x" } }))
                .mock.calls[0]?.[0],
        ).toBe("alt+ctrl+x");
        expect(warn).not.toHaveBeenCalled();
    });

    it("warns and uses the default for an invalid shortcut", async () => {
        expect(
            (await register({ readModeToggle: { keybinding: "ctrl+ctrl+x" } }))
                .mock.calls[0]?.[0],
        ).toBe("ctrl+shift+m");
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining("invalid readModeToggle.keybinding"),
        );
    });
});

describe("read-mode-toggle save-mode gate", () => {
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        resetConfirmedCalls();
        agentDir.value = fs.mkdtempSync(
            path.join(os.tmpdir(), "read-mode-gate-test-"),
        );
        warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
    });

    afterEach(() => {
        warn.mockRestore();
        fs.rmSync(agentDir.value, { recursive: true, force: true });
        resetConfirmedCalls();
    });

    it("does not ask again when a confirmation gate already approved the call", async () => {
        const event = {
            toolName: "bash",
            toolCallId: "gate-confirmed-call",
            input: { command: "echo confirmed" },
        } as unknown as ToolCallEvent;

        // Register a throwaway gate, approve the call once, discard the pi.
        const gateOn = vi.fn();
        registerConfirmationGate({ on: gateOn } as unknown as ExtensionAPI, {
            tools: ["bash"],
            match: () => "$ echo confirmed",
            title: "Approve command?",
        });
        const gateHandler = gateOn.mock.calls[0]?.[1] as unknown as (
            event: ToolCallEvent,
            ctx: unknown,
        ) => Promise<unknown>;
        const gateCtx = {
            hasUI: true,
            ui: { confirm: () => Promise.resolve(true) },
        };
        expect(await gateHandler(event, gateCtx)).toBeUndefined();
        expect(isConfirmedByGate(event.toolCallId)).toBe(true);

        // The extension (default save mode) must not re-ask for that call.
        const extensionOn = vi.fn();
        await readModeToggleExtension({
            registerShortcut: vi.fn(),
            registerCommand: vi.fn(),
            on: extensionOn,
        } as unknown as ExtensionAPI);
        const toolCallHandlers = extensionOn.mock.calls
            .filter(([name]) => name === "tool_call")
            .map(([, handler]) => handler);
        expect(toolCallHandlers).toHaveLength(1);

        const confirm = vi.fn();
        const result = await toolCallHandlers[0](event, {
            hasUI: true,
            ui: { confirm },
        });
        expect(result).toBeUndefined();
        expect(confirm).not.toHaveBeenCalled();
    });

    it("defaults to yolo in subagent worker processes even when a UI is present", async () => {
        // RPC-mode workers have ctx.hasUI === true, unlike the old json
        // workers. The PI_SUBAGENT marker must still keep them yolo so
        // ordinary bash calls are not gated and relayed to the main session.
        process.env.PI_SUBAGENT = "1";
        try {
            const on = vi.fn();
            await readModeToggleExtension({
                registerShortcut: vi.fn(),
                registerCommand: vi.fn(),
                on,
            } as unknown as ExtensionAPI);
            const sessionStart = on.mock.calls.find(
                ([name]) => name === "session_start",
            )![1] as (event: unknown, ctx: unknown) => Promise<unknown>;
            const toolCall = on.mock.calls.find(
                ([name]) => name === "tool_call",
            )![1] as (event: unknown, ctx: unknown) => Promise<unknown>;

            await sessionStart({}, { hasUI: true });

            const confirm = vi.fn();
            const result = await toolCall(
                {
                    toolName: "bash",
                    toolCallId: "worker-bash",
                    input: { command: "echo hi" },
                } as unknown as ToolCallEvent,
                { hasUI: true, ui: { confirm } },
            );
            expect(result).toBeUndefined();
            expect(confirm).not.toHaveBeenCalled();
        } finally {
            delete process.env.PI_SUBAGENT;
        }
    });
});
