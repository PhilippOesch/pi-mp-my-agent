#!/usr/bin/env node
// Minimal fake language server for tests. Speaks LSP over stdio with
// Content-Length framing. Standalone on purpose: the framing logic below is
// a tiny inline copy — this script must not import the TypeScript sources.
//
// Behavior is seeded from JSON files referenced by env vars:
//   FAKE_LSP_DIAGNOSTICS       [{ file, severity, line (1-based),
//                                character (0-based), message }]
//   FAKE_LSP_REFERENCES        [{ file, line, character, endLine?, endCharacter?,
//                                declaration? }] — entries with
//                                declaration: true are dropped when the
//                                request says includeDeclaration: false
//   FAKE_LSP_SYMBOLS           [{ file?, name, kind, line, character, children? }]
//   FAKE_LSP_WORKSPACE_SYMBOLS [{ file, name, kind, line, character }]
//   FAKE_LSP_PUBLISH_DELAY_MS   delay publishDiagnostics by this many ms
//                               (simulates a slow cold server)
//   FAKE_LSP_RESPONSE_DELAY_MS  delay every request response by this many ms
//                               (simulates a hung request, for timeout tests)
// Unset env vars or non-matching entries yield empty results.
// Malformed framing is logged to stderr and exits non-zero.
// Nothing but framed messages is ever written to stdout.

import { readFileSync } from "node:fs";

const TEXT_DOCUMENT_SYNC_FULL = 1;
const METHOD_NOT_FOUND = -32601;
const PUBLISH_DELAY_MS = Number(process.env.FAKE_LSP_PUBLISH_DELAY_MS ?? 0);
const RESPONSE_DELAY_MS = Number(process.env.FAKE_LSP_RESPONSE_DELAY_MS ?? 0);

let initializeReceived = false;
let initializedNotified = false;

function fail(detail) {
    console.error(`fake-server: malformed framing: ${detail}`);
    process.exit(1);
}

function loadSeed(envVar) {
    const path = process.env[envVar];
    if (!path) return [];
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        if (!Array.isArray(parsed))
            throw new Error("seed file must contain a JSON array");
        return parsed;
    } catch (error) {
        console.error(
            `fake-server: cannot load seed ${envVar} from ${path}: ${error}`,
        );
        return [];
    }
}

// --- framing ----------------------------------------------------------------

function sendMessage(message) {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    const header = Buffer.from(
        `Content-Length: ${body.length}\r\n\r\n`,
        "ascii",
    );
    process.stdout.write(Buffer.concat([header, body]));
}

function sendResult(id, result) {
    sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
    sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

let buffer = Buffer.alloc(0);

process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerBlock = buffer.subarray(0, headerEnd).toString("latin1");
        let contentLength = -1;
        for (const line of headerBlock.split("\r\n")) {
            const colon = line.indexOf(":");
            if (colon === -1)
                return fail(
                    `header line without colon: ${JSON.stringify(line)}`,
                );
            const name = line.slice(0, colon).trim().toLowerCase();
            const value = line.slice(colon + 1).trim();
            if (name === "content-length") {
                if (!/^[0-9]+$/.test(value))
                    return fail(
                        `bad Content-Length value: ${JSON.stringify(value)}`,
                    );
                contentLength = Number(value);
            }
        }
        if (contentLength === -1)
            return fail(
                `missing Content-Length header: ${JSON.stringify(headerBlock)}`,
            );
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + contentLength) return;
        const body = buffer
            .subarray(bodyStart, bodyStart + contentLength)
            .toString("utf8");
        buffer = buffer.subarray(bodyStart + contentLength);
        let message;
        try {
            message = JSON.parse(body);
        } catch (error) {
            return fail(`invalid JSON body: ${error}`);
        }
        handleMessage(message);
    }
});

process.stdin.on("end", () => process.exit(0));

// --- seed conversion ----------------------------------------------------------

