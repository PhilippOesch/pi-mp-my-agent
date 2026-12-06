import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LspClient } from "./client.ts";
import {
    LspManager,
    LspNoServerError,
    LspServerNotInstalledError,
    LspServerStartError,
    type LspSpawn,
} from "./manager.ts";
import type { ResolvedServer } from "./types.ts";

const FIXTURE_SERVER = join(import.meta.dirname, "fixtures", "fake-server.mjs");

/** A catalog entry backed by the fixture fake server, with overrides. */
function fakeServerEntry(
    overrides: Partial<ResolvedServer> = {},
): ResolvedServer {
    return {
        id: "fake",
        command: [process.execPath, FIXTURE_SERVER],
        extensions: [".lsp"],
        source: "config",
        ...overrides,
    };
}

/**
 * Spawn function for tests: records every call and every child process.
 * `failuresRemaining` makes the next n calls throw, simulating spawn
 * failures. All children are tracked module-wide so no test leaks them.
 */
const allChildren: ChildProcessWithoutNullStreams[] = [];

class SpawnRecorder {
    readonly calls: { command: string; args: string[] }[] = [];
    readonly children: ChildProcessWithoutNullStreams[] = [];
    failuresRemaining = 0;

    readonly fn: LspSpawn = (command, args) => {
        this.calls.push({ command, args: [...args] });
        if (this.failuresRemaining > 0) {
            this.failuresRemaining--;
            throw new Error("spawn boom (test)");
        }
        const child = spawn(command, [...args]);
        allChildren.push(child);
        this.children.push(child);
        return child;
    };
}

/**
 * Waits until every child has exited; kills still-running ones first
 * (SIGKILL fallback after 2 s). Safe for children that already exited.
 */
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

