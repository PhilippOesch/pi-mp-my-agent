/**
 * In-place terminal handoff to mdd (mddog).
 *
 * Stops pi's TUI, runs `mdd <file>` on the same terminal, and always restarts
 * the TUI afterwards. The stop/start sequence mirrors pi's external editor
 * handoff, including the fullscreen transcript dump.
 */

import { spawn } from "node:child_process";
import { TuiMainScreen, type TUI } from "@earendil-works/pi-tui";

const MDD = "mdd";

/** Maximum characters of mdd stderr kept for error messages. */
export const MAX_STDERR_CHARS = 16 * 1024;

export interface ProcessOutcome {
    code: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
}

export type ProcessRunner = (
    command: string,
    args: string[],
) => Promise<ProcessOutcome>;

export interface TranscriptLike {
    addChild(child: TUI["children"][number]): void;
    renderNow(force?: boolean): void;
    stop(): void;
}

export type TranscriptFactory = (
    terminal: TUI["terminal"],
    showHardwareCursor: boolean,
) => TranscriptLike;

export interface HandoffOptions {
    tui: TUI;
    filePath: string;
    /** Injectable for tests; defaults to a real child process runner. */
    run?: ProcessRunner;
    /** Injectable for tests; defaults to pi-tui's TuiMainScreen. */
    createTranscript?: TranscriptFactory;
}

/**
 * Spawns a command with inherited stdin/stdout and piped stderr. Stderr is
 * forwarded to `writeStderr` as it arrives and the tail is kept for errors.
 * Rejects when the process cannot be spawned.
 */
export function createProcessRunner(
    writeStderr: (text: string) => void = (text) => {
        process.stderr.write(text);
    },
): ProcessRunner {
    return (command, args) =>
        new Promise((resolve, reject) => {
            const child = spawn(command, args, {
                stdio: ["inherit", "inherit", "pipe"],
                shell: false,
            });
            let stderr = "";
            child.stderr?.setEncoding("utf8");
            child.stderr?.on("data", (chunk: string) => {
                writeStderr(chunk);
                stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS);
            });
            child.once("error", reject);
            child.once("close", (code, signal) => {
                resolve({ code, signal, stderr });
            });
        });
}

/** Checks mdd is usable, hands the terminal to it, and always restores the TUI. */
export async function previewWithMdd(options: HandoffOptions): Promise<void> {
    const run = options.run ?? createProcessRunner();
    const createTranscript: TranscriptFactory =
        options.createTranscript ??
        ((terminal, showHardwareCursor) =>
            new TuiMainScreen(terminal, showHardwareCursor));

    await assertMddAvailable(run);

    stopTui(options.tui, createTranscript);
    try {
        let outcome: ProcessOutcome;
        try {
            outcome = await run(MDD, [options.filePath]);
        } catch (error) {
            throw mddStartError(error);
        }
        assertMddSucceeded(outcome);
    } finally {
        options.tui.start();
        options.tui.requestRender(true);
    }
}

async function assertMddAvailable(run: ProcessRunner): Promise<void> {
    let outcome: ProcessOutcome;
    try {
        outcome = await run(MDD, ["--version"]);
    } catch (error) {
        throw mddStartError(error);
    }
    if (outcome.code !== 0) {
        const detail = outcome.stderr.trim() || describeExit(outcome);
        throw new Error(`mdd (mddog) is not usable: ${detail}`);
    }
}

function stopTui(tui: TUI, createTranscript: TranscriptFactory): void {
    if (tui.mode !== "fullscreen") {
        tui.stop();
        return;
    }
    // Fullscreen owns the alternate screen. Leave the transcript in scrollback,
    // the same way pi stops its TUI before opening the external editor.
    tui.stop({ preserveScreen: true });
    const transcript = createTranscript(
        tui.terminal,
        tui.getShowHardwareCursor(),
    );
    for (const child of tui.children) transcript.addChild(child);
    transcript.renderNow(true);
    transcript.stop();
}

function assertMddSucceeded(outcome: ProcessOutcome): void {
    if (outcome.code === 0) return;
    const stderr = outcome.stderr.trim();
    const reason =
        outcome.code === null
            ? `mdd was terminated by ${outcome.signal ?? "a signal"}`
            : `mdd exited with code ${outcome.code}`;
    throw new Error(stderr ? `${reason}: ${stderr}` : reason);
}

function describeExit(outcome: ProcessOutcome): string {
    return outcome.code === null
        ? `terminated by ${outcome.signal ?? "a signal"}`
        : `exited with code ${outcome.code}`;
}

function mddStartError(error: unknown): Error {
    if (isEnoent(error)) {
        return new Error(
            "mdd (mddog) was not found on PATH. Install it from https://mddog.dev and try again.",
        );
    }
    const message = error instanceof Error ? error.message : String(error);
    return new Error(`Could not start mdd (mddog): ${message}`);
}

function isEnoent(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === "ENOENT"
    );
}
