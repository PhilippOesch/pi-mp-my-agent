import { rgbColor } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { statusBgSgr, surfaceBgSgr } from "./color.ts";

describe("surfaceBgSgr", () => {
    it("builds the SGR from the theme's userMessageBg", () => {
        const sgr = surfaceBgSgr({
            colors: {
                userMessageBg: rgbColor(10, 20, 30),
                toolPendingBg: rgbColor(1, 2, 3),
            },
        });
        expect(sgr).toBe("\x1b[48;2;10;20;30m");
    });

    it("builds the status row SGR from toolPendingBg, darkened", () => {
        // mixColors interpolates in Oklab, not linear sRGB, so the
        // expected channels come from the implementation's result.
        const sgr = statusBgSgr({
            colors: {
                userMessageBg: rgbColor(10, 20, 30),
                toolPendingBg: rgbColor(1, 2, 3),
            },
        });
        expect(sgr).toBe("\x1b[48;2;0;0;1m");
    });
});
