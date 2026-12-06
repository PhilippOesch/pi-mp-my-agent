import { statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Text } from "@earendil-works/pi-tui";
import type {
    AgentToolResult,
    ExtensionAPI,
    ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { resolveServerForFile } from "./catalog.ts";
import {
    LspTimeoutError,
    type LspDiagnostic,
    type LspDocumentSymbol,
    type LspLocation,
    type LspSymbolInformation,
} from "./client.ts";
import { MAX_WALK_FILES, syncDocument, walkDirectory } from "./document.ts";
import { LspManager, LspNoServerError } from "./manager.ts";

import {
    DiagnosticsParams,
    ReferencesParams,
    SymbolsParams,
    type DiagnosticsArgs,
    type ReferencesArgs,
    type ResolvedServer,
    type SymbolsArgs,
} from "./types.ts";

/**
 * The `lsp_diagnostics` tool: language-server errors and warnings for a
 * file or a directory, collected before a build. Read-only; never throws
 * out of `execute`; every wait is bounded.
 */

/**
 * How long to wait per file for the server's publishDiagnostics after
 * syncing. The wait is event-driven: the first publish resolves it, and
 * an unchanged file with stored diagnostics resolves immediately. The
 * budget only bounds a server that publishes late — a cold tsserver
 * loading its project can take seconds.
 */
const DIAGNOSTICS_WAIT_MS = 10_000;

/**
 * Shared wait budget across one call. Bounds directory calls against a
 * server that never publishes: past this deadline every remaining file
 * gets its stored diagnostics or an immediate timeout error.
 */
const DIAGNOSTICS_TOTAL_WAIT_MS = 30_000;

/** Injectable budgets so tests can pin the wait behavior quickly. */
export interface LspDiagnosticsToolOptions {
    /** Per-file publishDiagnostics wait budget. Default 10 s. */
    readonly diagnosticsWaitMs?: number;
    /** Shared wait budget across one call. Default 30 s. */
    readonly totalWaitMs?: number;
}

export type SeverityFilter = NonNullable<DiagnosticsArgs["severity"]>;

const SEVERITY_NUMBER: Readonly<
    Record<Exclude<SeverityFilter, "all">, number>
> = {
    error: 1,
    warning: 2,
    information: 3,
    hint: 4,
};

const SEVERITY_LETTERS: readonly string[] = ["E", "W", "I", "H"];

function severityOf(diagnostic: LspDiagnostic): number {
    // LSP leaves severity optional; unspecified is treated as an error.
    return diagnostic.severity ?? 1;
}

function letterFor(severity: number): string {
    return SEVERITY_LETTERS[severity - 1] ?? "?";
}

export interface LspDiagnosticsDetails {
    /** The path as the caller gave it. */
    readonly filePath: string;
    /** Files examined (matching files for directory calls). */
    readonly fileCount: number;
    /** Error-severity diagnostics after the filter. */
    readonly errorCount: number;
    /** Warning-severity diagnostics after the filter. */
    readonly warningCount: number;
    /** Matching files beyond the walk cap. */
    readonly skippedBeyondCap: number;
    /** Set when the call failed as a whole (missing server, spawn error). */
    readonly error?: string;
}

export type LspDiagnosticsTool = ToolDefinition<
    typeof DiagnosticsParams,
    LspDiagnosticsDetails
>;

interface FileDiagnostics {
    readonly file: string;
    readonly diagnostics: readonly LspDiagnostic[];
    readonly error?: string;
}

/** Registers `lsp_diagnostics` on the session's extension API. */
export function registerLspDiagnosticsTool(
    pi: ExtensionAPI,
    manager: LspManager,
    catalog: readonly ResolvedServer[],
): void {
    pi.registerTool(lspDiagnosticsTool(manager, catalog));
}

/** The tool definition; exported for direct use in tests. */
export function lspDiagnosticsTool(
    manager: LspManager,
    catalog: readonly ResolvedServer[],
    options: LspDiagnosticsToolOptions = {},
): LspDiagnosticsTool {
    const tool: LspDiagnosticsTool = {
        name: "lsp_diagnostics",
        label: "LSP diagnostics",
        description:
            "Get language-server diagnostics (type errors, warnings, hints) for a " +
            "TypeScript/JavaScript file or a directory. Use it to check code " +
            "before running a build. The path is resolved against the current " +
            "working directory.",
        parameters: DiagnosticsParams,

        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const severity: SeverityFilter = params.severity ?? "all";
            const filePath = params.filePath;
            try {
                const absPath = resolve(ctx.cwd, filePath);
                return await collectDiagnostics(
                    manager,
                    catalog,
                    ctx.cwd,
                    absPath,
                    severity,
                    filePath,
                    options,
                );
            } catch (error) {
                return failure(filePath, 0, error);
            }
        },

        renderCall(args, theme) {
            let text =
                theme.fg("toolTitle", theme.bold("lsp_diagnostics ")) +
                theme.fg("muted", args.filePath);
            if (args.severity !== undefined && args.severity !== "all") {
                text += ` ${theme.fg("dim", `(${args.severity})`)}`;
            }
            return new Text(text, 0, 0);
        },

        renderResult(result) {
            const first = result.content[0];
            return new Text(
                first !== undefined && first.type === "text" ? first.text : "",
                0,
                0,
            );
        },
    };
    return tool;
}

