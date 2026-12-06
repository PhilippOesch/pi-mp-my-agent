import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, afterAll, beforeAll } from "vitest";
import {
    encodeMessage,
    JsonRpcDecoder,
    type JsonRpcMessage,
} from "./jsonrpc.ts";
import {
    LspClient,
    LspClientDisposedError,
    LspResponseError,
    LspTimeoutError,
    type LspDiagnostic,
    type LspDocumentSymbol,
    type LspInitializeResult,
    type LspLocation,
    type LspSymbolInformation,
    type LspTransport,
} from "./client.ts";

const FIXTURE_SERVER = join(import.meta.dirname, "fixtures", "fake-server.mjs");

// ---------------------------------------------------------------------------
// Unit tests: in-memory transport
// ---------------------------------------------------------------------------

/** Minimal stdout stand-in: just enough for {@link LspTransport}. */
class FakeStdout {
    private readonly listeners: ((chunk: Buffer) => void)[] = [];

    on(_event: "data", listener: (chunk: Buffer) => void): void {
        this.listeners.push(listener);
    }

    emit(chunk: Buffer): void {
        for (const listener of [...this.listeners]) listener(chunk);
    }
}

/** In-memory transport; records everything the client writes. */
class FakeTransport implements LspTransport {
    readonly sent: Buffer[] = [];
    killCount = 0;
    readonly stdout: FakeStdout = new FakeStdout();
    readonly stdin = {
        write: (chunk: Uint8Array | string): void => {
            this.sent.push(Buffer.from(chunk));
        },
    };

    kill(): void {
        this.killCount++;
    }

    /** Deliver a message to the client as one framed buffer. */
    feed(message: JsonRpcMessage): void {
        this.stdout.emit(encodeMessage(message));
    }

    messages(): JsonRpcMessage[] {
        const messages: JsonRpcMessage[] = [];
        const decoder = new JsonRpcDecoder((m) => messages.push(m));
        for (const chunk of this.sent) decoder.push(chunk);
        return messages;
    }
}

function diagnostic(message: string): LspDiagnostic {
    return {
        range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 1 },
        },
        severity: 1,
        message,
        source: "test",
    };
}

