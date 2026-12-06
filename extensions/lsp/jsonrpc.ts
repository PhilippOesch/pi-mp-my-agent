import { Buffer } from "node:buffer";

/**
 * JSON-RPC 2.0 message types as used by the Language Server Protocol.
 */

export type JsonRpcId = number | string;

export interface JsonRpcError {
    code: number;
    message: string;
    data?: unknown;
}

export interface JsonRpcRequest {
    jsonrpc: "2.0";
    id: JsonRpcId;
    method: string;
    params?: unknown;
}

export interface JsonRpcResponse {
    jsonrpc: "2.0";
    id: JsonRpcId;
    result?: unknown;
    error?: JsonRpcError;
}

export interface JsonRpcNotification {
    jsonrpc: "2.0";
    method: string;
    params?: unknown;
}

export type JsonRpcMessage =
    JsonRpcRequest | JsonRpcResponse | JsonRpcNotification;

/**
 * Encode a message as an LSP-style framed buffer:
 * `Content-Length: <n>\r\n\r\n<n bytes of JSON>`.
 */
export function encodeMessage(message: JsonRpcMessage): Buffer {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    const header = Buffer.from(
        `Content-Length: ${body.length}\r\n\r\n`,
        "ascii",
    );
    return Buffer.concat([header, body]);
}

export type JsonRpcFramingErrorKind =
    /** A header line is not `Name: value` with a non-empty name. */
    | "bad-header"
    /** Content-Length is missing, duplicated, or not a plain decimal number. */
    | "bad-content-length"
    /** The body bytes are not valid JSON. */
    | "invalid-json"
    /** The body is valid JSON but not a JSON-RPC message. */
    | "invalid-message";

export class JsonRpcFramingError extends Error {
    readonly kind: JsonRpcFramingErrorKind;

    constructor(kind: JsonRpcFramingErrorKind, detail: string) {
        super(`malformed JSON-RPC stream (${kind}): ${detail}`);
        this.name = "JsonRpcFramingError";
        this.kind = kind;
    }
}

const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]+$/;

function parseHeaders(headerBlock: string): {
    contentLength: number;
    bodyStart: number;
} {
    let contentLength: number | undefined;
    let offset = 0;
    while (offset < headerBlock.length) {
        const lineEnd = headerBlock.indexOf("\r\n", offset);
        if (lineEnd === -1) break;
        const line = headerBlock.slice(offset, lineEnd);
        offset = lineEnd + 2;
        if (line === "") {
            if (contentLength === undefined)
                throw new JsonRpcFramingError(
                    "bad-content-length",
                    "header block has no Content-Length",
                );
            return { contentLength, bodyStart: offset };
        }
        const colon = line.indexOf(":");
        if (colon <= 0 || !HEADER_NAME_PATTERN.test(line.slice(0, colon)))
            throw new JsonRpcFramingError(
                "bad-header",
                `header line: ${JSON.stringify(line)}`,
            );
        const name = line.slice(0, colon);
        const value = line.slice(colon + 1).trimStart();
        if (name.toLowerCase() === "content-length") {
            if (contentLength !== undefined)
                throw new JsonRpcFramingError(
                    "bad-content-length",
                    "duplicate header",
                );
            if (!/^[0-9]+$/.test(value))
                throw new JsonRpcFramingError(
                    "bad-content-length",
                    `Content-Length: ${JSON.stringify(value)}`,
                );
            contentLength = Number(value);
        }
    }
    throw new JsonRpcFramingError(
        "bad-content-length",
        "header block ended without Content-Length",
    );
}

function validateMessage(value: unknown): JsonRpcMessage {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new JsonRpcFramingError(
            "invalid-message",
            "body is not a JSON object",
        );
    const message = value as Record<string, unknown>;
    const hasId = "id" in message;
    const method = message.method;
    if (typeof method === "string") {
        if (hasId) {
            const id = message.id;
            if (typeof id !== "number" && typeof id !== "string")
                throw new JsonRpcFramingError(
                    "invalid-message",
                    "id must be number or string",
                );
            return {
                jsonrpc: "2.0",
                id,
                method,
                params: message.params,
            } as JsonRpcRequest;
        }
        return {
            jsonrpc: "2.0",
            method,
            params: message.params,
        } as JsonRpcNotification;
    }
    if (hasId) {
        const id = message.id;
        if (typeof id !== "number" && typeof id !== "string")
            throw new JsonRpcFramingError(
                "invalid-message",
                "id must be number or string",
            );
        return {
            jsonrpc: "2.0",
            id,
            result: message.result,
            error: message.error,
        } as JsonRpcResponse;
    }
    throw new JsonRpcFramingError("invalid-message", "no method and no id");
}

/**
 * Incremental decoder for framed JSON-RPC over any byte stream. Feed it
 * arbitrary chunks with {@link push}; it buffers, parses headers, and invokes
 * the callback once per complete message. Truncated input stays pending until
 * more bytes arrive; only structurally invalid input throws.
 */
export class JsonRpcDecoder {
    private buffer: Buffer = Buffer.alloc(0);

    constructor(
        private readonly onMessage: (message: JsonRpcMessage) => void,
    ) {}

    push(chunk: Uint8Array): void {
        this.buffer =
            this.buffer.length === 0
                ? Buffer.from(chunk)
                : Buffer.concat([this.buffer, chunk]);
        for (;;) {
            const headerEnd = this.buffer.indexOf("\r\n\r\n");
            if (headerEnd === -1) return;
            const { contentLength, bodyStart } = parseHeaders(
                this.buffer.subarray(0, headerEnd + 4).toString("latin1"),
            );
            if (this.buffer.length < bodyStart + contentLength) return;
            const body = this.buffer.toString(
                "utf8",
                bodyStart,
                bodyStart + contentLength,
            );
            let parsed: unknown;
            try {
                parsed = JSON.parse(body);
            } catch (error) {
                throw new JsonRpcFramingError("invalid-json", String(error));
            }
            this.buffer = this.buffer.subarray(bodyStart + contentLength);
            this.onMessage(validateMessage(parsed));
        }
    }
}