async function collectDiagnostics(
    manager: LspManager,
    catalog: readonly ResolvedServer[],
    cwd: string,
    absPath: string,
    severity: SeverityFilter,
    filePath: string,
    options: LspDiagnosticsToolOptions,
): Promise<AgentToolResult<LspDiagnosticsDetails>> {
    const isDirectory = statSync(absPath).isDirectory();

    let files: string[];
    let skippedBeyondCap = 0;
    if (isDirectory) {
        const walk = walkDirectory(absPath, catalogExtensions(catalog));
        files = walk.files;
        skippedBeyondCap = walk.skippedBeyondCap;
    } else {
        files = [absPath];
    }

    const waitMs = options.diagnosticsWaitMs ?? DIAGNOSTICS_WAIT_MS;
    const deadline =
        Date.now() + (options.totalWaitMs ?? DIAGNOSTICS_TOTAL_WAIT_MS);

    const results: FileDiagnostics[] = [];
    for (const file of files) {
        try {
            const server = resolveServerForFile(catalog, file);
            if (server === undefined) throw new LspNoServerError(file);
            const client = await manager.getClientForFile(file);
            const { uri } = syncDocument(client, file, server);
            // Already-published diagnostics (unchanged file) resolve
            // immediately; the budget only bounds a late publisher.
            const budget = Math.max(0, Math.min(waitMs, deadline - Date.now()));
            let published: readonly LspDiagnostic[];
            try {
                published = await client.waitForDiagnostics(uri, budget);
            } catch (error) {
                // A diagnostics timeout is expected on a cold server:
                // surface the retry hint instead of the raw timeout.
                if (error instanceof LspTimeoutError)
                    throw new Error(waitTimeoutMessage());
                throw error;
            }
            results.push({
                file,
                diagnostics: applySeverityFilter(published, severity),
            });
        } catch (error) {
            // Per-file errors do not sink a directory call; a lone file
            // call surfaces its error directly below.
            results.push({
                file,
                diagnostics: [],
                error: errorMessage(error),
            });
        }
    }

    const allErrored =
        results.length > 0 &&
        results.every((result) => result.error !== undefined);
    if (allErrored) {
        const firstError = results.find((result) => result.error !== undefined);
        return failure(filePath, files.length, new Error(firstError?.error));
    }

    const shown = results.flatMap((result) => result.diagnostics);
    const errorCount = shown.filter(
        (diagnostic) => severityOf(diagnostic) === 1,
    ).length;
    const warningCount = shown.filter(
        (diagnostic) => severityOf(diagnostic) === 2,
    ).length;

    const hasContent =
        shown.length > 0 ||
        results.some((result) => result.error !== undefined);
    if (!hasContent) {
        return {
            content: [{ type: "text", text: "No diagnostics" }],
            details: {
                filePath,
                fileCount: files.length,
                errorCount: 0,
                warningCount: 0,
                skippedBeyondCap,
            },
        };
    }

    const lines: string[] = [
        `E:${errorCount} W:${warningCount} • ${files.length} file(s)`,
    ];
    const showPaths = files.length > 1;
    for (const result of results) {
        if (result.error !== undefined) {
            if (showPaths) lines.push(displayPath(cwd, result.file));
            lines.push(`Error: ${result.error}`);
            continue;
        }
        if (result.diagnostics.length === 0) continue;
        if (showPaths) lines.push(displayPath(cwd, result.file));
        for (const diagnostic of result.diagnostics) {
            const position = `${diagnostic.range.start.line + 1}:${diagnostic.range.start.character}`;
            lines.push(
                `${letterFor(severityOf(diagnostic))} ${position}  ${diagnostic.message}`,
            );
        }
    }
    if (skippedBeyondCap > 0) {
        lines.push(
            `${skippedBeyondCap} file(s) skipped: beyond the ${MAX_WALK_FILES}-file cap.`,
        );
    }

    return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
            filePath,
            fileCount: files.length,
            errorCount,
            warningCount,
            skippedBeyondCap,
        },
    };
}

