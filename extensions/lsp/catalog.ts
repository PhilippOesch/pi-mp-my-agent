import { accessSync, constants } from "node:fs";
import { delimiter, extname, join } from "node:path";
import type { Config } from "../shared/config.ts";
import type {
    BuiltinServer,
    LspServerConfigEntry,
    ResolvedServer,
} from "./types.ts";

export const BUILTIN_CATALOG: readonly BuiltinServer[] = [
    {
        id: "typescript",
        displayName: "TypeScript / JavaScript",
        command: ["typescript-language-server", "--stdio"],
        extensions: [
            ".ts",
            ".tsx",
            ".mts",
            ".cts",
            ".js",
            ".jsx",
            ".mjs",
            ".cjs",
        ],
        installRecipe: [
            "npm",
            "install",
            "-g",
            "typescript",
            "typescript-language-server",
        ],
    },
];

/**
 * Merges builtin servers with the `lsp.servers` config section.
 *
 * Rules: a config entry with a builtin id overrides builtin fields per key
 * (config wins, builtin fields remain as defaults); unknown ids add new
 * servers and must provide `command` and `extensions` (invalid entries are
 * dropped with a warning); `disabled: true` removes the entry entirely.
 */
export function resolveCatalog(config: Pick<Config, "lsp">): ResolvedServer[] {
    const servers = config.lsp.servers;
    const resolved: ResolvedServer[] = [];
    const mergedIds = new Set<string>();

    for (const builtin of BUILTIN_CATALOG) {
        const entry = servers[builtin.id];
        if (entry?.disabled) continue;
        resolved.push(mergeBuiltin(builtin, entry));
        if (entry !== undefined) mergedIds.add(builtin.id);
    }

    for (const [id, entry] of Object.entries(servers)) {
        if (mergedIds.has(id) || entry.disabled) continue;
        if (
            !isNonEmptyArray(entry.command) ||
            !isNonEmptyArray(entry.extensions)
        ) {
            console.warn(
                `[lsp] ignoring config server "${id}": new servers need a non-empty "command" and "extensions".`,
            );
            continue;
        }
        resolved.push({
            id,
            source: "config",
            command: entry.command,
            extensions: entry.extensions,
            ...(entry.manualInstallHint !== undefined
                ? { manualInstallHint: entry.manualInstallHint }
                : {}),
            ...(entry.requestTimeoutMs !== undefined
                ? { requestTimeoutMs: entry.requestTimeoutMs }
                : {}),
            ...(entry.initTimeoutMs !== undefined
                ? { initTimeoutMs: entry.initTimeoutMs }
                : {}),
        });
    }

    return resolved;
}

function mergeBuiltin(
    builtin: BuiltinServer,
    entry: LspServerConfigEntry | undefined,
): ResolvedServer {
    const source = entry === undefined ? "builtin" : "config";
    if (entry === undefined) {
        return {
            id: builtin.id,
            displayName: builtin.displayName,
            command: builtin.command,
            extensions: builtin.extensions,
            ...(builtin.installRecipe !== undefined
                ? { installRecipe: builtin.installRecipe }
                : {}),
            source,
        };
    }
    return {
        id: builtin.id,
        displayName: builtin.displayName,
        command: entry.command ?? builtin.command,
        extensions: entry.extensions ?? builtin.extensions,
        ...(builtin.installRecipe !== undefined
            ? { installRecipe: builtin.installRecipe }
            : {}),
        ...(entry.manualInstallHint !== undefined
            ? { manualInstallHint: entry.manualInstallHint }
            : {}),
        ...(entry.requestTimeoutMs !== undefined
            ? { requestTimeoutMs: entry.requestTimeoutMs }
            : {}),
        ...(entry.initTimeoutMs !== undefined
            ? { initTimeoutMs: entry.initTimeoutMs }
            : {}),
        source,
    };
}

function isNonEmptyArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.length > 0;
}

/**
 * Finds the server whose extensions match the file's extension
 * (case-insensitive). Config-source entries win over builtin ones when
 * several match; returns undefined when nothing matches.
 */
export function resolveServerForFile(
    catalog: readonly ResolvedServer[],
    filePath: string,
): ResolvedServer | undefined {
    const extension = extname(filePath).toLowerCase();
    if (extension === "") return undefined;

    let match: ResolvedServer | undefined;
    for (const server of catalog) {
        if (!server.extensions.some((ext) => ext.toLowerCase() === extension))
            continue;
        if (
            match === undefined ||
            (match.source === "builtin" && server.source === "config")
        ) {
            match = server;
        }
    }
    return match;
}

/**
 * Checks whether `binaryName` (the first element of a server command) is
 * executable, by scanning the directories in `pathEnv` (defaults to
 * `process.env.PATH`). POSIX only. A name containing a path separator is
 * checked directly. No child process is spawned.
 */
export function isBinaryOnPath(binaryName: string, pathEnv?: string): boolean {
    const pathValue = pathEnv ?? process.env.PATH;
    if (pathValue === undefined) return false;
    if (binaryName.includes("/")) return canExecute(binaryName);
    for (const dir of pathValue.split(delimiter)) {
        if (dir === "") continue;
        if (canExecute(join(dir, binaryName))) return true;
    }
    return false;
}

function canExecute(candidate: string): boolean {
    try {
        accessSync(candidate, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}
