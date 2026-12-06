import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdtempSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
    ExtensionAPI,
    ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { registerLspCommands, type RecipeSpawn } from "./commands.ts";
import type { LspManager } from "./manager.ts";
import type { ResolvedServer } from "./types.ts";

// No test may leak a child process: every spawn lands here and the
// module-wide afterAll sweep kills anything still running.
const allChildren: ChildProcessWithoutNullStreams[] = [];

/** Waits until every child has exited; kills still-running ones first. */
async function waitForExit(
    children: readonly ChildProcessWithoutNullStreams[],
): Promise<void> {
    for (const child of children) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        await new Promise<void>((resolve) => {
            const killer = setTimeout(() => child.kill("SIGKILL"), 2000);
            child.once("exit", () => {
                clearTimeout(killer);
                resolve();
            });
            if (!child.killed) child.kill();
        });
    }
}

// ---------------------------------------------------------------------------
// Fakes (no real pi import)
// ---------------------------------------------------------------------------

interface Notification {
    message: string;
    type: "info" | "warning" | "error" | undefined;
}

function fakeCommandContext(): {
    ctx: ExtensionCommandContext;
    notifications: Notification[];
} {
    const notifications: Notification[] = [];
    const ctx = {
        ui: {
            notify: (message: string, type?: "info" | "warning" | "error") => {
                notifications.push({ message, type });
            },
        },
    } as unknown as ExtensionCommandContext;
    return { ctx, notifications };
}

type CommandHandler = (
    args: string,
    ctx: ExtensionCommandContext,
) => Promise<void>;

function fakePi(): { pi: ExtensionAPI; handler: CommandHandler } {
    let handler: CommandHandler | undefined;
    const pi = {
        registerCommand: (
            name: string,
            options: { handler: CommandHandler },
        ) => {
            expect(name).toBe("lsp");
            expect(handler).toBeUndefined(); // exactly one registration
            handler = options.handler;
        },
    } as unknown as ExtensionAPI;
    return {
        pi,
        handler: (args: string, ctx: ExtensionCommandContext) => {
            if (handler === undefined) throw new Error("no command registered");
            return handler(args, ctx);
        },
    };
}

/** Manager stub: isRunning is all the commands need. */
function stubManager(runningIds: readonly string[] = []): LspManager {
    const running = new Set(runningIds);
    return {
        isRunning: (id: string) => running.has(id),
    } as unknown as LspManager;
}

/** Spawn function that records calls and runs the real command. */
function recordingSpawn(): {
    calls: { command: string; args: string[] }[];
    fn: RecipeSpawn;
} {
    const calls: { command: string; args: string[] }[] = [];
    const fn: RecipeSpawn = (command, args) => {
        calls.push({ command, args: [...args] });
        const child = spawn(command, [...args]);
        allChildren.push(child);
        return child;
    };
    return { calls, fn };
}

/** Spawn function that records and refuses: throws instead of spawning. */
function refusingSpawn(): {
    calls: { command: string; args: string[] }[];
    fn: RecipeSpawn;
} {
    const calls: { command: string; args: string[] }[] = [];
    const fn: RecipeSpawn = (command, args) => {
        calls.push({ command, args: [...args] });
        throw new Error(`unexpected spawn in test: ${command}`);
    };
    return { calls, fn };
}

/** A catalog entry with overrides, for fixture-style catalogs. */
function entry(overrides: Partial<ResolvedServer> = {}): ResolvedServer {
    return {
        id: "fixture",
        command: ["fixture-lsp-binary"],
        extensions: [".fixture"],
        source: "builtin",
        ...overrides,
    };
}

/** Registers against the fake pi and returns a call helper. */
function setup(
    catalog: readonly ResolvedServer[],
    manager: LspManager = stubManager(),
    spawnRecorder: ReturnType<typeof recordingSpawn> = refusingSpawn(),
    options: { installTimeoutMs?: number } = {},
): {
    run: (args: string) => Promise<Notification[]>;
    notifications: Notification[];
    calls: { command: string; args: string[] }[];
} {
    const { pi, handler } = fakePi();
    const { ctx, notifications } = fakeCommandContext();
    registerLspCommands(pi, manager, catalog, {
        spawnFn: spawnRecorder.fn,
        ...options,
    });
    return {
        run: (args: string) => handler(args, ctx).then(() => notifications),
        notifications,
        calls: spawnRecorder.calls,
    };
}

