import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
    ExtensionAPI,
    ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import markdownPreview from "./index.ts";

const previewWithMdd = vi.hoisted(() => vi.fn());
vi.mock("./handoff.ts", () => ({ previewWithMdd }));

// Guard: this tool must never spawn a real process itself; the handoff module
// owns that and is mocked here.
vi.mock("node:child_process", () => ({
    spawn: vi.fn(() => {
        throw new Error("Unexpected real spawn during markdown preview test");
    }),
    execFile: vi.fn(() => {
        throw new Error("Unexpected real spawn during markdown preview test");
    }),
}));

interface PreviewTool {
    name: string;
    description: string;
    execute: (
        toolCallId: string,
        params: { path: string },
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: ExtensionToolContext,
    ) => Promise<{ content: Array<{ type: string; text: string }> }>;
}

function getTool(): PreviewTool {
    const registerTool = vi.fn();
    markdownPreview({ registerTool } as unknown as ExtensionAPI);
    expect(registerTool).toHaveBeenCalledTimes(1);
    return registerTool.mock.calls[0][0] as PreviewTool;
}

function makeCtx(cwd: string, mode: "tui" | "rpc" = "tui") {
    const rendered: string[][] = [];
    const fakeTui = {
        mode: "regular",
        stop: vi.fn(),
        start: vi.fn(),
        requestRender: vi.fn(),
    } as unknown as TUI;
    const custom = vi.fn(
        (factory: unknown) =>
            new Promise((resolve) => {
                const done = (result: unknown) => resolve(result);
                const component = (
                    factory as (
                        tui: TUI,
                        theme: unknown,
                        keybindings: unknown,
                        done: (result: unknown) => void,
                    ) => Component
                )(fakeTui, {}, {}, done);
                rendered.push(component.render(80));
            }),
    );
    const ctx = {
        cwd,
        mode,
        ui: { custom },
    } as unknown as ExtensionToolContext;
    return { ctx, custom, rendered, fakeTui };
}

let tempDir: string;
let notesPath: string;

beforeEach(() => {
    previewWithMdd.mockReset();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "markdown-preview-test-"));
    notesPath = path.join(tempDir, "notes.md");
    fs.writeFileSync(notesPath, "# Notes\n");
});

afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("preview_markdown", () => {
    it("resolves a relative path, shows the opening line, and hands off to mddog", async () => {
        previewWithMdd.mockResolvedValue(undefined);
        const tool = getTool();
        const { ctx, rendered, fakeTui } = makeCtx(tempDir);

        const result = await tool.execute(
            "call-1",
            { path: "notes.md" },
            undefined,
            undefined,
            ctx,
        );

        expect(rendered).toEqual([["Opening mddog..."]]);
        expect(previewWithMdd).toHaveBeenCalledWith({
            tui: fakeTui,
            filePath: notesPath,
        });
        expect(result.content[0]?.text).toContain(notesPath);
        expect(result.content[0]?.text).toContain("mddog");
    });

    it("passes an absolute path through unchanged", async () => {
        previewWithMdd.mockResolvedValue(undefined);
        const tool = getTool();
        const { ctx } = makeCtx("/some/other/cwd");

        await tool.execute(
            "call-2",
            { path: notesPath },
            undefined,
            undefined,
            ctx,
        );

        expect(previewWithMdd).toHaveBeenCalledWith(
            expect.objectContaining({ filePath: notesPath }),
        );
    });

    it("fails before opening the dialog when the file cannot be read", async () => {
        const tool = getTool();
        const { ctx, custom } = makeCtx(tempDir);
        const missingPath = path.join(tempDir, "missing.md");

        const error = await tool
            .execute(
                "call-3",
                { path: "missing.md" },
                undefined,
                undefined,
                ctx,
            )
            .catch((caught: unknown) => caught);

        expect((error as Error).message).toContain(
            "Could not read Markdown file",
        );
        expect((error as Error).message).toContain(missingPath);
        expect(custom).not.toHaveBeenCalled();
        expect(previewWithMdd).not.toHaveBeenCalled();
    });

    it("refuses non-TUI modes with the manual mdd command", async () => {
        const tool = getTool();
        const { ctx, custom } = makeCtx(tempDir, "rpc");

        const error = await tool
            .execute("call-4", { path: "notes.md" }, undefined, undefined, ctx)
            .catch((caught: unknown) => caught);

        expect((error as Error).message).toContain("interactive TUI");
        expect((error as Error).message).toContain("mdd");
        expect((error as Error).message).toContain(notesPath);
        expect(custom).not.toHaveBeenCalled();
        expect(previewWithMdd).not.toHaveBeenCalled();
    });

    it("surfaces a missing mdd error from the handoff", async () => {
        previewWithMdd.mockRejectedValue(
            new Error(
                "mdd (mddog) was not found on PATH. Install it from https://mddog.dev and try again.",
            ),
        );
        const tool = getTool();
        const { ctx, custom } = makeCtx(tempDir);

        const error = await tool
            .execute("call-5", { path: "notes.md" }, undefined, undefined, ctx)
            .catch((caught: unknown) => caught);

        expect((error as Error).message).toContain("mdd");
        expect((error as Error).message).toContain("PATH");
        expect(custom).toHaveBeenCalledTimes(1);
    });

    it("surfaces mdd's stderr on a nonzero exit", async () => {
        previewWithMdd.mockRejectedValue(
            new Error("mdd exited with code 2: mdd: no graphics support"),
        );
        const tool = getTool();
        const { ctx } = makeCtx(tempDir);

        const error = await tool
            .execute("call-6", { path: "notes.md" }, undefined, undefined, ctx)
            .catch((caught: unknown) => caught);

        expect((error as Error).message).toContain("code 2");
        expect((error as Error).message).toContain("no graphics support");
    });
});
