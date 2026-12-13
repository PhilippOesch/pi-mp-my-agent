import { describe, expect, it } from "vitest";
import { cometIndicator } from "./comet.ts";

const RESET = "\x1b[0m";
// eslint-disable-next-line no-control-regex -- matching the ESC control char is the point
const COLOR_SGR = /\x1b\[38;2;(\d+);(\d+);(\d+)m/g;
// eslint-disable-next-line no-control-regex -- matching the ESC control char is the point
const ANY_SGR = /\x1b\[[0-9;?]*[A-Za-z]/g;

interface DecodedFrame {
    cells: string[];
    rgb: string;
    colorCount: number;
}

/** One frame as the terminal sees it: visible cells plus its single fg color. */
function decodeFrame(frame: string): DecodedFrame {
    const colors = [...frame.matchAll(COLOR_SGR)];
    const first = colors[0]!;
    return {
        cells: frame.replace(ANY_SGR, "").split(""),
        rgb: `${first[1]};${first[2]};${first[3]}`,
        colorCount: colors.length,
    };
}

/** Column positions of the comet's lit cells in one frame. */
function litColumns(decoded: DecodedFrame): number[] {
    return decoded.cells
        .map((cell, x) => (cell === " " ? -1 : x))
        .filter((x) => x >= 0);
}

describe("cometIndicator", () => {
    it("returns a working-indicator payload: frames and a positive interval", () => {
        const { frames, intervalMs } = cometIndicator();
        expect(frames.length).toBeGreaterThan(0);
        expect(intervalMs).toBeGreaterThan(0);
    });

    it("is pure: two calls produce identical frames", () => {
        const a = cometIndicator();
        const b = cometIndicator();
        expect(b.frames).toEqual(a.frames);
        expect(b.intervalMs).toBe(a.intervalMs);
    });

    it("emits exactly one travel period of frames", () => {
        const { frames } = cometIndicator();
        const width = decodeFrame(frames[0]!).cells.length;
        expect(frames.length).toBe(2 * (width - 1));
    });

    it("renders every frame at one width, in one color, ending in a reset", () => {
        const { frames } = cometIndicator();
        const width = decodeFrame(frames[0]!).cells.length;
        for (const frame of frames) {
            const decoded = decodeFrame(frame);
            expect(decoded.cells.length).toBe(width);
            expect(decoded.colorCount).toBe(1);
            expect(frame.endsWith(RESET)).toBe(true);
        }
    });

    it("never freezes: consecutive frames always differ, cyclically", () => {
        const { frames } = cometIndicator();
        const cells = frames.map((frame) => decodeFrame(frame).cells.join(""));
        for (let i = 0; i < cells.length; i++) {
            expect(cells[i]).not.toBe(cells[(i + 1) % cells.length]);
        }
    });

    it("never jumps: every lit cell sits within one column of the previous mass", () => {
        const { frames } = cometIndicator();
        const mass = frames.map((frame) => litColumns(decodeFrame(frame)));
        for (let i = 0; i < mass.length; i++) {
            const previous = new Set(
                mass[(i + mass.length - 1) % mass.length]!,
            );
            for (const x of mass[i]!) {
                const near = [x - 1, x, x + 1].some((column) =>
                    previous.has(column),
                );
                expect(near).toBe(true);
            }
        }
    });

    it("keeps one head glyph visible in every frame", () => {
        const { frames } = cometIndicator();
        const decoded = frames.map(decodeFrame);
        const candidates = decoded[0]!.cells.filter(
            (glyph) =>
                glyph !== " " &&
                decoded.every(
                    (d) => d.cells.filter((c) => c === glyph).length === 1,
                ),
        );
        expect(candidates.length).toBeGreaterThan(0);
    });

    it("moves the head one cell per frame, reflecting at both walls", () => {
        const { frames } = cometIndicator();
        const decoded = frames.map(decodeFrame);
        const width = decoded[0]!.cells.length;
        const heads = decoded[0]!.cells.filter(
            (glyph) =>
                glyph !== " " &&
                decoded.every(
                    (d) => d.cells.filter((c) => c === glyph).length === 1,
                ) &&
                decoded.every(
                    (_, i) =>
                        Math.abs(
                            decoded[i]!.cells.indexOf(glyph) -
                                decoded[
                                    (i + 1) % decoded.length
                                ]!.cells.indexOf(glyph),
                        ) === 1,
                ),
        );
        expect(heads.length).toBeGreaterThan(0);
        for (const glyph of heads) {
            const positions = decoded.map((d) => d.cells.indexOf(glyph));
            expect(Math.min(...positions)).toBe(0);
            expect(Math.max(...positions)).toBe(width - 1);
        }
    });

    it("cycles a rainbow of distinct colors", () => {
        const { frames } = cometIndicator();
        const colors = frames.map((frame) => decodeFrame(frame).rgb);
        const period = colors.findIndex(
            (color, i) => i > 0 && color === colors[0],
        );
        expect(period).toBeGreaterThan(0);
        const wheel = colors.slice(0, period);
        expect(new Set(wheel).size).toBe(period);
        expect(colors.length % period).toBe(0);
        for (let i = 0; i < colors.length; i++) {
            expect(colors[i]).not.toBe(colors[(i + 1) % colors.length]);
        }
    });
});
