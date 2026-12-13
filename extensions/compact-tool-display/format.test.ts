import { describe, expect, it } from "vitest";
import { formatDuration, stateIcon, summarizeArgs } from "./format.ts";

describe("formatDuration", () => {
    it("renders sub-minute durations with one decimal", () => {
        expect(formatDuration(300)).toBe("0.3s");
        expect(formatDuration(59_900)).toBe("59.9s");
    });

    it("renders minutes below an hour", () => {
        expect(formatDuration(90_000)).toBe("1m 30s");
    });

    it("renders hours with minutes and seconds", () => {
        expect(formatDuration(2 * 3_600_000 + 3 * 60_000 + 4_000)).toBe(
            "2h 3m 4s",
        );
    });
});

describe("stateIcon", () => {
    it("returns the collapsed icon when not expanded", () => {
        expect(stateIcon(false)).toBe("›");
    });

    it("returns the expanded icon when expanded", () => {
        expect(stateIcon(true)).toBe("⌄");
    });
});

describe("summarizeArgs", () => {
    it("returns undefined without args", () => {
        expect(summarizeArgs(undefined)).toBeUndefined();
        expect(summarizeArgs(null)).toBeUndefined();
    });

    it("renders object args as key=value pairs", () => {
        expect(summarizeArgs({ command: "ls -la", silent: true })).toBe(
            'command="ls -la" silent=true',
        );
    });

    it("wraps non-object args under a single args key", () => {
        expect(summarizeArgs(["a", "b"])).toBe('args=["a","b"]');
    });

    it("returns undefined for an empty object", () => {
        expect(summarizeArgs({})).toBeUndefined();
    });

    it("cuts long arg lists to the character limit with an ellipsis", () => {
        const args = { command: "x".repeat(200) };
        const summary = summarizeArgs(args);
        expect(summary).toBeDefined();
        expect(summary!.length).toBeLessThanOrEqual(100);
        expect(summary!.endsWith("...")).toBe(true);
    });
});
