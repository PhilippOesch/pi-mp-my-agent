import { spawn } from "node:child_process";
import { extname } from "node:path";
import { isBinaryOnPath, resolveServerForFile } from "./catalog.ts";
import { LspClient, type LspTransport } from "./client.ts";
import type { ResolvedServer } from "./types.ts";

/**
 * Owns LSP process lifetime: lazy spawn on the first matching call, one
 * client per server (keep-alive for the whole session), dispose on session
 * shutdown. Constructing a manager reads nothing and spawns nothing.
 */

// ---------------------------------------------------------------------------
// Spawn injection
// ---------------------------------------------------------------------------

/**
 * Creates a server transport. The default spawns the server command with
 * piped stdio; tests inject a recording wrapper (or an in-memory fake).
 */
export type LspSpawn = (
    command: string,
    args: readonly string[],
) => LspTransport;

function defaultSpawn(command: string, args: readonly string[]): LspTransport {
    return spawn(command, [...args]);
}

// ---------------------------------------------------------------------------
// Errors (exported for reuse by tools and commands)
// ---------------------------------------------------------------------------

/** No catalog entry matches the file's extension. */
export class LspNoServerError extends Error {
    readonly filePath: string;

    constructor(filePath: string) {
        super(noServerMessage(filePath));
        this.name = "LspNoServerError";
        this.filePath = filePath;
    }
}

function noServerMessage(filePath: string): string {
    const extension = extname(filePath).toLowerCase();
    return (
        `The lsp extension has no configured language server for ${filePath} ` +
        `(extension "${extension}"). ` +
        `Add a matching server under "lsp.servers" in the package config.`
    );
}

/** The server's binary is not on PATH; the message names the fix. */
export class LspServerNotInstalledError extends Error {
    readonly serverId: string;
    readonly binary: string;

    constructor(server: ResolvedServer) {
        super(notInstalledMessage(server));
        this.name = "LspServerNotInstalledError";
        this.serverId = server.id;
        this.binary = server.command[0];
    }
}

function notInstalledMessage(server: ResolvedServer): string {
    const binary = server.command[0];
    if (server.installRecipe !== undefined) {
        return (
            `Language server "${server.id}" is not installed: ${binary} was not found on PATH. ` +
            `Run "/lsp install ${server.id}" to install it ` +
            `(${server.installRecipe.join(" ")}).`
        );
    }
    if (server.manualInstallHint !== undefined) {
        return (
            `Language server "${server.id}" is not installed: ${binary} was not found on PATH. ` +
            server.manualInstallHint
        );
    }
    return (
        `Language server "${server.id}" is not installed: ${binary} was not found on PATH. ` +
        `Install ${binary} and make sure it is on PATH.`
    );
}

/** Spawning failed or the initialize handshake failed. */
export class LspServerStartError extends Error {
    readonly serverId: string;
    readonly cause: unknown;

    constructor(server: ResolvedServer, cause: unknown) {
        super(
            `Failed to start language server "${server.id}": ${errorMessage(cause)}`,
        );
        this.name = "LspServerStartError";
        this.serverId = server.id;
        this.cause = cause;
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export interface LspManagerOptions {
    /** Workspace root passed to the server's initialize handshake. */
    rootPath?: string;
    /** Spawn function, injectable for tests. Defaults to child_process.spawn. */
    spawn?: LspSpawn;
}

export class LspManager {
    private readonly catalog: readonly ResolvedServer[];
    private readonly rootPath: string | undefined;
    private readonly spawnFn: LspSpawn;
    private readonly clients = new Map<string, LspClient>();

    constructor(
        catalog: readonly ResolvedServer[],
        options: LspManagerOptions = {},
    ) {
        this.catalog = catalog;
        this.rootPath = options.rootPath;
        this.spawnFn = options.spawn ?? defaultSpawn;
    }

    /** Whether a client for `serverId` is alive (for status display). */
    isRunning(serverId: string): boolean {
        return this.clients.has(serverId);
    }

    /**
     * Returns the client for the server matching the file's extension,
     * spawning and initializing it on first use. Subsequent calls return
     * the same client (keep-alive). A failed spawn or initialize clears
     * the cache entry, so the next call retries.
     */
    async getClientForFile(filePath: string): Promise<LspClient> {
        const server = resolveServerForFile(this.catalog, filePath);
        if (server === undefined) throw new LspNoServerError(filePath);

        const cached = this.clients.get(server.id);
        if (cached !== undefined) return cached;

        if (!isBinaryOnPath(server.command[0]))
            throw new LspServerNotInstalledError(server);

        const client = this.spawnClient(server);
        this.clients.set(server.id, client);
        try {
            await client.initialize(this.rootPath);
        } catch (error) {
            this.clients.delete(server.id);
            client.dispose();
            throw new LspServerStartError(server, error);
        }
        return client;
    }

    /** Disposes every client. Safe to call more than once. */
    disposeAll(): void {
        for (const client of this.clients.values()) client.dispose();
        this.clients.clear();
    }

    private spawnClient(server: ResolvedServer): LspClient {
        const [command, ...args] = server.command;
        try {
            return new LspClient(this.spawnFn(command, args), {
                ...(server.initTimeoutMs !== undefined
                    ? { initTimeoutMs: server.initTimeoutMs }
                    : {}),
                ...(server.requestTimeoutMs !== undefined
                    ? { requestTimeoutMs: server.requestTimeoutMs }
                    : {}),
            });
        } catch (error) {
            throw new LspServerStartError(server, error);
        }
    }
}
