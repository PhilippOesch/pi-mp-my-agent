import { describe, expect, it, vi } from "vitest";
import type { TUI } from "@earendil-works/pi-tui";
import {
    MAX_STDERR_CHARS,
    createProcessRunner,
    previewWithMdd,
    type ProcessOutcome,
    type ProcessRunner,
    type TranscriptFactory,
} from "./handoff.ts";

const ok: ProcessOutcome = { code: 0, signal: null, stderr: "" };

function makeTui(mode: "regular" | "fullscreen", events: string[]) {
    const stop = vi.fn((options?: { preserveScreen?: boolean }) => {
        events.push(options?.preserveScreen ? "stop:preserveScreen" : "stop");
    });
    const start = vi.fn(() => events.push("start"));
    const requestRender = vi.fn((force?: boolean) =>
        events.push(`render:${String(force)}`),
    );
    const terminal = { id: "fake-terminal" };
    const value = {
        mode,
        terminal,
        children: ["child-a", "child-b"],
        getShowHardwareCursor: () => true,
        stop,
        start,
        requestRender,
    } as unknown as TUI;
    return { value, stop, start, requestRender, terminal };
}

describe("previewWithMdd", () => {
    it("runs mdd on the file in place and restores the TUI", async () => {
        const events: string[] = [];
        const calls: Array<{ command: string; args: string[] }> = [];
        const tui = makeTui("regular", events);
        const run: ProcessRunner = async (command, args) => {
            calls.push({ command, args });
            events.push(`run:${command}:${args.join(" ")}`);
            return ok;
        };

        await previewWithMdd({
            tui: tui.value,
            filePath: "/tmp/notes with spaces.md",
            run,
        });

        expect(calls).toEqual([
            { command: "mdd", args: ["--version"] },
            { command: "mdd", args: ["/tmp/notes with spaces.md"] },
        ]);
        expect(events).toEqual([
            "run:mdd:--version",
            "stop",
            "run:mdd:/tmp/notes with spaces.md",
            "start",
            "render:true",
        ]);
    });

    it("dumps the transcript to the main screen before handing off from fullscreen mode", async () => {
        const events: string[] = [];
        const tui = makeTui("fullscreen", events);
        const run: ProcessRunner = async (_command, args) => {
            events.push(`run:${args[0]}`);
            return ok;
        };
        const createTranscript: TranscriptFactory = (terminal, showCursor) => {
            expect(terminal).toBe(tui.terminal);
            events.push(
                `transcript:${showCursor ? "show-cursor" : "hide-cursor"}`,
            );
            return {
                addChild: (child) => events.push(`child:${String(child)}`),
                renderNow: (force) => events.push(`renderNow:${String(force)}`),
                stop: () => events.push("transcriptStop"),
            };
        };

        await previewWithMdd({
            tui: tui.value,
            filePath: "/tmp/doc.md",
            run,
            createTranscript,
        });

        expect(events).toEqual([
            "run:--version",
            "stop:preserveScreen",
            "transcript:show-cursor",
            "child:child-a",
            "child:child-b",
            "renderNow:true",
            "transcriptStop",
            "run:/tmp/doc.md",
            "start",
            "render:true",
        ]);
    });

    it("returns mdd's error text on a nonzero exit and still restores the TUI", async () => {
        const events: string[] = [];
        const tui = makeTui("regular", events);
        const run: ProcessRunner = async (_command, args) => {
            if (args[0] === "--version") return ok;
            return {
                code: 2,
                signal: null,
                stderr: "mdd: this terminal has no graphics support\n",
            };
        };

        const error = await previewWithMdd({
            tui: tui.value,
            filePath: "/tmp/doc.md",
            run,
        }).catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("code 2");
        expect((error as Error).message).toContain(
            "mdd: this terminal has no graphics support",
        );
        expect(events.slice(-2)).toEqual(["start", "render:true"]);
    });

    it("reports a signal termination and still restores the TUI", async () => {
        const events: string[] = [];
        const tui = makeTui("regular", events);
        const run: ProcessRunner = async (_command, args) =>
            args[0] === "--version"
                ? ok
                : { code: null, signal: "SIGTERM", stderr: "" };

        const error = await previewWithMdd({
            tui: tui.value,
            filePath: "/tmp/doc.md",
            run,
        }).catch((caught: unknown) => caught);

        expect((error as Error).message).toContain("SIGTERM");
        expect(events.slice(-2)).toEqual(["start", "render:true"]);
    });

    it("reports a clear missing-mdd error when the preview spawn fails and restarts the TUI", async () => {
        const events: string[] = [];
        const tui = makeTui("regular", events);
        const run: ProcessRunner = async (_command, args) => {
            if (args[0] === "--version") return ok;
            throw Object.assign(new Error("spawn mdd ENOENT"), {
                code: "ENOENT",
            });
        };

        const error = await previewWithMdd({
            tui: tui.value,
            filePath: "/tmp/doc.md",
            run,
        }).catch((caught: unknown) => caught);

        expect((error as Error).message).toContain("mdd");
        expect((error as Error).message).toContain("https://mddog.dev");
        expect(events.slice(-2)).toEqual(["start", "render:true"]);
    });

    it("fails before touching the TUI when mdd is not on PATH", async () => {
        const events: string[] = [];
        const tui = makeTui("regular", events);
        const run: ProcessRunner = async () => {
            throw Object.assign(new Error("spawn mdd ENOENT"), {
                code: "ENOENT",
            });
        };

        const error = await previewWithMdd({
            tui: tui.value,
            filePath: "/tmp/doc.md",
            run,
        }).catch((caught: unknown) => caught);

        expect((error as Error).message).toContain("mdd");
        expect((error as Error).message).toContain("PATH");
        expect((error as Error).message).toContain("https://mddog.dev");
        expect(events).toEqual([]);
        expect(tui.stop).not.toHaveBeenCalled();
        expect(tui.start).not.toHaveBeenCalled();
        expect(tui.requestRender).not.toHaveBeenCalled();
    });

    it("fails before touching the TUI when mdd --version exits nonzero", async () => {
        const events: string[] = [];
        const tui = makeTui("regular", events);
        const run: ProcessRunner = async () => ({
            code: 1,
            signal: null,
            stderr: "mdd: broken config\n",
        });

        const error = await previewWithMdd({
            tui: tui.value,
            filePath: "/tmp/doc.md",
            run,
        }).catch((caught: unknown) => caught);

        expect((error as Error).message).toContain("mdd: broken config");
        expect(tui.stop).not.toHaveBeenCalled();
        expect(events).toEqual([]);
    });
});

