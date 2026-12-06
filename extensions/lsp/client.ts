import { pathToFileURL } from "node:url";
import {
    encodeMessage,
    JsonRpcDecoder,
    type JsonRpcFramingError,
    type JsonRpcId,
    type JsonRpcMessage,
} from "./jsonrpc.ts";

/**
 * LSP client over an injectable stdio-like transport. A `ChildProcess`
 * spawned with piped stdio satisfies {@link LspTransport} directly; tests
 * can use an in-memory fake instead.
 */

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

export interface LspTransportStdin {
    write(chunk: Uint8Array | string): unknown;
}

export interface LspTransportStdout {
    on(event: "data", listener: (chunk: Buffer) => void): unknown;
}

export interface LspTransport {
    readonly stdin: LspTransportStdin;
    readonly stdout: LspTransportStdout;
    /** Kill/close the underlying process or stream. */
    kill(signal?: NodeJS.Signals | number): unknown;
}

// ---------------------------------------------------------------------------
// LSP value types (minimal surface used by this extension)
// ---------------------------------------------------------------------------

export interface LspPosition {
    line: number;
    character: number;
}

export interface LspRange {
    start: LspPosition;
    end: LspPosition;
}

export interface LspDiagnostic {
    range: LspRange;
    severity?: number;
    code?: number | string;
    source?: string;
    message: string;
}

export interface LspLocation {
    uri: string;
    range: LspRange;
}

export interface LspDocumentSymbol {
    name: string;
    kind: number;
    range: LspRange;
    selectionRange: LspRange;
    children: LspDocumentSymbol[];
}

export interface LspSymbolInformation {
    name: string;
    kind: number;
    location: LspLocation;
}

export interface LspInitializeResult {
    capabilities: Record<string, unknown>;
    serverInfo?: { name: string; version?: string };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class LspTimeoutError extends Error {
    constructor(detail: string) {
        super(`LSP timeout: ${detail}`);
        this.name = "LspTimeoutError";
    }
}

export class LspResponseError extends Error {
    readonly code: number;
    readonly data: unknown;

    constructor(code: number, message: string, data: unknown) {
        super(message);
        this.name = "LspResponseError";
        this.code = code;
        this.data = data;
    }
}

export class LspClientDisposedError extends Error {
    constructor(detail: string) {
        super(`LSP client disposed: ${detail}`);
        this.name = "LspClientDisposedError";
    }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface LspClientOptions {
    /** Budget for the `initialize` handshake. Default 60 s. */
    initTimeoutMs?: number;
    /** Default budget for requests and diagnostic waits. Default 15 s. */
    requestTimeoutMs?: number;
}

const DEFAULT_INIT_TIMEOUT_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

interface PendingRequest {
    method: string;
    timer: NodeJS.Timeout;
    resolve: (result: unknown) => void;
    reject: (error: unknown) => void;
}

interface DiagnosticWaiter {
    uri: string;
    timer: NodeJS.Timeout;
    resolve: (diagnostics: LspDiagnostic[]) => void;
    reject: (error: unknown) => void;
}

export class LspClient {
    private readonly initTimeoutMs: number;
    private readonly requestTimeoutMs: number;
    private readonly decoder: JsonRpcDecoder;
    private nextId = 1;
    private disposed = false;
    private readonly pending = new Map<number, PendingRequest>();
    private readonly versions = new Map<string, number>();
    private readonly diagnostics = new Map<string, LspDiagnostic[]>();
    private readonly diagWaiters = new Map<string, Set<DiagnosticWaiter>>();

    constructor(
        private readonly transport: LspTransport,
        options: LspClientOptions = {},
    ) {
        this.initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
        this.requestTimeoutMs =
            options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.decoder = new JsonRpcDecoder((message) =>
            this.handleMessage(message),
        );
        this.transport.stdout.on("data", (chunk) => {
            try {
                this.decoder.push(chunk);
            } catch (error) {
                this.fatalError(error as JsonRpcFramingError);
            }
        });
    }

    /**
     * Performs the LSP initialize handshake: sends `initialize` with
     * `rootUri` derived from `rootPath`, waits for the server's result,
     * then sends the `initialized` notification.
     *
     * The declared capabilities include `textDocument.publishDiagnostics`:
     * servers gate their diagnostics push on it (typescript-language-server
     * skips publishing entirely when the client does not declare it).
     */
    async initialize(rootPath?: string): Promise<LspInitializeResult> {
        const result = await this.request<LspInitializeResult>(
            "initialize",
            {
                processId: null,
                rootUri:
                    rootPath === undefined
                        ? null
                        : pathToFileURL(rootPath).href,
                capabilities: {
                    textDocument: {
                        synchronization: {},
                        publishDiagnostics: {
                            tagSupport: { valueSet: [1, 2] },
                        },
                    },
                },
            },
            this.initTimeoutMs,
        );
        this.notify("initialized");
        return result;
    }