/** Message shown when a file's diagnostics do not arrive in budget. */
function waitTimeoutMessage(): string {
    return (
        "No diagnostics arrived within the wait budget — the language " +
        "server is probably still loading its project. Call lsp_diagnostics " +
        "again: a warm server answers immediately."
    );
}

function applySeverityFilter(
    diagnostics: readonly LspDiagnostic[],
    severity: SeverityFilter,
): LspDiagnostic[] {
    if (severity === "all") return [...diagnostics];
    const wanted = SEVERITY_NUMBER[severity];
    return diagnostics.filter(
        (diagnostic) => severityOf(diagnostic) === wanted,
    );
}

function catalogExtensions(catalog: readonly ResolvedServer[]): string[] {
    const extensions = new Set<string>();
    for (const server of catalog) {
        for (const extension of server.extensions) {
            extensions.add(extension.toLowerCase());
        }
    }
    return [...extensions];
}

function displayPath(cwd: string, file: string): string {
    const rel = relative(cwd, file);
    return rel.startsWith("..") ? file : rel;
}

function failure(
    filePath: string,
    fileCount: number,
    error: unknown,
): AgentToolResult<LspDiagnosticsDetails> {
    const message = errorMessage(error);
    return {
        content: [{ type: "text", text: message }],
        details: {
            filePath,
            fileCount,
            errorCount: 0,
            warningCount: 0,
            skippedBeyondCap: 0,
            error: message,
        },
        isError: true,
    };
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// lsp_find_references
// ---------------------------------------------------------------------------

/**
 * The `lsp_find_references` tool: every usage of the symbol at a
 * position, workspace-wide. Read-only; never throws out of `execute`;
 * the request is bounded by the client's request timeout.
 */

export interface LspReferencesDetails {
    /** The path as the caller gave it. */
    readonly filePath: string;
    /** 1-based line as the caller gave it. */
    readonly line: number;
    /** 0-based column as the caller gave it. */
    readonly character: number;
    /** Whether the declaration itself was included. */
    readonly includeDeclaration: boolean;
    /** References returned by the server. */
    readonly referenceCount: number;
    /** Set when the call failed as a whole (missing server, spawn error). */
    readonly error?: string;
}

export type LspReferencesTool = ToolDefinition<
    typeof ReferencesParams,
    LspReferencesDetails
>;

/** Registers `lsp_find_references` on the session's extension API. */
export function registerLspFindReferencesTool(
    pi: ExtensionAPI,
    manager: LspManager,
    catalog: readonly ResolvedServer[],
): void {
    pi.registerTool(lspFindReferencesTool(manager, catalog));
}

/** The tool definition; exported for direct use in tests. */
export function lspFindReferencesTool(
    manager: LspManager,
    catalog: readonly ResolvedServer[],
): LspReferencesTool {
    const tool: LspReferencesTool = {
        name: "lsp_find_references",
        label: "LSP find references",
        description:
            "Find all references (usages) of the symbol at a position in a " +
            "file, workspace-wide. Use it instead of grep when you need " +
            "real cross-file usages. The line is 1-based and the character " +
            "0-based, matching editor display. The path is resolved against " +
            "the current working directory.",
        parameters: ReferencesParams,

        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const includeDeclaration = params.includeDeclaration ?? true;
            try {
                const absPath = resolve(ctx.cwd, params.filePath);
                const server = resolveServerForFile(catalog, absPath);
                if (server === undefined) throw new LspNoServerError(absPath);
                const client = await manager.getClientForFile(absPath);
                const { uri } = syncDocument(client, absPath, server);
                // Boundary: the tool input line is 1-based, the LSP wire
                // position is 0-based. This is the only conversion site.
                const locations = await client.request<LspLocation[] | null>(
                    "textDocument/references",
                    {
                        textDocument: { uri },
                        position: {
                            line: params.line - 1,
                            character: params.character,
                        },
                        context: { includeDeclaration },
                    },
                );
                return referencesResult(
                    ctx.cwd,
                    params,
                    includeDeclaration,
                    locations ?? [],
                );
            } catch (error) {
                return referencesFailure(params, includeDeclaration, error);
            }
        },

        renderCall(args, theme) {
            return new Text(
                theme.fg("toolTitle", theme.bold("lsp_find_references ")) +
                    theme.fg(
                        "muted",
                        `${args.filePath}:${args.line}:${args.character}`,
                    ),
                0,
                0,
            );
        },

        renderResult(result) {
            const first = result.content[0];
            return new Text(
                first !== undefined && first.type === "text" ? first.text : "",
                0,
                0,
            );
        },
    };
    return tool;
}

