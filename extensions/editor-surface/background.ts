/**
 * Editor Surface — pure ANSI background helpers.
 *
 * Used by the SurfaceEditor (index.ts) to restyle rendered editor lines:
 * inject the background SGR, keep it alive across embedded resets, and pad
 * each line to the full terminal width. Pure string functions, no TUI state.
 */

import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";

const RESET = "\x1b[0m";
/** Matches both SGR reset forms: \x1b[0m and \x1b[m. */
// eslint-disable-next-line no-control-regex -- matching the ESC control char is the point
const RESET_RE = /\x1b\[0?m/g;

/**
 * Apply a background SGR to one rendered line and pad it to `width` columns.
 *
 * - Injects `bgSgr` at the line start (after the cursor marker, if present,
 *   so the zero-width marker stays first and unduplicated).
 * - Re-injects `bgSgr` after every embedded SGR reset so the background
 *   survives the fake cursor's reverse-video reset.
 * - Pads with spaces to the full visible width; never truncates.
 * - Ends with a reset so per-line terminal state stays clean.
 */
export function applyBackground(
    line: string,
    bgSgr: string,
    width: number,
): string {
    const text = line ?? "";
    const marker = text.startsWith(CURSOR_MARKER) ? CURSOR_MARKER : "";
    const body = marker ? text.slice(CURSOR_MARKER.length) : text;
    const styled = bgSgr + body.replace(RESET_RE, (reset) => reset + bgSgr);
    const pad = Math.max(0, width - visibleWidth(marker + styled));
    return marker + styled + " ".repeat(pad) + RESET;
}

/** One blank background row: `bgSgr` + `width` spaces + reset. */
export function backgroundRow(width: number, bgSgr: string): string {
    return bgSgr + " ".repeat(Math.max(0, width)) + RESET;
}
