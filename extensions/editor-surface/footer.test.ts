import { describe, expect, it } from "vitest";
import { buildFooterLines, computeSessionStats } from "./footer.ts";

/** Stub theme that marks colors visibly: fg("dim", "x") becomes "[dim]x[/dim]". */
const markerTheme = {
    fg: (kind: string, text: string) => `[${kind}]${text}[/${kind}]`,
};

/** Stub theme that colors nothing. */
const plainTheme = { fg: (_kind: string, text: string) => text };

describe("computeSessionStats", () => {
    it("sums tokens from every entry type", () => {
        const stats = computeSessionStats([
            {
                type: "usage",
                usage: { input: 100, output: 10, cacheRead: 5, cacheWrite: 5 },
            },
            {
                type: "message",
                message: {
                    role: "assistant",
                    usage: {
                        input: 50,
                        output: 5,
                        cacheRead: 20,
                        cacheWrite: 10,
                    },
                },
            },
            {
                type: "message",
                message: {
                    role: "toolResult",
                    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
                },
            },
            {
                type: "message",
                message: {
                    role: "user",
                    usage: {
                        input: 999,
                        output: 999,
                        cacheRead: 999,
                        cacheWrite: 999,
                    },
                },
            },
            {
                type: "branch_summary",
                usage: { input: 7, output: 8, cacheRead: 9, cacheWrite: 11 },
            },
            {
                type: "compaction",
                usage: { input: 12, output: 13, cacheRead: 14, cacheWrite: 15 },
            },
        ]);
        expect(stats.totals).toEqual({
            input: 170,
            output: 38,
            cacheRead: 51,
            cacheWrite: 45,
        });
    });

    it("reports the latest assistant message's cache-hit rate", () => {
        const stats = computeSessionStats([
            {
                type: "message",
                message: {
                    role: "assistant",
                    usage: {
                        input: 100,
                        output: 0,
                        cacheRead: 100,
                        cacheWrite: 0,
                    },
                },
            },
            {
                type: "message",
                message: {
                    role: "assistant",
                    usage: {
                        input: 100,
                        output: 0,
                        cacheRead: 100,
                        cacheWrite: 300,
                    },
                },
            },
        ]);
        expect(stats.latestCacheHitRate).toBe(20);
    });

    it("leaves the hit rate undefined when the latest assistant message has no prompt tokens", () => {
        const stats = computeSessionStats([
            {
                type: "message",
                message: {
                    role: "assistant",
                    usage: { input: 0, output: 5, cacheRead: 0, cacheWrite: 0 },
                },
            },
        ]);
        expect(stats.latestCacheHitRate).toBeUndefined();
    });

    it("skips tool results that carry no usage", () => {
        const stats = computeSessionStats([
            { type: "message", message: { role: "toolResult" } },
        ]);
        expect(stats.totals).toEqual({
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
        });
    });
});

describe("buildFooterLines", () => {
    const data = {
        totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        latestCacheHitRate: undefined,
        contextWindow: 200000,
        percent: null as number | null,
        cwd: "/Users/phil/dev",
        home: "/Users/phil",
        branch: null as string | null,
        sessionName: null as string | null,
        statuses: new Map<string, string>(),
    };

    it("renders the pwd line: shortened cwd, branch, session name", () => {
        const lines = buildFooterLines(
            { ...data, branch: "main", sessionName: "fix" },
            markerTheme,
            100,
        );
        expect(lines[0]).toBe("[dim]~/dev (main) • fix[/dim]");
    });

    it("renders two lines when there are no statuses", () => {
        const lines = buildFooterLines({ ...data }, markerTheme, 100);
        expect(lines.length).toBe(2);
    });

    it("keeps a sibling-prefixed cwd absolute", () => {
        const lines = buildFooterLines(
            { ...data, cwd: "/Users/philextra" },
            markerTheme,
            100,
        );
        expect(lines[0]).toBe("[dim]/Users/philextra[/dim]");
    });

    it("shortens the home directory itself to ~", () => {
        const lines = buildFooterLines(
            { ...data, cwd: "/Users/phil" },
            markerTheme,
            100,
        );
        expect(lines[0]).toBe("[dim]~[/dim]");
    });

    it("leaves the cwd alone when home is unset", () => {
        const lines = buildFooterLines({ ...data, home: "" }, markerTheme, 100);
        expect(lines[0]).toBe("[dim]/Users/phil/dev[/dim]");
    });

    it("drops branch and session name when absent", () => {
        const lines = buildFooterLines({ ...data }, markerTheme, 100);
        expect(lines[0]).toBe("[dim]~/dev[/dim]");
    });

    it("formats token counts at all four tier boundaries", () => {
        const lines = buildFooterLines(
            {
                ...data,
                totals: {
                    input: 950,
                    output: 9999,
                    cacheRead: 12345,
                    cacheWrite: 1234567,
                },
                latestCacheHitRate: 50,
                contextWindow: 20000000,
                percent: 50,
            },
            markerTheme,
            100,
        );
        expect(lines[1]).toBe(
            "[dim]↑950 ↓10.0k R12k W1.2M CH50.0%[/dim] 50.0%/20M",
        );
    });

    it("drops the hit rate when there is no cache traffic", () => {
        const lines = buildFooterLines(
            { ...data, totals: { ...data.totals, input: 100 } },
            markerTheme,
            100,
        );
        expect(lines[1]).toBe("[dim]↑100[/dim] ?/200k");
    });

    it("colors the context percent above 90 as error", () => {
        const lines = buildFooterLines(
            { ...data, percent: 91 },
            markerTheme,
            100,
        );
        expect(lines[1]).toBe("[error]91.0%/200k[/error]");
    });

    it("colors the context percent above 70 as warning", () => {
        const lines = buildFooterLines(
            { ...data, percent: 71 },
            markerTheme,
            100,
        );
        expect(lines[1]).toBe("[warning]71.0%/200k[/warning]");
    });

    it("leaves a mid-range percent plain, at the boundary included", () => {
        const lines = buildFooterLines(
            { ...data, percent: 70 },
            markerTheme,
            100,
        );
        expect(lines[1]).toBe("70.0%/200k");
    });

    it("sorts extension statuses by key on a third line", () => {
        const lines = buildFooterLines(
            {
                ...data,
                statuses: new Map([
                    ["b", "B-status"],
                    ["a", "A-status"],
                ]),
            },
            plainTheme,
            100,
        );
        expect(lines[2]).toBe("A-status B-status");
    });

    it("truncates the pwd line with a dim ellipsis at narrow width", () => {
        const lines = buildFooterLines(
            { ...data, branch: "main", sessionName: "fix" },
            plainTheme,
            10,
        );
        expect(lines[0]).toBe("~/dev (\x1b[0m...\x1b[0m");
    });

    it("truncates the stats line hard at narrow width", () => {
        const lines = buildFooterLines({ ...data }, plainTheme, 3);
        expect(lines[1]).toBe("?/2\x1b[0m");
    });
});