    /**
     * Sends a JSON-RPC request and resolves with the server's result.
     * Rejects with {@link LspTimeoutError} when `timeoutMs` elapses and
     * with {@link LspResponseError} when the server answers with an error.
     */
    async request<T = unknown>(
        method: string,
        params?: unknown,
        timeoutMs: number = this.requestTimeoutMs,
    ): Promise<T> {
        if (this.disposed)
            throw new LspClientDisposedError(`${method} after dispose`);
        const id = this.nextId++;
        this.send(
            params === undefined
                ? { jsonrpc: "2.0", id, method }
                : { jsonrpc: "2.0", id, method, params },
        );
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new LspTimeoutError(`${method} after ${timeoutMs} ms`));
            }, timeoutMs);
            timer.unref();
            this.pending.set(id, {
                method,
                timer,
                resolve: resolve as (result: unknown) => void,
                reject,
            });
        });
    }

    /** Sends a JSON-RPC notification (no response expected). */
    notify(method: string, params?: unknown): void {
        this.send(
            params === undefined
                ? { jsonrpc: "2.0", method }
                : { jsonrpc: "2.0", method, params },
        );
    }

    /**
     * `textDocument/didOpen` with the full document text. Drops any stored
     * diagnostics for the document: they describe an older version.
     */
    openDocument(uri: string, languageId: string, text: string): void {
        this.versions.set(uri, 1);
        this.diagnostics.delete(uri);
        this.notify("textDocument/didOpen", {
            textDocument: { uri, languageId, version: 1, text },
        });
    }

    /**
     * `textDocument/didChange` with the full replacement text
     * (textDocumentSync kind Full). Drops stored diagnostics like
     * {@link openDocument}.
     */
    changeDocument(uri: string, text: string): void {
        const version = (this.versions.get(uri) ?? 1) + 1;
        this.versions.set(uri, version);
        this.diagnostics.delete(uri);
        this.notify("textDocument/didChange", {
            textDocument: { uri, version },
            contentChanges: [{ text }],
        });
    }

    /** Latest `publishDiagnostics` payload for a document, if any. */
    getDiagnostics(uri: string): LspDiagnostic[] | undefined {
        return this.diagnostics.get(uri);
    }

    /**
     * Resolves with the diagnostics published for `uri`; immediately when
     * a payload is already stored, otherwise with the next
     * `publishDiagnostics` notification for that document.
     * Rejects with {@link LspTimeoutError} on timeout.
     */
    async waitForDiagnostics(
        uri: string,
        timeoutMs: number = this.requestTimeoutMs,
    ): Promise<LspDiagnostic[]> {
        if (this.disposed)
            throw new LspClientDisposedError(
                `waiting for diagnostics of ${uri} after dispose`,
            );
        const existing = this.diagnostics.get(uri);
        if (existing !== undefined) return existing;
        return new Promise<LspDiagnostic[]>((resolve, reject) => {
            let waiters = this.diagWaiters.get(uri);
            if (waiters === undefined) {
                waiters = new Set();
                this.diagWaiters.set(uri, waiters);
            }
            const waiter: DiagnosticWaiter = {
                uri,
                resolve,
                reject,
                timer: setTimeout(() => {
                    waiters.delete(waiter);
                    reject(
                        new LspTimeoutError(
                            `publishDiagnostics for ${uri} after ${timeoutMs} ms`,
                        ),
                    );
                }, timeoutMs),
            };
            waiter.timer.unref();
            waiters.add(waiter);
        });
    }

    /**
     * Kills the underlying transport and settles everything still in
     * flight. Safe to call more than once.
     */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        try {
            this.transport.kill();
        } catch {
            // An already-dead transport must not break dispose.
        }
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new LspClientDisposedError(pending.method));
        }
        this.pending.clear();
        for (const waiters of this.diagWaiters.values()) {
            for (const waiter of waiters) {
                clearTimeout(waiter.timer);
                waiter.reject(
                    new LspClientDisposedError(
                        `waiting for diagnostics of ${waiter.uri}`,
                    ),
                );
            }
        }
        this.diagWaiters.clear();
    }

    private send(message: JsonRpcMessage): void {
        this.transport.stdin.write(encodeMessage(message));
    }

    private handleMessage(message: JsonRpcMessage): void {
        if ("method" in message) {
            // Server-to-client requests are not supported in V1: ignore them.
            if (!("id" in message))
                this.handleNotification(message.method, message.params);
            return;
        }
        if ("id" in message)
            this.handleResponse(message.id, message.result, message.error);
    }

    private handleResponse(
        id: JsonRpcId,
        result: unknown,
        error: unknown,
    ): void {
        if (typeof id !== "number") return;
        const pending = this.pending.get(id);
        if (pending === undefined) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        if (
            typeof error === "object" &&
            error !== null &&
            typeof (error as { code?: unknown }).code === "number" &&
            typeof (error as { message?: unknown }).message === "string"
        ) {
            const rpcError = error as {
                code: number;
                message: string;
                data?: unknown;
            };
            pending.reject(
                new LspResponseError(
                    rpcError.code,
                    rpcError.message,
                    rpcError.data,
                ),
            );
        } else {
            pending.resolve(result);
        }
    }

    private handleNotification(method: string, params: unknown): void {
        if (method !== "textDocument/publishDiagnostics") return;
        if (typeof params !== "object" || params === null) return;
        const { uri, diagnostics } = params as {
            uri?: unknown;
            diagnostics?: unknown;
        };
        if (typeof uri !== "string" || !Array.isArray(diagnostics)) return;
        const list = diagnostics as LspDiagnostic[];
        this.diagnostics.set(uri, list);
        const waiters = this.diagWaiters.get(uri);
        if (waiters === undefined) return;
        this.diagWaiters.delete(uri);
        for (const waiter of waiters) {
            clearTimeout(waiter.timer);
            waiter.resolve(list);
        }
    }

    /** A framing failure means the stream is unusable: fail everything. */
    private fatalError(error: JsonRpcFramingError): void {
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.pending.clear();
        for (const waiters of this.diagWaiters.values()) {
            for (const waiter of waiters) {
                clearTimeout(waiter.timer);
                waiter.reject(error);
            }
        }
        this.diagWaiters.clear();
    }
}
