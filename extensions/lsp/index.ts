/**
 * LSP Tools Extension — entry point.
 *
 * Wires config → catalog → one LspManager per session. Nothing spawns at
 * load time: the manager lazily spawns a server on the first matching tool
 * call and keeps it alive for the session. All three tools plus the `/lsp`
 * commands (`/lsp status`, `/lsp install <id>`) register against the
 * session built by {@link createLspManager}.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../shared/config.ts";
import { resolveCatalog } from "./catalog.ts";
import { registerLspCommands } from "./commands.ts";
import { LspManager } from "./manager.ts";
import {
    registerLspDiagnosticsTool,
    registerLspFindReferencesTool,
    registerLspSymbolsTool,
} from "./tools.ts";
import type { ResolvedServer } from "./types.ts";

/** Manager plus resolved catalog for one session. */
export interface LspSession {
    readonly manager: LspManager;
    readonly catalog: ResolvedServer[];
}

/**
 * Builds the session's manager: reads the package config and resolves the
 * server catalog. Config read only — no process spawns here.
 */
export async function createLspManager(
    rootPath: string = process.cwd(),
): Promise<LspSession> {
    const config = await loadConfig();
    const catalog = resolveCatalog(config);
    return { manager: new LspManager(catalog, { rootPath }), catalog };
}

export default async function lspExtension(pi: ExtensionAPI): Promise<void> {
    const { manager, catalog } = await createLspManager();
    registerLspDiagnosticsTool(pi, manager, catalog);
    registerLspFindReferencesTool(pi, manager, catalog);
    registerLspSymbolsTool(pi, manager, catalog);
    registerLspCommands(pi, manager, catalog);

    // Fallback for abrupt process ends (crashes, kill signals). The normal
    // path is session_shutdown below, which also removes this listener so
    // /reload does not grow one listener per extension load.
    const exitFallback = (): void => manager.disposeAll();
    process.once("exit", exitFallback);

    pi.on("session_shutdown", () => {
        process.removeListener("exit", exitFallback);
        manager.disposeAll();
    });
}