describe("LspManager", () => {
    let tmpDir: string;

    beforeAll(() => {
        tmpDir = mkdtempSync(join(tmpdir(), "pi-lsp-manager-"));
    });

    afterAll(async () => {
        // Safety net: no orphaned children, even when a test forgot cleanup.
        await waitForExit(allChildren);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    it("spawns nothing before the first matching call", () => {
        const rec = new SpawnRecorder();
        const manager = new LspManager([fakeServerEntry()], {
            rootPath: tmpDir,
            spawn: rec.fn,
        });
        try {
            expect(rec.calls).toHaveLength(0);
            expect(manager.isRunning("fake")).toBe(false);
        } finally {
            manager.disposeAll();
        }
    });

    it("spawns and initializes on the first call, then reuses the client", async () => {
        const rec = new SpawnRecorder();
        const manager = new LspManager([fakeServerEntry()], {
            rootPath: tmpDir,
            spawn: rec.fn,
        });
        try {
            const filePath = join(tmpDir, "a.lsp");
            const first = await manager.getClientForFile(filePath);
            expect(first).toBeInstanceOf(LspClient);
            expect(rec.calls).toHaveLength(1);
            expect(rec.calls[0]).toEqual({
                command: process.execPath,
                args: [FIXTURE_SERVER],
            });
            expect(manager.isRunning("fake")).toBe(true);

            // The initialize handshake completed: the server answers requests.
            expect(
                await first.request("workspace/symbol", { query: "x" }),
            ).toEqual([]);

            const second = await manager.getClientForFile(
                join(tmpDir, "b.lsp"),
            );
            expect(second).toBe(first);
            expect(rec.calls).toHaveLength(1);
        } finally {
            manager.disposeAll();
            await waitForExit(rec.children);
        }
    });

    it("throws a typed no-server error for unmatched extensions", async () => {
        const rec = new SpawnRecorder();
        const manager = new LspManager([fakeServerEntry()], {
            rootPath: tmpDir,
            spawn: rec.fn,
        });
        try {
            await expect(
                manager.getClientForFile(join(tmpDir, "a.xyz")),
            ).rejects.toThrowError(LspNoServerError);
            await expect(
                manager.getClientForFile(join(tmpDir, "a.xyz")),
            ).rejects.toThrow(/no configured language server/);
            expect(rec.calls).toHaveLength(0);
        } finally {
            manager.disposeAll();
        }
    });

    it("names the /lsp install fix when the binary is missing and a recipe exists", async () => {
        const rec = new SpawnRecorder();
        const entry = fakeServerEntry({
            id: "typescript",
            command: ["no-such-lsp-binary-tsls", "--stdio"],
            extensions: [".ts"],
            installRecipe: [
                "npm",
                "install",
                "-g",
                "typescript",
                "typescript-language-server",
            ],
            source: "builtin",
        });
        const manager = new LspManager([entry], {
            rootPath: tmpDir,
            spawn: rec.fn,
        });
        try {
            const failure = manager.getClientForFile(join(tmpDir, "a.ts"));
            await expect(failure).rejects.toThrowError(
                LspServerNotInstalledError,
            );
            await expect(failure).rejects.toThrow(/\/lsp install typescript/);
            expect(rec.calls).toHaveLength(0);
        } finally {
            manager.disposeAll();
        }
    });

    it("prints the manualInstallHint when the binary is missing and no recipe exists", async () => {
        const rec = new SpawnRecorder();
        const entry = fakeServerEntry({
            id: "roc",
            command: ["no-such-lsp-binary-roc", "experimental-lsp"],
            extensions: [".roc"],
            manualInstallHint:
                "Install the roc toolchain; the roc binary ships the LSP.",
        });
        const manager = new LspManager([entry], {
            rootPath: tmpDir,
            spawn: rec.fn,
        });
        try {
            const failure = manager.getClientForFile(join(tmpDir, "a.roc"));
            await expect(failure).rejects.toThrowError(
                LspServerNotInstalledError,
            );
            await expect(failure).rejects.toThrow(
                /Install the roc toolchain; the roc binary ships the LSP\./,
            );
            expect(rec.calls).toHaveLength(0);
        } finally {
            manager.disposeAll();
        }
    });

    it("prints a generic install hint without recipe and manualInstallHint", async () => {
        const rec = new SpawnRecorder();
        const entry = fakeServerEntry({
            id: "custom",
            command: ["no-such-lsp-binary-custom"],
        });
        const manager = new LspManager([entry], {
            rootPath: tmpDir,
            spawn: rec.fn,
        });
        try {
            const failure = manager.getClientForFile(join(tmpDir, "a.lsp"));
            await expect(failure).rejects.toThrowError(
                LspServerNotInstalledError,
            );
            await expect(failure).rejects.toThrow(
                /Install no-such-lsp-binary-custom and make sure it is on PATH\./,
            );
        } finally {
            manager.disposeAll();
        }
    });

    it("retries after a failed spawn", async () => {
        const rec = new SpawnRecorder();
        rec.failuresRemaining = 1;
        const manager = new LspManager([fakeServerEntry()], {
            rootPath: tmpDir,
            spawn: rec.fn,
        });
        try {
            await expect(
                manager.getClientForFile(join(tmpDir, "a.lsp")),
            ).rejects.toThrowError(LspServerStartError);
            expect(rec.calls).toHaveLength(1);
            expect(manager.isRunning("fake")).toBe(false);

            const client = await manager.getClientForFile(
                join(tmpDir, "a.lsp"),
            );
            expect(client).toBeInstanceOf(LspClient);
            expect(rec.calls).toHaveLength(2);
            expect(manager.isRunning("fake")).toBe(true);
        } finally {
            manager.disposeAll();
            await waitForExit(rec.children);
        }
    });

    it("clears the cache when initialize fails, so the next call retries", async () => {
        const rec = new SpawnRecorder();
        // Dies before answering initialize; the short init budget keeps
        // the test fast while exercising the real timeout path.
        const entry = fakeServerEntry({
            command: [process.execPath, "-e", "process.exit(1)"],
            initTimeoutMs: 300,
        });
        const manager = new LspManager([entry], {
            rootPath: tmpDir,
            spawn: rec.fn,
        });
        try {
            await expect(
                manager.getClientForFile(join(tmpDir, "a.lsp")),
            ).rejects.toThrowError(LspServerStartError);
            expect(manager.isRunning("fake")).toBe(false);

            await expect(
                manager.getClientForFile(join(tmpDir, "a.lsp")),
            ).rejects.toThrowError(LspServerStartError);
            expect(rec.calls).toHaveLength(2);
        } finally {
            manager.disposeAll();
            await waitForExit(rec.children);
        }
    });

    it("disposeAll stops the fake server and tolerates a double call", async () => {
        const rec = new SpawnRecorder();
        const manager = new LspManager([fakeServerEntry()], {
            rootPath: tmpDir,
            spawn: rec.fn,
        });
        try {
            await manager.getClientForFile(join(tmpDir, "a.lsp"));
            const child = rec.children[0];

            manager.disposeAll();
            expect(() => manager.disposeAll()).not.toThrow();
            expect(manager.isRunning("fake")).toBe(false);

            await waitForExit([child]);
            expect([child.exitCode, child.signalCode]).not.toEqual([
                null,
                null,
            ]);
        } finally {
            manager.disposeAll();
            await waitForExit(rec.children);
        }
    });
});