describe("createProcessRunner", () => {
    it("captures stderr, forwards it, and reports the exit code", async () => {
        const forwarded: string[] = [];
        const run = createProcessRunner((text) => forwarded.push(text));

        const outcome = await run(process.execPath, [
            "-e",
            "process.stderr.write('boom'); process.exitCode = 3;",
        ]);

        expect(outcome.code).toBe(3);
        expect(outcome.stderr).toBe("boom");
        expect(forwarded.join("")).toBe("boom");
    });

    it("keeps only the tail of very large stderr", async () => {
        const forwarded: string[] = [];
        const run = createProcessRunner((text) => forwarded.push(text));

        const outcome = await run(process.execPath, [
            "-e",
            "process.stderr.write('a'.repeat(20000) + 'END');",
        ]);

        expect(outcome.stderr.length).toBeLessThanOrEqual(MAX_STDERR_CHARS);
        expect(outcome.stderr.endsWith("END")).toBe(true);
        expect(forwarded.join("").length).toBeGreaterThan(MAX_STDERR_CHARS);
    });

    it("rejects with the spawn error when the command is missing", async () => {
        const run = createProcessRunner(() => {});

        await expect(
            run("definitely-not-a-real-command-xyz", []),
        ).rejects.toMatchObject({ code: "ENOENT" });
    });
});
