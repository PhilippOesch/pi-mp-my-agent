/**
 * Markdown Preview Extension for pi
 *
 * Registers the `preview_markdown` tool. The agent can call it with a file path,
 * and the tool opens the file in mddog (mdd) in place: pi hands its terminal to
 * mdd and resumes when mdd exits.
 *
 * Usage:
 *   Ask the agent: "Preview README.md."
 *   The agent will call preview_markdown({ path: "README.md" }).
 *
 * Requirements:
 *   - `mdd` (mddog) on PATH and a terminal with graphics support.
 *   - `/reload` in pi after changing this extension.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { previewWithMdd } from "./handoff.ts";

const OPENING_LINE = "Opening mddog...";

export default function (pi: ExtensionAPI) {
    pi.registerTool({
        name: "preview_markdown",
        label: "Preview Markdown",
        description:
            "Open a Markdown file in mddog (mdd) in the current terminal.",
        parameters: Type.Object({
            path: Type.String({
                description:
                    "Path to the Markdown file to preview. Relative paths are resolved against the current working directory.",
            }),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const inputPath = resolve(ctx.cwd, params.path);
            try {
                await readFile(inputPath, "utf-8");
            } catch (error) {
                const message =
                    error instanceof Error ? error.message : String(error);
                throw new Error(
                    `Could not read Markdown file "${inputPath}": ${message}`,
                );
            }

            if (ctx.mode !== "tui") {
                throw new Error(
                    `Markdown preview needs pi's interactive TUI. Run \`mdd "${inputPath}"\` in a terminal instead.`,
                );
            }

            const failure = await ctx.ui.custom<Error | undefined>(
                (tui, _theme, _keybindings, done) => {
                    let started = false;
                    return {
                        render: () => {
                            if (!started) {
                                started = true;
                                queueMicrotask(() => {
                                    void previewWithMdd({
                                        tui,
                                        filePath: inputPath,
                                    }).then(
                                        () => done(undefined),
                                        (error: unknown) =>
                                            done(
                                                error instanceof Error
                                                    ? error
                                                    : new Error(String(error)),
                                            ),
                                    );
                                });
                            }
                            return [OPENING_LINE];
                        },
                        invalidate: () => {},
                    };
                },
            );

            if (failure) throw failure;

            return {
                content: [
                    { type: "text", text: `Opened ${inputPath} in mddog.` },
                ],
                details: { path: inputPath },
            };
        },
    });
}