function seededRange(entry) {
    const line = entry.line - 1;
    const character = entry.character;
    const endLine = (entry.endLine ?? entry.line) - 1;
    const endCharacter = entry.endCharacter ?? character + 1;
    return {
        start: { line, character },
        end: { line: endLine, character: endCharacter },
    };
}

function entryToLocation(entry) {
    return { uri: entry.file, range: seededRange(entry) };
}

function entryToDiagnostic(entry) {
    return {
        range: seededRange(entry),
        severity: entry.severity,
        message: entry.message,
        source: "fake-server",
    };
}

function entryToDocumentSymbol(entry) {
    const range = seededRange(entry);
    return {
        name: entry.name,
        kind: entry.kind,
        range,
        selectionRange: range,
        children: (entry.children ?? []).map(entryToDocumentSymbol),
    };
}

// --- LSP behavior -----------------------------------------------------------

function publishDiagnostics(uri) {
    const diagnostics = loadSeed("FAKE_LSP_DIAGNOSTICS")
        .filter((entry) => entry.file === uri)
        .map(entryToDiagnostic);
    const message = {
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri, diagnostics },
    };
    if (PUBLISH_DELAY_MS > 0)
        setTimeout(() => sendMessage(message), PUBLISH_DELAY_MS);
    else sendMessage(message);
}

const requestHandlers = {
    initialize: () => ({
        capabilities: {
            textDocumentSync: TEXT_DOCUMENT_SYNC_FULL,
            referencesProvider: true,
            documentSymbolProvider: true,
            workspaceSymbolProvider: true,
        },
        serverInfo: { name: "fake-server", version: "0.0.0" },
    }),
    shutdown: () => null,
    "textDocument/references": (params) =>
        loadSeed("FAKE_LSP_REFERENCES")
            .filter(
                (entry) =>
                    params.context?.includeDeclaration !== false ||
                    entry.declaration !== true,
            )
            .map(entryToLocation),
    "textDocument/documentSymbol": (params) =>
        loadSeed("FAKE_LSP_SYMBOLS")
            .filter(
                (entry) =>
                    entry.file === undefined ||
                    entry.file === params.textDocument?.uri,
            )
            .map(entryToDocumentSymbol),
    "workspace/symbol": (params) => {
        const query = String(params.query ?? "").toLowerCase();
        return loadSeed("FAKE_LSP_WORKSPACE_SYMBOLS")
            .filter((entry) => entry.name.toLowerCase().includes(query))
            .map((entry) => ({
                name: entry.name,
                kind: entry.kind,
                location: entryToLocation(entry),
            }));
    },
};

function handleMessage(message) {
    if (
        typeof message !== "object" ||
        message === null ||
        Array.isArray(message)
    )
        return fail("body is not a JSON object");
    const { id, method } = message;
    if (typeof method === "string") {
        if (id !== undefined) handleRequest(id, method, message.params ?? {});
        else handleNotification(method, message.params ?? {});
        return;
    }
    return fail("message without method: the server sends no requests");
}

function handleRequest(id, method, params) {
    const respond = () => {
        if (method === "initialize") {
            initializeReceived = true;
            sendResult(id, requestHandlers.initialize(params));
            return;
        }
        const handler = requestHandlers[method];
        if (handler === undefined) {
            sendError(id, METHOD_NOT_FOUND, `MethodNotFound: ${method}`);
            return;
        }
        sendResult(id, handler(params));
    };
    if (method !== "initialize" && RESPONSE_DELAY_MS > 0)
        setTimeout(respond, RESPONSE_DELAY_MS);
    else respond();
}

function handleNotification(method, params) {
    if (method === "initialized") {
        initializedNotified = true;
        return;
    }
    if (
        method === "textDocument/didOpen" ||
        method === "textDocument/didChange"
    ) {
        const uri = params.textDocument?.uri;
        if (typeof uri !== "string")
            return fail(`${method} without a document uri`);
        publishDiagnostics(uri);
        return;
    }
    if (method === "exit") process.exit(initializeReceived ? 0 : 1);
    // Unknown notifications are ignored, per JSON-RPC.
}
