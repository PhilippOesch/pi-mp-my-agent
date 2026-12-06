import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { LspClient } from "./client.ts";
import type { ResolvedServer } from "./types.ts";

/**
 * Document syncing for tool calls: reads a file from disk and makes the
 * server see exactly that content (didOpen the first time, didChange full
 * text when the disk content moved on), plus the directory walker the
 * diagnostics tool uses for directory calls.
 */

/** Extension → languageId for the builtin TypeScript/JavaScript server. */
const LANGUAGE_IDS: Readonly<Record<string, string>> = {
    ".ts": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    ".tsx": "typescriptreact",
    ".js": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".jsx": "javascriptreact",
};

/**
 * LSP languageId for a file. Known extensions map to their standard id;
 * anything else falls back to the extension without the dot ("roc" for
 * ".roc"); extensionless files fall back to the server id.
 */
export function languageIdForFile(
    filePath: string,
    server: ResolvedServer,
): string {
    const extension = extname(filePath).toLowerCase();
    const mapped = LANGUAGE_IDS[extension];
    if (mapped !== undefined) return mapped;
    const fromExtension = extension.slice(1);
    return fromExtension !== "" ? fromExtension : server.id;
}

/** Text last sent to a client per document uri. Weak: dead clients go. */
const sentTexts = new WeakMap<LspClient, Map<string, string>>();

export interface SyncedDocument {
    /** The document uri the client now has open with current content. */
    readonly uri: string;
}

/**
 * Reads `absFilePath` from disk and ensures the client has that exact text
 * open: didOpen the first time the client sees the document, didChange
 * (full text) when the disk content differs from what was last sent.
 * Identical re-sends are skipped — the server's view is already current.
 */
export function syncDocument(
    client: LspClient,
    absFilePath: string,
    server: ResolvedServer,
): SyncedDocument {
    const text = readFileSync(absFilePath, "utf8");
    const uri = pathToFileURL(absFilePath).href;

    let texts = sentTexts.get(client);
    if (texts === undefined) {
        texts = new Map<string, string>();
        sentTexts.set(client, texts);
    }

    const lastSent = texts.get(uri);
    if (lastSent === undefined) {
        client.openDocument(uri, languageIdForFile(absFilePath, server), text);
    } else if (lastSent !== text) {
        client.changeDocument(uri, text);
    }
    texts.set(uri, text);
    return { uri };
}

// ---------------------------------------------------------------------------
// Directory walker
// ---------------------------------------------------------------------------

/** Never walk more than this many files in one tool call. */
export const MAX_WALK_FILES = 200;

const SKIPPED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
    "node_modules",
    ".git",
]);

function isSkippedDirectory(name: string): boolean {
    return SKIPPED_DIRECTORY_NAMES.has(name) || name.startsWith(".");
}

export interface DirectoryWalk {
    /** Matching files, in deterministic (name-sorted) walk order. */
    readonly files: string[];
    /** Matching files not returned because of the cap. */
    readonly skippedBeyondCap: number;
}

/**
 * All files under `directory` whose extension matches (case-insensitive),
 * skipping `node_modules`, `.git`, and hidden directories. Capped at
 * {@link MAX_WALK_FILES} files; matching files beyond the cap are counted,
 * not returned. Symlinks are never followed.
 */
export function walkDirectory(
    directory: string,
    extensions: readonly string[],
): DirectoryWalk {
    const wanted = new Set(
        extensions.map((extension) => extension.toLowerCase()),
    );
    const files: string[] = [];
    let skippedBeyondCap = 0;

    const visit = (current: string): void => {
        let entries: Dirent[];
        try {
            entries = readdirSync(current, { withFileTypes: true });
        } catch {
            return; // Unreadable directory: skip it, do not fail the walk.
        }
        entries.sort((a, b) =>
            a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
        for (const entry of entries) {
            const full = join(current, entry.name);
            if (entry.isDirectory()) {
                if (isSkippedDirectory(entry.name)) continue;
                visit(full);
            } else if (entry.isFile()) {
                if (!wanted.has(extname(entry.name).toLowerCase())) continue;
                if (files.length >= MAX_WALK_FILES) {
                    skippedBeyondCap++;
                    continue;
                }
                files.push(full);
            }
        }
    };

    visit(directory);
    return { files, skippedBeyondCap };
}
