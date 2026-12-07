import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { applyBackground, backgroundRow } from "./background.ts";

const BG = "\x1b[48;2;40;44;52m";
const RESET = "\x1b[0m";

describe("applyBackground", () => {
    it("injects the bg SGR at line start and pads to the full width", () => {
        expect(applyBackground("ab", BG, 5)).toBe(`${BG}ab   ${RESET}`);
    });

    it("pads an empty line to a full background row", () => {
        expect(applyBackground("", BG, 4)).toBe(`${BG}    ${RESET}`);
    });

    it("re-injects the bg SGR after an embedded reset", () => {
        expect(applyBackground("a\x1b[0mb", BG, 5)).toBe(
            `${BG}a${RESET}${BG}b   ${RESET}`,
        );
    });

    it("treats the short reset form \\x1b[m as a reset", () => {
        expect(applyBackground("a\x1b[mb", BG, 5)).toBe(
            `${BG}a\x1b[m${BG}b   ${RESET}`,
        );
    });

    it("keeps the cursor marker first and unduplicated", () => {
        const result = applyBackground(`${CURSOR_MARKER}ab`, BG, 5);
        expect(result.startsWith(CURSOR_MARKER)).toBe(true);
        expect(result.split(CURSOR_MARKER).length - 1).toBe(1);
        expect(result).toBe(`${CURSOR_MARKER}${BG}ab   ${RESET}`);
    });

    it("does not pad or truncate a line already at full width", () => {
        expect(applyBackground("abcde", BG, 5)).toBe(`${BG}abcde${RESET}`);
    });

    it("does not pad a line that is wider than the given width", () => {
        expect(applyBackground("abcdef", BG, 5)).toBe(`${BG}abcdef${RESET}`);
    });

    it("measures wide characters by visible columns", () => {
        // Three CJK characters take six columns, leaving four to pad.
        expect(applyBackground("日本語", BG, 10)).toBe(
            `${BG}日本語    ${RESET}`,
        );
    });

    it("measures emoji by visible columns", () => {
        expect(applyBackground("😀", BG, 4)).toBe(`${BG}😀  ${RESET}`);
    });
});

describe("backgroundRow", () => {
    it("builds one blank background row of the given width", () => {
        const row = backgroundRow(10, BG);
        expect(row).toBe(`${BG}${" ".repeat(10)}${RESET}`);
        expect(visibleWidth(row)).toBe(10);
    });
});
