/**
 * `/lsp` slash commands: status overview and manual install.
 *
 * Pi resolves slash commands by the first whitespace-delimited token, so
 * both user-facing commands hang off the single `/lsp` registration:
 * `/lsp status` and `/lsp install <serverId>`.
 *
 * All output goes through `ctx.ui.notify`, so the commands work in TUI
 * and headless mode alike. Install recipes run as bounded child
 * processes; entries without a recipe never execute anything.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type {
    ExtensionAPI,
    ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { isBinaryOnPath } from "./catalog.ts";
import type { LspManager } from "./manager.ts";
import type { ResolvedServer } from "./types.ts";

/** How long an install recipe may run before it is killed. */
const DEFAULT_INSTALL_TIMEOUT_MS = 120_000;

/** Captured output cap, so a chatty recipe cannot grow memory. */
const MAX_OUTPUT_CHARS = 100_000;

/** How much of the captured output a failure report shows. */
const OUTPUT_TAIL_CHARS = 1500;

// ---------------------------------------------------------------------------
// Spawn injection
// ---------------------------------------------------------------------------

/** Runs an install recipe. Injectable for tests; defaults to child_process.spawn. */
export type RecipeSpawn = (
    command: string,
    args: readonly string[],
) => ChildProcessWithoutNullStreams;

function defaultSpawnRecipe(
    command: string,
    args: readonly string[],
): ChildProcessWithoutNullStreams {
    return spawn(command, [...args]);
}

export interface LspCommandOptions {
    /** Spawn function for install recipes. Defaults to child_process.spawn. */
    spawnFn?: RecipeSpawn;
    /** Recipe run budget. Defaults to 120 s. */
    installTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Recipe execution
// ---------------------------------------------------------------------------

interface RecipeResult {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly timedOut: boolean;
    readonly output: string;
}

function runInstallRecipe(
    recipe: readonly string[],
    spawnFn: RecipeSpawn,
    timeoutMs: number,
): Promise<RecipeResult> {
    const [command, ...args] = recipe;
    return new Promise<RecipeResult>((resolve) => {
        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawnFn(command, args);
        } catch (error) {
            resolve({
                code: null,
                signal: null,
                timedOut: false,
                output: spawnFailureMessage(error),
            });
            return;
        }

        let output = "";
        let timedOut = false;
        let settled = false;
        const onOutput = (chunk: Buffer | string): void => {
            output += chunk.toString();
            if (output.length > MAX_OUTPUT_CHARS)
                output = output.slice(-MAX_OUTPUT_CHARS);
        };
        child.stdout.on("data", onOutput);
        child.stderr.on("data", onOutput);

        const finish = (result: RecipeResult): void => {
            if (settled) return;
            settled = true;
            clearTimeout(killer);
            resolve(result);
        };
        const killer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
        }, timeoutMs);
        child.once("error", (error) =>
            finish({
                code: null,
                signal: null,
                timedOut: false,
                output: output + spawnFailureMessage(error),
            }),
        );
        child.once("close", (code, signal) =>
            finish({ code, signal, timedOut, output }),
        );
    });
}

function spawnFailureMessage(error: unknown): string {
    return `\n${error instanceof Error ? error.message : String(error)}`;
}

// ---------------------------------------------------------------------------
// Message formatting
// ---------------------------------------------------------------------------

function statusLine(server: ResolvedServer, manager: LspManager): string {
    const installed = isBinaryOnPath(server.command[0]);
    const running = manager.isRunning(server.id);
    return (
        `${server.id}: ${installed ? "installed" : "not installed"}, ` +
        `${running ? "running" : "not running"} — ` +
        `${server.command.join(" ")} (${server.source})`
    );
}

function emptyCatalogMessage(): string {
    return (
        "No language servers are configured. " +
        'Add entries under "lsp.servers" in the package config to get started.'
    );
}

function usageMessage(catalog: readonly ResolvedServer[]): string {
    const ids = catalog.map((server) => server.id);
    return (
        "Usage: /lsp status or /lsp install <serverId>." +
        (ids.length === 0 ? "" : ` Known servers: ${ids.join(", ")}.`)
    );
}

function unknownServerMessage(
    serverId: string,
    catalog: readonly ResolvedServer[],
): string {
    const ids = catalog.map((server) => server.id);
    return (
        `Unknown language server "${serverId}".` +
        (ids.length === 0
            ? " No servers are configured."
            : ` Known servers: ${ids.join(", ")}.`)
    );
}

function noRecipeMessage(server: ResolvedServer): string {
    if (server.manualInstallHint !== undefined)
        return `No automatic install for "${server.id}". ${server.manualInstallHint}`;
    return (
        `No automatic install for "${server.id}"; ` +
        `install ${server.command[0]} manually and make sure it is on PATH.`
    );
}