function referencesResult(
    cwd: string,
    params: ReferencesArgs,
    includeDeclaration: boolean,
    locations: readonly LspLocation[],
): AgentToolResult<LspReferencesDetails> {
    const details: LspReferencesDetails = {
        filePath: params.filePath,
        line: params.line,
        character: params.character,
        includeDeclaration,
        referenceCount: locations.length,
    };
    if (locations.length === 0) {
        return {
            content: [{ type: "text", text: "No references found" }],
            details,
        };
    }
    const lines = locations.map((location) => ({
        path: pathOfUri(cwd, location.uri),
        // LSP result positions are 0-based; display is 1-based like the
        // tool input, the character stays 0-based.
        line: location.range.start.line + 1,
        character: location.range.start.character,
    }));
    // Sorted by file, then position: same-file references group together.
    lines.sort((a, b) => {
        if (a.path !== b.path) return a.path < b.path ? -1 : 1;
        if (a.line !== b.line) return a.line - b.line;
        return a.character - b.character;
    });
    const body = lines.map(
        (entry) => `${entry.path}:${entry.line}:${entry.character}`,
    );
    return {
        content: [
            {
                type: "text",
                text: [`${lines.length} reference(s)`, ...body].join("\n"),
            },
        ],
        details,
    };
}

function referencesFailure(
    params: ReferencesArgs,
    includeDeclaration: boolean,
    error: unknown,
): AgentToolResult<LspReferencesDetails> {
    const message = errorMessage(error);
    return {
        content: [{ type: "text", text: message }],
        details: {
            filePath: params.filePath,
            line: params.line,
            character: params.character,
            includeDeclaration,
            referenceCount: 0,
            error: message,
        },
        isError: true,
    };
}

/**
 * Display path for a location uri: file uris become paths relative to the
 * tool's base directory; anything else is shown as-is.
 */
function pathOfUri(cwd: string, uri: string): string {
    let file: string;
    try {
        file = fileURLToPath(uri);
    } catch {
        file = uri;
    }
    return displayPath(cwd, file);
}

// ---------------------------------------------------------------------------
// lsp_symbols
// ---------------------------------------------------------------------------

