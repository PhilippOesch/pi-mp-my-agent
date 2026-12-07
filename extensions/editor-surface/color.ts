/**
 * Editor Surface — surface color from the active theme.
 *
 * The input surface uses the theme's `userMessageBg`: the same background
 * pi gives user messages in the transcript, so the box blends with the
 * session's own palette instead of guessing a terminal background.
 */

import { colorToRgb, type Color } from "@earendil-works/pi-tui";

/** The theme shape the surface color needs. */
export interface SurfaceTheme {
    colors: { userMessageBg: Color };
}

/** Background SGR for the editor surface, from the theme's userMessageBg. */
export function surfaceBgSgr(theme: SurfaceTheme): string {
    const rgb = colorToRgb(theme.colors.userMessageBg);
    return `\x1b[48;2;${Math.round(rgb.r)};${Math.round(rgb.g)};${Math.round(rgb.b)}m`;
}
