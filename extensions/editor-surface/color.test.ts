import { rgbColor } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { surfaceBgSgr } from "./color.ts";

describe("surfaceBgSgr", () => {
    it("builds the SGR from the theme's userMessageBg", () => {
        const sgr = surfaceBgSgr({
            colors: { userMessageBg: rgbColor(10, 20, 30) },
        });
        expect(sgr).toBe("\x1b[48;2;10;20;30m");
    });
});
