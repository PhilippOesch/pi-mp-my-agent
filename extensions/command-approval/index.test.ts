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
    resetConfirmedCalls,
} from "../shared/confirmation.ts";
import commandApprovalExtension, { buildCommandMatcher } from "./index.ts";

const agentDir = vi.hoisted(() => ({ value: "" }));
vi.mock("../shared/config.ts", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../shared/config.ts")>();
    return { ...actual, loadConfig: () => actual.loadConfig(agentDir.value) };
});

describe("buildCommandMatcher", () => {
    const matcher = buildCommandMatcher([
        "git commit",
        "git push",
        "git merge",
        "git cherry-pick",
        "git rebase",
    ]);

    it("matches a plain command", () => {
        expect(matcher("git commit")).toBe(true);
    });

    it("matches a command with trailing flags", () => {
        expect(matcher("git commit -am x")).toBe(true);
    });

    it("matches inside a compound command", () => {
        expect(matcher("npm test && git push")).toBe(true);
    });

    it("matches inside a multiline script", () => {
        expect(matcher("cd repo\ngit merge main\necho done")).toBe(true);
    });

    it("matches case-insensitively", () => {
        expect(matcher("GIT PUSH")).toBe(true);
    });

    it("allows flexible whitespace in multi-word entries", () => {
        expect(matcher("git\t  commit")).toBe(true);
    });

    it("respects word boundaries", () => {
        expect(matcher("git commitx")).toBe(false);
    });

    it("does not match unrelated git commands", () => {
        expect(matcher("git status")).toBe(false);
        expect(matcher("git add .")).toBe(false);
    });

    it("does not match other commands", () => {
        expect(matcher("npm test")).toBe(false);
    });

    it("does not match an empty command", () => {
        expect(matcher("")).toBe(false);
    });

    it("escapes regex metacharacters and matches literally", () => {
        expect(() =>
            buildCommandMatcher(["git push --force+lease", "git*"]),
        ).not.toThrow();
        const escaped = buildCommandMatcher(["git push --force+lease"]);
        expect(escaped("git push --force+lease")).toBe(true);
        // "+" must be literal, not a quantifier.
        expect(escaped("git push --forceXlease")).toBe(false);
        const star = buildCommandMatcher(["git*"]);
        expect(star("git* deploy")).toBe(true);
        expect(star("gitx deploy")).toBe(false);
    });
});