/**
 * The `lsp_symbols` tool: a document's outline, or a workspace-wide
 * symbol search by query. Read-only; never throws out of `execute`; the
 * request is bounded by the client's request timeout.
 */

/** Default cap on rendered symbols; overridable per call via `limit`. */
const DEFAULT_SYMBOL_LIMIT = 200;

/**
 * Short labels for the LSP SymbolKind numbers. The numbers are fixed by
 * the LSP specification (1 = File, 2 = Module, … 26 = TypeParameter);
 * only kinds that commonly appear in code outlines get a dedicated
 * label. Everything else renders as "Sym".
 */
const SYMBOL_KIND_LABELS: Readonly<Record<number, string>> = {
    5: "Class",
    6: "Method",
    7: "Property",
    8: "Field",
    9: "Ctor",
    10: "Enum",
    11: "Interface",
    12: "Function",
    13: "Variable",
    14: "Constant",
    22: "EnumMember",
    23: "Struct",
    26: "TypeParam",
};

function symbolLabel(kind: number): string {
    return SYMBOL_KIND_LABELS[kind] ?? "Sym";
}

export interface LspSymbolsDetails {
    /** The path as the caller gave it. */
    readonly filePath: string;
    /** Scope of the call. */
    readonly scope: SymbolsArgs["scope"];
    /** Symbols returned by the server (before the limit). */
    readonly symbolCount: number;
    /** Whether the rendered output was capped by `limit`. */
    readonly truncated: boolean;
    /** Set when the call failed as a whole (missing server, bad params). */
    readonly error?: string;
}

export type LspSymbolsTool = ToolDefinition<
    typeof SymbolsParams,
    LspSymbolsDetails
>;

/** Registers `lsp_symbols` on the session's extension API. */
export function registerLspSymbolsTool(
    pi: ExtensionAPI,
    manager: LspManager,
    catalog: readonly ResolvedServer[],
): void {
    pi.registerTool(lspSymbolsTool(manager, catalog));
}

/** The tool definition; exported for direct use in tests. */
export function lspSymbolsTool(
    manager: LspManager,
    catalog: readonly ResolvedServer[],
): LspSymbolsTool {
    const tool: LspSymbolsTool = {
        name: "lsp_symbols",
        label: "LSP symbols",
        description:
            "List the symbols of a file (document outline), or search " +
            "symbols across the workspace by name. Use it for a quick " +
            "structural overview of a file or to locate where a symbol is " +
            "defined. Workspace scope requires a query. The path is " +
            "resolved against the current working directory.",
        parameters: SymbolsParams,

        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const limit = params.limit ?? DEFAULT_SYMBOL_LIMIT;
            if (params.scope === "workspace" && (params.query ?? "") === "") {
                return symbolsFailure(
                    params,
                    0,
                    false,
                    new Error(
                        'workspace scope requires a "query" — pass a symbol ' +
                            "name (or part of one) to search for.",
                    ),
                );
            }
            try {
                const absPath = resolve(ctx.cwd, params.filePath);
                const server = resolveServerForFile(catalog, absPath);
                if (server === undefined) throw new LspNoServerError(absPath);
                const client = await manager.getClientForFile(absPath);
                const { uri } = syncDocument(client, absPath, server);
                const response =
                    params.scope === "document"
                        ? await client.request<unknown>(
                              "textDocument/documentSymbol",
                              { textDocument: { uri } },
                          )
                        : await client.request<unknown>("workspace/symbol", {
                              query: params.query,
                          });
                return symbolsResult(ctx.cwd, params, limit, response);
            } catch (error) {
                return symbolsFailure(params, 0, false, error);
            }
        },

        renderCall(args, theme) {
            let text =
                theme.fg("toolTitle", theme.bold("lsp_symbols ")) +
                theme.fg("muted", `${args.scope} ${args.filePath}`);
            if (args.scope === "workspace" && args.query !== undefined) {
                text += theme.fg("dim", ` ${args.query}`);
            }
            return new Text(text, 0, 0);
        },

        renderResult(result) {
            const first = result.content[0];
            return new Text(
                first !== undefined && first.type === "text" ? first.text : "",
                0,
                0,
            );
        },
    };
    return tool;
}