describe("LspClient with an in-memory transport", () => {
    it("performs the initialize handshake", async () => {
        const transport = new FakeTransport();
        const client = new LspClient(transport);

        const ready = client.initialize("/proj/x");
        const [initializeRequest] = transport.messages();
        expect(initializeRequest).toMatchObject({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
                processId: null,
                rootUri: pathToFileURL("/proj/x").href,
                capabilities: {
                    textDocument: {
                        publishDiagnostics: {
                            tagSupport: { valueSet: [1, 2] },
                        },
                    },
                },
            },
        });

        transport.feed({
            jsonrpc: "2.0",
            id: 1,
            result: { capabilities: { textDocumentSync: 1 } },
        });
        await expect(ready).resolves.toMatchObject({
            capabilities: { textDocumentSync: 1 },
        });
        expect(transport.messages()[1]).toEqual({
            jsonrpc: "2.0",
            method: "initialized",
        });
    });

    it("correlates responses that arrive out of order, around notifications", async () => {
        const transport = new FakeTransport();
        const client = new LspClient(transport);

        const first = client.request<{ value: string }>("first/req");
        const second = client.request<{ value: string }>("second/req");
        const ids = transport
            .messages()
            .map((m) => ("id" in m ? m.id : undefined));
        expect(ids).toEqual([1, 2]);

        transport.feed({
            jsonrpc: "2.0",
            method: "textDocument/publishDiagnostics",
            params: { uri: "file:///a.ts", diagnostics: [diagnostic("early")] },
        });
        transport.feed({ jsonrpc: "2.0", id: 2, result: { value: "second" } });
        transport.feed({ jsonrpc: "2.0", id: 1, result: { value: "first" } });

        expect(await second).toEqual({ value: "second" });
        expect(await first).toEqual({ value: "first" });
        expect(client.getDiagnostics("file:///a.ts")).toEqual([
            diagnostic("early"),
        ]);
    });

    it("rejects a request on timeout and ignores its late response", async () => {
        const transport = new FakeTransport();
        const client = new LspClient(transport, { requestTimeoutMs: 50 });

        await expect(client.request("slow/method")).rejects.toThrowError(
            LspTimeoutError,
        );
        transport.feed({ jsonrpc: "2.0", id: 1, result: { late: true } });
    });

    it("uses the init timeout for the initialize request", async () => {
        const client = new LspClient(new FakeTransport(), {
            initTimeoutMs: 50,
        });
        await expect(client.initialize("/proj/x")).rejects.toThrowError(
            LspTimeoutError,
        );
    });

    it("rejects on a JSON-RPC error response", async () => {
        const transport = new FakeTransport();
        const client = new LspClient(transport);

        const reply = client.request("failing/method").then(
            () => {
                throw new Error("expected rejection");
            },
            (error: unknown) => error,
        );
        transport.feed({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32601, message: "MethodNotFound" },
        });

        const error = await reply;
        expect(error).toBeInstanceOf(LspResponseError);
        expect(error).toMatchObject({
            code: -32601,
            message: "MethodNotFound",
        });
    });

    it("keeps only the latest diagnostics per document", async () => {
        const transport = new FakeTransport();
        const client = new LspClient(transport);
        const uri = "file:///a.ts";

        const published = client.waitForDiagnostics(uri, 1000);
        transport.feed({
            jsonrpc: "2.0",
            method: "textDocument/publishDiagnostics",
            params: { uri, diagnostics: [diagnostic("one")] },
        });
        expect(await published).toEqual([diagnostic("one")]);

        transport.feed({
            jsonrpc: "2.0",
            method: "textDocument/publishDiagnostics",
            params: { uri, diagnostics: [diagnostic("two")] },
        });
        expect(client.getDiagnostics(uri)).toEqual([diagnostic("two")]);
        expect(client.getDiagnostics("file:///other.ts")).toBeUndefined();
    });

    it("resolves waitForDiagnostics immediately for known documents", async () => {
        const transport = new FakeTransport();
        const client = new LspClient(transport);
        const uri = "file:///a.ts";

        transport.feed({
            jsonrpc: "2.0",
            method: "textDocument/publishDiagnostics",
            params: { uri, diagnostics: [diagnostic("known")] },
        });
        await expect(client.waitForDiagnostics(uri)).resolves.toEqual([
            diagnostic("known"),
        ]);
    });

    it("rejects waitForDiagnostics on timeout", async () => {
        const client = new LspClient(new FakeTransport());
        await expect(
            client.waitForDiagnostics("file:///never.ts", 50),
        ).rejects.toThrowError(LspTimeoutError);
    });

    it("sends didOpen with full text and drops stale diagnostics", () => {
        const transport = new FakeTransport();
        const client = new LspClient(transport);
        const uri = "file:///a.ts";

        transport.feed({
            jsonrpc: "2.0",
            method: "textDocument/publishDiagnostics",
            params: { uri, diagnostics: [diagnostic("stale")] },
        });

        client.openDocument(uri, "typescript", "let x = 1;\n");
        expect(transport.messages()[0]).toEqual({
            jsonrpc: "2.0",
            method: "textDocument/didOpen",
            params: {
                textDocument: {
                    uri,
                    languageId: "typescript",
                    version: 1,
                    text: "let x = 1;\n",
                },
            },
        });
        expect(client.getDiagnostics(uri)).toBeUndefined();
    });

    it("sends didChange with the full text", () => {
        const transport = new FakeTransport();
        const client = new LspClient(transport);
        const uri = "file:///a.ts";

        client.openDocument(uri, "typescript", "let a = 1;\n");
        client.changeDocument(uri, "let a = 2;\n");

        const messages = transport.messages();
        expect(messages[1]).toEqual({
            jsonrpc: "2.0",
            method: "textDocument/didChange",
            params: {
                textDocument: { uri, version: 2 },
                contentChanges: [{ text: "let a = 2;\n" }],
            },
        });
    });

    it("kills the transport once and tolerates double dispose", () => {
        const transport = new FakeTransport();
        const client = new LspClient(transport);

        client.dispose();
        client.dispose();

        expect(transport.killCount).toBe(1);
    });

    it("rejects in-flight requests and waiters on dispose", async () => {
        const client = new LspClient(new FakeTransport());

        const inFlight = client.request("pending/method");
        const waiting = client.waitForDiagnostics("file:///x.ts");
        client.dispose();

        await expect(inFlight).rejects.toThrowError(LspClientDisposedError);
        await expect(waiting).rejects.toThrowError(LspClientDisposedError);
    });
});

// ---------------------------------------------------------------------------
// Integration tests: fake language server over real stdio
// ---------------------------------------------------------------------------

