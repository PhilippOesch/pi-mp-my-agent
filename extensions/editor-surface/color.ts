/**
 * Editor Surface — surface color from the active theme.
 *
 * The input surface uses the theme's `userMessageBg`: the same background
 * pi gives user messages in the transcript, so the box blends with the
 * session's own palette instead of guessing a terminal background.
 */

import {
    colorToRgb,
    mixColors,
    rgbColor,
    type Color,
} from "@earendil-works/pi-tui";

/** The theme shape the surface colors need. */
export interface SurfaceTheme {
    colors: { userMessageBg: Color; toolPendingBg: Color };
}

/** Background SGR for the editor surface, from the theme's userMessageBg. */
export function surfaceBgSgr(theme: SurfaceTheme): string {
    const rgb = colorToRgb(theme.colors.userMessageBg);
    return `\x1b[48;2;${Math.round(rgb.r)};${Math.round(rgb.g)};${Math.round(rgb.b)}m`;
}

/**
 * Background SGR for the status row below the box: the theme's
 * toolPendingBg mixed toward black. Plain toolPendingBg can sit only a
 * few RGB points from the terminal background — invisible in practice —
 * so it is darkened enough to read clearly.
 */
export function statusBgSgr(theme: SurfaceTheme): string {
    const rgb = colorToRgb(
        mixColors(theme.colors.toolPendingBg, rgbColor(0, 0, 0), 0.4),
    );
    return `\x1b[48;2;${Math.round(rgb.r)};${Math.round(rgb.g)};${Math.round(rgb.b)}m`;
}
