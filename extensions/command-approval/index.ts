/**
 * Command Approval Extension
 *
 * Asks the user for confirmation before the agent runs shell commands that
 * change repository history (or any other configured command list).
 *
 * The approval list comes from the `commandApproval.commands` key in the
 * package config file (`pi-mp-my-agent.config.json` in the agent dir) and
 * defaults to the five git history-changing commands.
 *
 * Each configured entry matches case-insensitively at word boundaries; the
 * whitespace between the words of a multi-word entry is flexible. The match
 * applies anywhere in the command line, so compound (`a && git push`) and
 * multiline scripts are caught too.
 *
 * This extension contains no dialog logic itself: everything runs through
 * the shared confirmation gate (see `extensions/shared/confirmation.ts`).
 * The gate must run before the save-mode gate of the read-mode-toggle
 * extension, so its entry sits earlier in the `pi.extensions` array of
 * `package.json`.
 */

import type {
    ExtensionAPI,
    ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../shared/config.ts";
import { registerConfirmationGate } from "../shared/confirmation.ts";

const PREVIEW_LIMIT = 120;

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Builds a case-insensitive matcher for a configured command list.
 *
 * Each entry becomes a word-boundary regex; multi-word entries allow
 * flexible whitespace (`"git commit"` -> `/git\s+commit\b/i`). Regex
 * metacharacters in entries are escaped so a config entry like `"git*"`
 * cannot break (or widen) matching.
 */
export function buildCommandMatcher(
    commands: readonly string[],
): (command: string) => boolean {
    const patterns = commands
        .map((entry) => {
            const tokens = entry.trim().split(/\s+/).filter(Boolean);
            if (tokens.length === 0) return undefined;
            const source =
                tokens.map(escapeRegExp).join("\\s+") +
                // Only a word character at the end can anchor a \b boundary.
                (/[\w]$/.test(tokens[tokens.length - 1]) ? "\\b" : "");
            return new RegExp(source, "i");
        })
        .filter((pattern): pattern is RegExp => pattern !== undefined);

    return (command: string): boolean =>
        patterns.some((pattern) => pattern.test(command));
}

function buildPreview(command: string): string {
    const preview =
        command.length > PREVIEW_LIMIT
            ? `${command.slice(0, PREVIEW_LIMIT)}...`
            : command;
    return `Command:\n$ ${preview}`;
}

export default async function commandApprovalExtension(
    pi: ExtensionAPI,
): Promise<void> {
    const { commandApproval } = await loadConfig();
    const matcher = buildCommandMatcher(commandApproval.commands);

    registerConfirmationGate(pi, {
        tools: ["bash"],
        title: "Allow command?",
        match: (event: ToolCallEvent) => {
            const command = (event.input as { command?: string }).command ?? "";
            if (!matcher(command)) return undefined;
            return buildPreview(command);
        },
        headlessReason:
            "Command requires user approval but no UI is available. Report this to the main session instead of retrying.",
    });
}