describe("LspClient with the fake server over stdio", () => {
    let tmpDir: string;
    let uriA: string;
    let uriB: string;
    let child: ChildProcessWithoutNullStreams | undefined;
    let client: LspClient | undefined;
    let initResult: LspInitializeResult | undefined;

    beforeAll(async () => {
        tmpDir = mkdtempSync(join(tmpdir(), "pi-lsp-client-"));
        const fileA = join(tmpDir, "a.ts");
        const fileB = join(tmpDir, "b.ts");
        uriA = pathToFileURL(fileA).href;
        uriB = pathToFileURL(fileB).href;

        writeFileSync(
            join(tmpDir, "diagnostics.json"),
            JSON.stringify([
                {
                    file: uriA,
                    severity: 1,
                    line: 2,
                    character: 4,
                    message: "Seeded error",
                },
            ]),
        );
        writeFileSync(
            join(tmpDir, "references.json"),
            JSON.stringify([
                { file: uriA, line: 3, character: 0 },
                {
                    file: uriB,
                    line: 5,
                    character: 8,
                    endLine: 5,
                    endCharacter: 12,
                },
            ]),
        );
        writeFileSync(
            join(tmpDir, "symbols.json"),
            JSON.stringify([
                { name: "main", kind: 12, line: 1, character: 0 },
                {
                    file: uriB,
                    name: "elsewhere",
                    kind: 13,
                    line: 2,
                    character: 0,
                },
            ]),
        );
        writeFileSync(
            join(tmpDir, "workspace-symbols.json"),
            JSON.stringify([
                { name: "fooBar", kind: 12, file: uriA, line: 1, character: 0 },
                {
                    name: "otherThing",
                    kind: 13,
                    file: uriB,
                    line: 2,
                    character: 0,
                },
            ]),
        );

        child = spawn(process.execPath, [FIXTURE_SERVER], {
            env: {
                ...process.env,
                FAKE_LSP_DIAGNOSTICS: join(tmpDir, "diagnostics.json"),
                FAKE_LSP_REFERENCES: join(tmpDir, "references.json"),
                FAKE_LSP_SYMBOLS: join(tmpDir, "symbols.json"),
                FAKE_LSP_WORKSPACE_SYMBOLS: join(
                    tmpDir,
                    "workspace-symbols.json",
                ),
            },
        });
        client = new LspClient(child);
        initResult = await client.initialize(tmpDir);
    });

    afterAll(async () => {
        client?.dispose();
        if (child !== undefined && child.exitCode === null) {
            const proc = child;
            await new Promise<void>((resolve) => {
                const killer = setTimeout(() => proc.kill("SIGKILL"), 2000);
                proc.once("exit", () => {
                    clearTimeout(killer);
                    resolve();
                });
                if (!proc.killed) proc.kill();
            });
        }
        rmSync(tmpDir, { recursive: true, force: true });
    });

    it("initialize reports the fake server's capabilities", () => {
        expect(initResult).toMatchObject({
            capabilities: {
                textDocumentSync: 1,
                referencesProvider: true,
                documentSymbolProvider: true,
                workspaceSymbolProvider: true,
            },
            serverInfo: { name: "fake-server" },
        });
    });

    it("receives seeded diagnostics after didOpen", async () => {
        client?.openDocument(uriA, "typescript", "const bad: number = 'x';\n");

        const diagnostics = await client?.waitForDiagnostics(uriA, 5000);
        expect(diagnostics).toEqual([
            {
                range: {
                    start: { line: 1, character: 4 },
                    end: { line: 1, character: 5 },
                },
                severity: 1,
                message: "Seeded error",
                source: "fake-server",
            },
        ]);
    });

    it("publishes empty diagnostics for unseeded files and after didChange", async () => {
        client?.openDocument(uriB, "typescript", "let a = 1;\n");
        expect(await client?.waitForDiagnostics(uriB, 5000)).toEqual([]);

        client?.changeDocument(uriB, "let a = 2;\n");
        expect(await client?.waitForDiagnostics(uriB, 5000)).toEqual([]);
    });

    it("returns seeded reference locations", async () => {
        const locations = await client?.request<LspLocation[]>(
            "textDocument/references",
            {
                textDocument: { uri: uriA },
                position: { line: 2, character: 0 },
                context: { includeDeclaration: true },
            },
        );
        expect(locations).toEqual([
            {
                uri: uriA,
                range: {
                    start: { line: 2, character: 0 },
                    end: { line: 2, character: 1 },
                },
            },
            {
                uri: uriB,
                range: {
                    start: { line: 4, character: 8 },
                    end: { line: 4, character: 12 },
                },
            },
        ]);
    });

    it("returns the seeded outline for the requested document", async () => {
        const symbols = await client?.request<LspDocumentSymbol[]>(
            "textDocument/documentSymbol",
            { textDocument: { uri: uriA } },
        );
        expect(symbols).toEqual([
            {
                name: "main",
                kind: 12,
                range: {
                    start: { line: 0, character: 0 },
                    end: { line: 0, character: 1 },
                },
                selectionRange: {
                    start: { line: 0, character: 0 },
                    end: { line: 0, character: 1 },
                },
                children: [],
            },
        ]);
    });

    it("returns workspace symbols matching the query", async () => {
        const symbols = await client?.request<LspSymbolInformation[]>(
            "workspace/symbol",
            { query: "foo" },
        );
        expect(symbols).toEqual([
            {
                name: "fooBar",
                kind: 12,
                location: {
                    uri: uriA,
                    range: {
                        start: { line: 0, character: 0 },
                        end: { line: 0, character: 1 },
                    },
                },
            },
        ]);
    });

    it("answers unknown requests with a MethodNotFound error", async () => {
        await expect(client?.request("no/such/method")).rejects.toMatchObject({
            name: "LspResponseError",
            code: -32601,
        });
    });
});

describe("fake server protocol guard", () => {
    it("exits non-zero on malformed framing", async () => {
        const bad = spawn(process.execPath, [FIXTURE_SERVER]);
        const stderr: string[] = [];
        bad.stderr.on("data", (chunk: Buffer) =>
            stderr.push(chunk.toString("utf8")),
        );
        const exited = new Promise<number | null>((resolve) =>
            bad.once("exit", (code) => resolve(code)),
        );

        bad.stdin.write("garbage without framing\r\n\r\n");

        expect(await exited).not.toBe(0);
        expect(stderr.join("")).toContain("malformed");
    });
});
