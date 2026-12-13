/**
 * Editor Surface — the Comet indicator.
 *
 * The working-status animation: a comet of segments bouncing between the row
 * edges, cycling through a pastel rainbow, one step per frame. The interface
 * is the whole working-indicator payload; every tuning knob — travel width,
 * segments, spacing, speed, rainbow — lives inside this module.
 */

/** What `ctx.ui.setWorkingIndicator` needs: frames plus the frame rate. */
export interface CometIndicator {
    frames: string[];
    intervalMs: number;
}

/** Row width the comet travels across. */
const WIDTH = 10;

/** Frame rate. */
const INTERVAL_MS = 70;

const RESET = "\x1b[0m";

/** Pastel rainbow wheel (RGB), one step per frame. */
const RAINBOW: ReadonlyArray<readonly [number, number, number]> = [
    [255, 179, 186],
    [255, 223, 186],
    [255, 255, 186],
    [186, 255, 201],
    [186, 225, 255],
    [218, 186, 255],
];

/**
 * Frames for a comet of segments bouncing between the row edges,
 * cycling through the rainbow as it travels. Every segment moves one
 * cell per frame and reflects at the walls on its own: the bright head
 * reverses at contact while the tail streams in and compresses against
 * the wall, then re-expands. No frozen or jumping frames.
 */
function cometFrames(width: number): string[] {
    // Bright head first; it starts as the rightmost segment.
    const SEGMENTS = ["\u25c9", "\u25ce", "\u25cb", "\u00b7", "\u00b7"];
    // Spacing 1: the segments form one solid fading bar.
    const SPACING = 1;
    const positions = SEGMENTS.map(
        (_segment, i) => (SEGMENTS.length - 1 - i) * SPACING,
    );
    const dirs = SEGMENTS.map(() => 1);
    const frames: string[] = [];
    const period = 2 * (width - 1);
    for (let frame = 0; frame < period; frame++) {
        const cells = Array<string>(width).fill(" ");
        // Dim first, bright last: overlapping cells keep the brighter glyph.
        for (let i = SEGMENTS.length - 1; i >= 0; i--) {
            cells[positions[i]!] = SEGMENTS[i]!;
        }
        const [r, g, b] = RAINBOW[frame % RAINBOW.length]!;
        frames.push(`\x1b[38;2;${r};${g};${b}m${cells.join("")}${RESET}`);
        for (let i = 0; i < SEGMENTS.length; i++) {
            positions[i]! += dirs[i]!;
            if (positions[i]! <= 0) dirs[i]! = 1;
            else if (positions[i]! >= width - 1) dirs[i]! = -1;
        }
    }
    return frames;
}

/** The Comet indicator payload: one travel period of frames plus the rate. */
export function cometIndicator(): CometIndicator {
    return { frames: cometFrames(WIDTH), intervalMs: INTERVAL_MS };
}