function installFailedMessage(
    server: ResolvedServer,
    result: RecipeResult,
    timeoutMs: number,
): string {
    const recipe = server.installRecipe ?? [];
    const reason = result.timedOut
        ? `timed out after ${Math.round(timeoutMs / 1000)} s and was killed`
        : result.code !== null
          ? `exited with code ${result.code}`
          : `was terminated (${result.signal ?? "unknown signal"})`;
    const tail = result.output.trim();
    const outputReport =
        tail === ""
            ? " The command produced no output."
            : `\nOutput:\n${tailText(tail)}`;
    return `Install recipe for "${server.id}" (${recipe.join(" ")}) ${reason}.${outputReport}`;
}

function tailText(text: string): string {
    return text.length > OUTPUT_TAIL_CHARS
        ? `…${text.slice(-OUTPUT_TAIL_CHARS)}`
        : text;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

function handleStatus(
    ctx: ExtensionCommandContext,
    manager: LspManager,
    catalog: readonly ResolvedServer[],
): void {
    if (catalog.length === 0) {
        ctx.ui.notify(emptyCatalogMessage(), "info");
        return;
    }
    const lines = catalog.map((server) => statusLine(server, manager));
    ctx.ui.notify(["LSP servers:", ...lines].join("\n"), "info");
}

async function handleInstall(
    serverId: string | undefined,
    ctx: ExtensionCommandContext,
    catalog: readonly ResolvedServer[],
    spawnFn: RecipeSpawn,
    timeoutMs: number,
): Promise<void> {
    if (serverId === undefined) {
        ctx.ui.notify(usageMessage(catalog), "error");
        return;
    }
    const server = catalog.find((entry) => entry.id === serverId);
    if (server === undefined) {
        ctx.ui.notify(unknownServerMessage(serverId, catalog), "error");
        return;
    }

    // No recipe → never execute anything, only report the hint.
    if (server.installRecipe === undefined) {
        ctx.ui.notify(noRecipeMessage(server), "info");
        return;
    }

    const recipe = server.installRecipe;
    ctx.ui.notify(`Installing "${server.id}": ${recipe.join(" ")}`, "info");
    const result = await runInstallRecipe(recipe, spawnFn, timeoutMs);
    if (result.code !== 0 || result.signal !== null || result.timedOut) {
        ctx.ui.notify(installFailedMessage(server, result, timeoutMs), "error");
        return;
    }

    // Re-probe PATH so the report reflects the new state.
    if (isBinaryOnPath(server.command[0])) {
        ctx.ui.notify(
            `"${server.id}" installed: ${server.command[0]} is now on PATH.`,
            "info",
        );
    } else {
        ctx.ui.notify(
            `Install recipe for "${server.id}" succeeded, but ` +
                `${server.command[0]} is not on PATH yet. ` +
                "It may need a new shell or a manual PATH setup.",
            "warning",
        );
    }
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * Registers the `/lsp` command with its two subcommands:
 * `/lsp status` and `/lsp install <serverId>`.
 */
export function registerLspCommands(
    pi: ExtensionAPI,
    manager: LspManager,
    catalog: readonly ResolvedServer[],
    options: LspCommandOptions = {},
): void {
    const spawnFn = options.spawnFn ?? defaultSpawnRecipe;
    const timeoutMs = options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;

    pi.registerCommand("lsp", {
        description: "LSP servers: status, install <serverId>",
        getArgumentCompletions: (prefix: string): AutocompleteItem[] | null =>
            argumentCompletions(catalog, prefix),
        handler: async (args: string, ctx: ExtensionCommandContext) => {
            const tokens = args.trim().split(/\s+/).filter(Boolean);
            const sub = tokens[0];
            if (sub === "status") {
                handleStatus(ctx, manager, catalog);
                return;
            }
            if (sub === "install") {
                await handleInstall(
                    tokens[1],
                    ctx,
                    catalog,
                    spawnFn,
                    timeoutMs,
                );
                return;
            }
            ctx.ui.notify(usageMessage(catalog), "error");
        },
    });
}

function argumentCompletions(
    catalog: readonly ResolvedServer[],
    prefix: string,
): AutocompleteItem[] | null {
    const trimmed = prefix.trim();
    if (trimmed === "install" || trimmed.startsWith("install ")) {
        const items: AutocompleteItem[] = catalog.map((server) => ({
            value: `install ${server.id}`,
            label: `install ${server.id}`,
        }));
        const filtered = items.filter((item) => item.value.startsWith(trimmed));
        return filtered.length > 0 ? filtered : null;
    }
    const basics: AutocompleteItem[] = [
        { value: "status", label: "status" },
        { value: "install", label: "install <serverId>" },
    ];
    const filtered = basics.filter((item) => item.value.startsWith(trimmed));
    return filtered.length > 0 ? filtered : null;
}
