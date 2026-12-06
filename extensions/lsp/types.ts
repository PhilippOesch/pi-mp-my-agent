import { Type, type Static } from "typebox";
import { LspServerConfigEntrySchema } from "../shared/config.ts";

// Mirrors the `lsp.servers` entry schema from the shared package config.
// Re-exported so the catalog layer has one source of truth for the shape.
export { LspServerConfigEntrySchema };
export type LspServerConfigEntry = Static<typeof LspServerConfigEntrySchema>;

export const BuiltinServerSchema = Type.Object(
    {
        id: Type.String(),
        displayName: Type.String(),
        command: Type.Array(Type.String()),
        extensions: Type.Array(Type.String()),
        installRecipe: Type.Optional(Type.Array(Type.String())),
    },
    { additionalProperties: false },
);
export type BuiltinServer = Static<typeof BuiltinServerSchema>;

export const ResolvedServerSchema = Type.Object(
    {
        id: Type.String(),
        displayName: Type.Optional(Type.String()),
        command: Type.Array(Type.String()),
        extensions: Type.Array(Type.String()),
        installRecipe: Type.Optional(Type.Array(Type.String())),
        manualInstallHint: Type.Optional(Type.String()),
        requestTimeoutMs: Type.Optional(Type.Integer({ exclusiveMinimum: 0 })),
        initTimeoutMs: Type.Optional(Type.Integer({ exclusiveMinimum: 0 })),
        source: Type.Union([Type.Literal("builtin"), Type.Literal("config")]),
    },
    { additionalProperties: false },
);
export type ResolvedServer = Static<typeof ResolvedServerSchema>;
export type ServerSource = ResolvedServer["source"];

// ---------------------------------------------------------------------------
// Tool parameters
// ---------------------------------------------------------------------------

/** Parameters of the `lsp_diagnostics` tool. */
export const DiagnosticsParams = Type.Object({
    filePath: Type.String({ description: "File or directory path." }),
    severity: Type.Optional(
        Type.Union([
            Type.Literal("error"),
            Type.Literal("warning"),
            Type.Literal("information"),
            Type.Literal("hint"),
            Type.Literal("all"),
        ]),
    ),
});
export type DiagnosticsArgs = Static<typeof DiagnosticsParams>;

/** Parameters of the `lsp_find_references` tool. */
export const ReferencesParams = Type.Object({
    filePath: Type.String({
        description: "Path of the file containing the symbol.",
    }),
    line: Type.Integer({
        minimum: 1,
        description:
            "Line of the symbol position, 1-based as shown in editors.",
    }),
    character: Type.Integer({
        minimum: 0,
        description: "Column of the symbol position, 0-based.",
    }),
    includeDeclaration: Type.Optional(
        Type.Boolean({
            description:
                "Include the symbol's declaration itself. Default true.",
        }),
    ),
});
export type ReferencesArgs = Static<typeof ReferencesParams>;

/** Parameters of the `lsp_symbols` tool. */
export const SymbolsParams = Type.Object({
    filePath: Type.String({
        description:
            "Path of the context file. Document scope outlines this file.",
    }),
    scope: Type.Union([Type.Literal("document"), Type.Literal("workspace")], {
        description:
            '"document" outlines the file; "workspace" searches by query.',
    }),
    query: Type.Optional(
        Type.String({
            description:
                "Symbol name to search for. Required for workspace scope.",
        }),
    ),
    limit: Type.Optional(
        Type.Integer({
            minimum: 1,
            description: "Maximum number of symbols returned. Default 200.",
        }),
    ),
});
export type SymbolsArgs = Static<typeof SymbolsParams>;
