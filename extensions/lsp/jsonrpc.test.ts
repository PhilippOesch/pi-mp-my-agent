import { describe, expect, it } from "vitest";
import {
    encodeMessage,
    JsonRpcDecoder,
    JsonRpcFramingError,
    type JsonRpcMessage,
} from "./jsonrpc.ts";

function decodeAll(chunks: Uint8Array[]): JsonRpcMessage[] {
    const messages: JsonRpcMessage[] = [];
    const decoder = new JsonRpcDecoder((message) => messages.push(message));
    for (const chunk of chunks) decoder.push(chunk);
    return messages;
}

function feedSlices(bytes: Uint8Array, size: number): JsonRpcMessage[] {
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += size)
        chunks.push(bytes.subarray(i, i + size));
    return decodeAll(chunks);
}

describe("jsonrpc encode/decode", () => {
    it("round-trips a request", () => {
        const message: JsonRpcMessage = {
            jsonrpc: "2.0",
            id: 1,
            method: "textDocument/references",
            params: {
                textDocument: { uri: "file:///a.ts" },
                position: { line: 3, character: 0 },
            },
        };
        const [decoded] = feedSlices(encodeMessage(message), 1024);
        expect(decoded).toEqual(message);
    });

    it("round-trips a response with a result", () => {
        const message: JsonRpcMessage = {
            jsonrpc: "2.0",
            id: "req-7",
            result: { items: [{ uri: "file:///a.ts", range: {} }] },
        };
        const [decoded] = feedSlices(encodeMessage(message), 1024);
        expect(decoded).toEqual(message);
    });

    it("round-trips a response with an error", () => {
        const message: JsonRpcMessage = {
            jsonrpc: "2.0",
            id: 2,
            error: { code: -32601, message: "method not found" },
        };
        const [decoded] = feedSlices(encodeMessage(message), 1024);
        expect(decoded).toEqual(message);
    });

    it("round-trips a notification", () => {
        const message: JsonRpcMessage = {
            jsonrpc: "2.0",
            method: "textDocument/didOpen",
            params: { textDocument: { uri: "file:///a.ts", text: "let x;" } },
        };
        const [decoded] = feedSlices(encodeMessage(message), 1024);
        expect(decoded).toEqual(message);
    });

    it("emits two messages delivered in one chunk", () => {
        const first = encodeMessage({ jsonrpc: "2.0", method: "a" });
        const second = encodeMessage({ jsonrpc: "2.0", id: 5, method: "b" });
        expect(decodeAll([Buffer.concat([first, second])])).toEqual([
            { jsonrpc: "2.0", method: "a" },
            { jsonrpc: "2.0", id: 5, method: "b" },
        ]);
    });

    it("encodes byte-accurate Content-Length for multi-byte characters", () => {
        const bytes = encodeMessage({
            jsonrpc: "2.0",
            method: "n",
            params: { text: "äöü€" },
        });
        const header = bytes
            .subarray(0, bytes.indexOf("\r\n"))
            .toString("ascii");
        const [, length] = header.split(": ");
        const body = bytes.subarray(bytes.indexOf("\r\n\r\n") + 4);
        expect(Number(length)).toBe(body.length);
    });
});

describe("jsonrpc chunked delivery", () => {
    const bigMessage: JsonRpcMessage = {
        jsonrpc: "2.0",
        method: "big",
        params: { text: "x".repeat(64 * 1024) },
    };

    it("reassembles a large message from many tiny chunks", () => {
        expect(feedSlices(encodeMessage(bigMessage), 7)).toEqual([bigMessage]);
    });

    it("reassembles a message split at every possible boundary", () => {
        const bytes = encodeMessage({ jsonrpc: "2.0", id: 1, method: "m" });
        for (let split = 1; split < bytes.length - 1; split++)
            expect(
                decodeAll([bytes.subarray(0, split), bytes.subarray(split)]),
            ).toEqual([{ jsonrpc: "2.0", id: 1, method: "m" }]);
    });

    it("ignores extra headers such as Content-Type", () => {
        const body = Buffer.from(
            JSON.stringify({ jsonrpc: "2.0", method: "n" }),
        );
        const bytes = Buffer.from(
            `Content-Length: ${body.length}\r\n` +
                "Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n" +
                "\r\n",
        );
        expect(decodeAll([Buffer.concat([bytes, body])])).toEqual([
            { jsonrpc: "2.0", method: "n" },
        ]);
    });

    it("is not confused by the string Content-Length inside params", () => {
        const message: JsonRpcMessage = {
            jsonrpc: "2.0",
            method: "textDocument/didChange",
            params: {
                text: 'fake header "Content-Length: 1\\r\\n\\r\\n" inside a string',
            },
        };
        expect(feedSlices(encodeMessage(message), 9)).toEqual([message]);
    });
});

describe("jsonrpc malformed input", () => {
    it("rejects a header line without a colon", () => {
        expect(() =>
            decodeAll([Buffer.from("this is not a header\r\n\r\n")]),
        ).toThrowError(JsonRpcFramingError);
    });

    it("rejects a header line with an empty name", () => {
        expect(() => decodeAll([Buffer.from(": 12\r\n\r\n")])).toThrowError(
            expect.objectContaining({ kind: "bad-header" }),
        );
    });

    it("rejects a non-numeric Content-Length", () => {
        expect(() =>
            decodeAll([Buffer.from("Content-Length: abc\r\n\r\n")]),
        ).toThrowError(expect.objectContaining({ kind: "bad-content-length" }));
    });

    it("rejects a missing Content-Length", () => {
        expect(() =>
            decodeAll([Buffer.from("Content-Type: text/plain\r\n\r\n")]),
        ).toThrowError(expect.objectContaining({ kind: "bad-content-length" }));
    });

    it("rejects a body that is not valid JSON", () => {
        expect(() =>
            decodeAll([Buffer.from("Content-Length: 3\r\n\r\nabc")]),
        ).toThrowError(expect.objectContaining({ kind: "invalid-json" }));
    });

    it("rejects a body that is not a JSON-RPC message", () => {
        const body = Buffer.from('{"unrelated": true}');
        expect(() =>
            decodeAll([
                Buffer.concat([
                    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
                    body,
                ]),
            ]),
        ).toThrowError(expect.objectContaining({ kind: "invalid-message" }));
    });

    it("keeps a truncated body pending until more bytes arrive", () => {
        const bytes = encodeMessage({ jsonrpc: "2.0", id: 3, method: "m" });
        const cut = bytes.length - 10;
        const messages: JsonRpcMessage[] = [];
        const decoder = new JsonRpcDecoder((m) => messages.push(m));
        decoder.push(bytes.subarray(0, cut));
        expect(messages).toEqual([]);
        decoder.push(bytes.subarray(cut));
        expect(messages).toEqual([{ jsonrpc: "2.0", id: 3, method: "m" }]);
    });

    it("keeps a truncated header pending until more bytes arrive", () => {
        const bytes = encodeMessage({ jsonrpc: "2.0", method: "m" });
        const messages: JsonRpcMessage[] = [];
        const decoder = new JsonRpcDecoder((m) => messages.push(m));
        decoder.push(bytes.subarray(0, 10));
        expect(messages).toEqual([]);
        decoder.push(bytes.subarray(10));
        expect(messages).toEqual([{ jsonrpc: "2.0", method: "m" }]);
    });
});