describe("lsp commands", () => {
    let tmpDir: string;

    beforeAll(() => {
        tmpDir = mkdtempSync(join(tmpdir(), "pi-lsp-commands-"));
    });

    afterAll(async () => {
        // Safety net: no orphaned children, even when a test forgot cleanup.
        await waitForExit(allChildren);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    // -----------------------------------------------------------------
    // /lsp status
    // -----------------------------------------------------------------

    it("status prints installed, running, command, and source per server", async () => {
        const installedBin = join(tmpDir, "present-lsp");
        writeFileSync(installedBin, "#!/bin/sh\n");
        chmodSync(installedBin, 0o755);

        const catalog = [
            entry({ id: "installed-one", command: [installedBin, "--stdio"] }),
            entry({
                id: "running-one",
                command: [installedBin],
                source: "config",
            }),
            entry({
                id: "missing-one",
                command: [join(tmpDir, "missing-lsp")],
                manualInstallHint: "Install it yourself.",
            }),
        ];
        const { run, calls } = setup(catalog, stubManager(["running-one"]));
        const notifications = await run("status");

        expect(notifications).toHaveLength(1);
        expect(notifications[0].type).toBe("info");
        const text = notifications[0].message;
        expect(text).toContain("installed-one: installed, not running");
        expect(text).toContain(`${installedBin} --stdio`);
        expect(text).toContain("(builtin)");
        expect(text).toContain("running-one: installed, running");
        expect(text).toContain("(config)");
        expect(text).toContain("missing-one: not installed, not running");
        // Status never spawns anything.
        expect(calls).toHaveLength(0);
    });

    it("status prints a footer when no servers are configured", async () => {
        const { run } = setup([]);
        const notifications = await run("status");

        expect(notifications).toHaveLength(1);
        expect(notifications[0].message).toMatch(
            /no language servers are configured/i,
        );
    });

    // -----------------------------------------------------------------
    // /lsp install — argument handling
    // -----------------------------------------------------------------

    it("install with a missing id lists the known ids and spawns nothing", async () => {
        const catalog = [entry({ id: "known-a" }), entry({ id: "known-b" })];
        const { run, calls, notifications } = setup(catalog);

        await run("install nosuch");

        expect(notifications).toHaveLength(1);
        expect(notifications[0].type).toBe("error");
        expect(notifications[0].message).toContain('"nosuch"');
        expect(notifications[0].message).toContain("known-a");
        expect(notifications[0].message).toContain("known-b");
        expect(calls).toHaveLength(0);
    });

    it("install without an id prints the usage with known ids", async () => {
        const catalog = [entry({ id: "typescript" })];
        const { run, calls, notifications } = setup(catalog);

        await run("install");

        expect(notifications).toHaveLength(1);
        expect(notifications[0].type).toBe("error");
        expect(notifications[0].message).toContain("Usage: /lsp");
        expect(notifications[0].message).toContain("typescript");
        expect(calls).toHaveLength(0);
    });

    it("bare /lsp and unknown subcommands print the usage", async () => {
        const catalog = [entry({ id: "typescript" })];

        const bare = setup(catalog);
        await bare.run("");
        expect(bare.notifications[0].type).toBe("error");
        expect(bare.notifications[0].message).toContain("Usage: /lsp");

        const unknown = setup(catalog);
        await unknown.run("frobnicate x");
        expect(unknown.notifications[0].message).toContain("Usage: /lsp");
        expect(unknown.calls).toHaveLength(0);
    });

    // -----------------------------------------------------------------
    // /lsp install — recipe execution
    // -----------------------------------------------------------------

    it("install with a recipe spawns it and reports success", async () => {
        const marker = join(tmpDir, "marker");
        const bin = join(tmpDir, "marker-lsp");
        const catalog = [
            entry({
                id: "fake",
                command: [bin],
                installRecipe: ["touch", marker],
            }),
        ];
        const spawnRecorder = recordingSpawn();
        const { run, calls, notifications } = setup(
            catalog,
            stubManager(),
            spawnRecorder,
        );

        await run("install fake");

        // The recipe itself ran.
        expect(calls).toEqual([{ command: "touch", args: [marker] }]);
        expect(existsSync(marker)).toBe(true);

        // Progress line, then the re-probe report (binary still missing).
        expect(notifications).toHaveLength(2);
        expect(notifications[0].type).toBe("info");
        expect(notifications[0].message).toContain("touch");
        expect(notifications[1].type).toBe("warning");
        expect(notifications[1].message).toContain('"fake"');
        expect(notifications[1].message).toContain("not on PATH");
    });

    it("install success re-probes PATH and reports the new state", async () => {
        const bin = join(tmpDir, "probe-lsp");
        const recipe = [
            "sh",
            "-c",
            `touch ${JSON.stringify(bin)} && chmod +x ${JSON.stringify(bin)}`,
        ];
        const catalog = [
            entry({ id: "fake", command: [bin], installRecipe: recipe }),
        ];
        const spawnRecorder = recordingSpawn();
        const { run, notifications } = setup(
            catalog,
            stubManager(),
            spawnRecorder,
        );

        await run("install fake");

        expect(notifications).toHaveLength(2);
        expect(notifications[1].type).toBe("info");
        expect(notifications[1].message).toContain(
            `"fake" installed: ${bin} is now on PATH`,
        );
    });

    it("install failure reports the command's output tail", async () => {
        const catalog = [
            entry({
                id: "doomed",
                command: [join(tmpDir, "doomed-lsp")],
                installRecipe: ["sh", "-c", "echo boom >&2; exit 3"],
            }),
        ];
        const spawnRecorder = recordingSpawn();
        const { run, notifications } = setup(
            catalog,
            stubManager(),
            spawnRecorder,
        );

        await run("install doomed");

        expect(notifications).toHaveLength(2);
        const failure = notifications[1];
        expect(failure.type).toBe("error");
        expect(failure.message).toContain('"doomed"');
        expect(failure.message).toContain("exited with code 3");
        expect(failure.message).toContain("boom");
    });

    it("install kills a recipe that exceeds the timeout", async () => {
        const catalog = [
            entry({
                id: "sleepy",
                command: [join(tmpDir, "sleepy-lsp")],
                installRecipe: ["sleep", "30"],
            }),
        ];
        const spawnRecorder = recordingSpawn();
        const { run, notifications } = setup(
            catalog,
            stubManager(),
            spawnRecorder,
            {
                installTimeoutMs: 200,
            },
        );

        await run("install sleepy");

        const failure = notifications[1];
        expect(failure.type).toBe("error");
        expect(failure.message).toContain("timed out");
        expect(allChildren[allChildren.length - 1].signalCode).not.toBeNull();
    });

    // -----------------------------------------------------------------
    // /lsp install — entries without a recipe
    // -----------------------------------------------------------------

    it("install of an entry without a recipe prints the manualInstallHint and spawns nothing", async () => {
        const catalog = [
            entry({
                id: "roc",
                command: ["roc", "experimental-lsp"],
                source: "config",
                manualInstallHint:
                    "Install the roc toolchain; the roc binary ships the LSP.",
            }),
        ];
        const { run, calls, notifications } = setup(catalog);

        await run("install roc");

        expect(notifications).toHaveLength(1);
        expect(notifications[0].type).toBe("info");
        expect(notifications[0].message).toContain(
            "Install the roc toolchain; the roc binary ships the LSP.",
        );
        expect(calls).toHaveLength(0);
    });

    it("install of an entry without recipe or hint prints the generic message", async () => {
        const catalog = [
            entry({
                id: "bare",
                command: ["bare-lsp", "--stdio"],
                source: "config",
            }),
        ];
        const { run, calls, notifications } = setup(catalog);

        await run("install bare");

        expect(notifications).toHaveLength(1);
        expect(notifications[0].message).toContain(
            'No automatic install for "bare"',
        );
        expect(notifications[0].message).toContain("bare-lsp");
        expect(calls).toHaveLength(0);
    });
});