/** One rendered outline line: a symbol at a nesting depth. */
interface OutlineEntry {
    readonly name: string;
    readonly label: string;
    readonly depth: number;
}

function isDocumentSymbolArray(value: unknown): value is LspDocumentSymbol[] {
    return (
        Array.isArray(value) &&
        value.every(
            (item) =>
                typeof item === "object" &&
                item !== null &&
                "selectionRange" in item,
        )
    );
}

function isSymbolInformationArray(
    value: unknown,
): value is LspSymbolInformation[] {
    return (
        Array.isArray(value) &&
        value.every(
            (item) =>
                typeof item === "object" && item !== null && "location" in item,
        )
    );
}

function flattenDocumentSymbols(
    symbols: readonly LspDocumentSymbol[],
    depth: number,
    out: OutlineEntry[],
): void {
    for (const symbol of symbols) {
        out.push({
            name: symbol.name,
            label: symbolLabel(symbol.kind),
            depth,
        });
        // Lenient servers may omit `children`; treat that as none.
        const children = Array.isArray(symbol.children) ? symbol.children : [];
        flattenDocumentSymbols(children, depth + 1, out);
    }
}

function symbolsResult(
    cwd: string,
    params: SymbolsArgs,
    limit: number,
    response: unknown,
): AgentToolResult<LspSymbolsDetails> {
    const lines: string[] = [];
    let total: number;

    if (params.scope === "document") {
        const outline: OutlineEntry[] = [];
        // Servers answer documentSymbol with DocumentSymbol[] (hierarchical)
        // or, older ones, SymbolInformation[] (flat). Both render here.
        if (isDocumentSymbolArray(response)) {
            flattenDocumentSymbols(response, 0, outline);
        } else if (isSymbolInformationArray(response)) {
            for (const info of response) {
                outline.push({
                    name: info.name,
                    label: symbolLabel(info.kind),
                    depth: 0,
                });
            }
        }
        total = outline.length;
        if (total === 0) {
            return {
                content: [{ type: "text", text: "No symbols found" }],
                details: symbolsDetails(params, 0, false),
            };
        }
        lines.push(`${total} symbol(s)`);
        for (const entry of outline.slice(0, limit)) {
            lines.push(
                `${"  ".repeat(entry.depth)}${entry.label} ${entry.name}`,
            );
        }
    } else {
        const matches = isSymbolInformationArray(response) ? response : [];
        total = matches.length;
        const query = params.query ?? "";
        if (total === 0) {
            return {
                content: [
                    { type: "text", text: `No symbols matching "${query}"` },
                ],
                details: symbolsDetails(params, 0, false),
            };
        }
        lines.push(`${total} symbol(s) matching "${query}"`);
        for (const info of matches.slice(0, limit)) {
            const path = pathOfUri(cwd, info.location.uri);
            const line = info.location.range.start.line + 1;
            lines.push(
                `${symbolLabel(info.kind)} ${info.name}  ${path}:${line}`,
            );
        }
    }

    const truncated = total > limit;
    if (truncated) {
        lines.push(
            `(+${total - limit} more not shown — raise "limit" to see them)`,
        );
    }
    return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: symbolsDetails(params, total, truncated),
    };
}

function symbolsDetails(
    params: SymbolsArgs,
    symbolCount: number,
    truncated: boolean,
): LspSymbolsDetails {
    return {
        filePath: params.filePath,
        scope: params.scope,
        symbolCount,
        truncated,
    };
}

function symbolsFailure(
    params: SymbolsArgs,
    symbolCount: number,
    truncated: boolean,
    error: unknown,
): AgentToolResult<LspSymbolsDetails> {
    const message = errorMessage(error);
    return {
        content: [{ type: "text", text: message }],
        details: {
            ...symbolsDetails(params, symbolCount, truncated),
            error: message,
        },
        isError: true,
    };
}