describe("command-approval gate", () => {
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        resetConfirmedCalls();
        agentDir.value = fs.mkdtempSync(
            path.join(os.tmpdir(), "command-approval-test-"),
        );
        warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
    });

    afterEach(() => {
        warn.mockRestore();
        fs.rmSync(agentDir.value, { recursive: true, force: true });
        resetConfirmedCalls();
    });

    async function register(config?: unknown) {
        if (config !== undefined)
            fs.writeFileSync(
                path.join(agentDir.value, CONFIG_FILE_NAME),
                JSON.stringify(config),
            );
        const on = vi.fn();
        await commandApprovalExtension({
            on,
        } as unknown as ExtensionAPI);
        const toolCallHandlers = on.mock.calls
            .filter(([name]) => name === "tool_call")
            .map(([, handler]) => handler);
        expect(toolCallHandlers).toHaveLength(1);
        return toolCallHandlers[0] as unknown as (
            event: ToolCallEvent,
            ctx: unknown,
        ) => Promise<unknown>;
    }

    function bashEvent(id: string, command: string): ToolCallEvent {
        return {
            toolName: "bash",
            toolCallId: id,
            input: { command },
        } as unknown as ToolCallEvent;
    }

    function uiCtx(confirm: boolean) {
        return {
            hasUI: true,
            ui: { confirm: vi.fn(() => Promise.resolve(confirm)) },
        };
    }

    it("asks and records the call when the user confirms", async () => {
        const handler = await register();
        const confirm = vi.fn(() => Promise.resolve(true));
        const ctx = { hasUI: true, ui: { confirm } };

        const result = await handler(
            bashEvent("approved-call", "git push origin main"),
            ctx,
        );
        expect(result).toBeUndefined();
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(confirm).toHaveBeenCalledWith(
            "Allow command?",
            expect.any(String),
        );
        expect(isConfirmedByGate("approved-call")).toBe(true);
    });

    it("blocks the call when the user declines", async () => {
        const handler = await register();

        const result = await handler(
            bashEvent("declined-call", "git push"),
            uiCtx(false),
        );
        expect(result).toEqual({ block: true, reason: "Declined by user" });
        expect(isConfirmedByGate("declined-call")).toBe(false);
    });

    it("passes non-matching commands through without asking", async () => {
        const handler = await register();
        const confirm = vi.fn(() => Promise.resolve(true));
        const ctx = { hasUI: true, ui: { confirm } };

        const result = await handler(
            bashEvent("unrelated-call", "git status"),
            ctx,
        );
        expect(result).toBeUndefined();
        expect(confirm).not.toHaveBeenCalled();
        expect(isConfirmedByGate("unrelated-call")).toBe(false);
    });

    it("ignores calls to other tools", async () => {
        const handler = await register();
        const confirm = vi.fn(() => Promise.resolve(true));
        const ctx = { hasUI: true, ui: { confirm } };

        const result = await handler(
            {
                toolName: "edit",
                toolCallId: "edit-call",
                input: { path: "a.ts" },
            } as unknown as ToolCallEvent,
            ctx,
        );
        expect(result).toBeUndefined();
        expect(confirm).not.toHaveBeenCalled();
    });

    it("shows the command as truncated preview", async () => {
        const handler = await register();
        let preview = "";
        const ctx = {
            hasUI: true,
            ui: {
                confirm: vi.fn(async (_title: string, body: string) => {
                    preview = body;
                    return true;
                }),
            },
        };

        const long = `git push ${"x".repeat(200)}`;
        await handler(bashEvent("preview-call", long), ctx);
        expect(preview).toContain("Command:\n$ ");
        expect(preview.length).toBeLessThanOrEqual(
            "Command:\n$ ".length + 120 + 3,
        );
        expect(preview.endsWith("...")).toBe(true);
        expect(preview).not.toContain("x".repeat(121));
    });

    it("blocks with a report-to-main-session reason when headless", async () => {
        const handler = await register();

        const result = (await handler(bashEvent("headless-call", "git push"), {
            hasUI: false,
        })) as { block: true; reason: string };
        expect(result.block).toBe(true);
        expect(result.reason).toContain("Report this to the main session");
        expect(isConfirmedByGate("headless-call")).toBe(false);
    });

    it("gates the default command list when no config file exists", async () => {
        const handler = await register();

        const confirm = vi.fn(() => Promise.resolve(true));
        const ctx = { hasUI: true, ui: { confirm } };
        expect(
            await handler(
                bashEvent("default-hit", "git push origin main"),
                ctx,
            ),
        ).toBeUndefined();
        expect(
            await handler(bashEvent("default-miss", "npm test"), ctx),
        ).toBeUndefined();
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(isConfirmedByGate("default-hit")).toBe(true);
        expect(isConfirmedByGate("default-miss")).toBe(false);
    });

    it("honors a custom command list from the config file", async () => {
        const handler = await register({
            commandApproval: { commands: ["npm publish"] },
        });

        const confirm = vi.fn(() => Promise.resolve(true));
        const ctx = { hasUI: true, ui: { confirm } };
        expect(
            await handler(bashEvent("custom-miss", "git push"), ctx),
        ).toBeUndefined();
        expect(
            await handler(bashEvent("custom-hit", "npm publish"), ctx),
        ).toBeUndefined();
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(isConfirmedByGate("custom-hit")).toBe(true);
        expect(isConfirmedByGate("custom-miss")).toBe(false);
    });
});
