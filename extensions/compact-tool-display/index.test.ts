import { describe, expect, it, vi } from "vitest";
import type {
    ExtensionAPI,
    Theme,
    ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import compactToolDisplay, {
    createCallRenderer,
    createResultRenderer,
} from "./index.ts";

/** Theme passthrough: styling is visual only, the tests assert plain text. */
const theme = {
    fg: (_c: string, s: string) => s,
    bold: (s: string) => s,
} as unknown as Theme;

/**
 * The context type, derived from the renderer signature: pi's
 * ToolRenderContext is not exported from the package root.
 */
type RenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
/** The result type, derived the same way: pi does not export AgentToolResult generically. */
type ToolResult = Parameters<NonNullable<ToolRenderers["renderResult"]>>[0];

const makeContext = (overrides: Partial<RenderContext> = {}): RenderContext =>
    ({
        expanded: false,
        executionStarted: true,
        state: {},
        ...overrides,
    }) as unknown as RenderContext;

describe("createCallRenderer", () => {
    it("renders one collapsed title line with icon and args summary", () => {
        const render = createCallRenderer("bash", undefined);
        const component = render({ command: "ls -la" }, theme, makeContext());
        expect(component.render(80)).toEqual(['› bash command="ls -la"']);
    });

    it("renders the tool name alone when there are no args", () => {
        const render = createCallRenderer("bash", undefined);
        const component = render(undefined, theme, makeContext());
        expect(component.render(80)).toEqual(["› bash"]);
    });

    it("cuts the collapsed title to the viewport width", () => {
        const render = createCallRenderer("bash", undefined);
        const component = render(
            { command: "x".repeat(200) },
            theme,
            makeContext(),
        );
        const lines = component.render(20);
        expect(lines).toHaveLength(1);
        expect(visibleWidth(lines[0])).toBeLessThanOrEqual(20);
    });

    it("uses the expanded icon and delegates to the base call renderer", () => {
        const base: ToolRenderers = {
            renderCall: () => ({
                render: () => ["bash", "  command: ls -la"],
                invalidate: () => {},
            }),
        };
        const render = createCallRenderer("bash", base);
        const component = render(
            { command: "ls -la" },
            theme,
            makeContext({ expanded: true }),
        );
        expect(component.render(80)).toEqual(["⌄ bash", "  command: ls -la"]);
    });

    it("falls back to pretty-printed JSON args when expanded without a base renderer", () => {
        const render = createCallRenderer("bash", undefined);
        const component = render(
            { command: "ls" },
            theme,
            makeContext({ expanded: true }),
        );
        expect(component.render(80)).toEqual([
            "⌄ bash",
            "",
            "{",
            '  "command": "ls"',
            "}",
        ]);
    });

    it("starts the clock in the render state once execution starts", () => {
        const render = createCallRenderer("bash", undefined);
        const context = makeContext();
        render({ command: "ls" }, theme, context);
        expect(context.state.startedAt).toBeTypeOf("number");
    });
});

describe("createResultRenderer", () => {
    const textResult = {
        content: [{ type: "text", text: "line1\nline2" }],
        isError: false,
    } as unknown as ToolResult;

    it("renders one duration line for a partial result while running", () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000);
        const context = makeContext({ state: { startedAt: 1_000_000 } });
        const render = createResultRenderer("bash", undefined);
        const component = render(
            textResult,
            { expanded: false, isPartial: true },
            theme,
            context,
        );
        expect(component.render(80)).toEqual(["  Elapsed 0.0s"]);
        vi.useRealTimers();
    });

    it("starts a one-second redraw interval while partial and clears it when final", () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000);
        const invalidate = vi.fn();
        const context = makeContext({
            state: { startedAt: 1_000_000 },
            invalidate,
        });
        const render = createResultRenderer("bash", undefined);

        render(
            textResult,
            { expanded: false, isPartial: true },
            theme,
            context,
        );
        vi.advanceTimersByTime(1_000);
        expect(invalidate).toHaveBeenCalledTimes(1);
        expect(context.state.interval).toBeDefined();

        render(textResult, { expanded: false, isPartial: false }, theme, {
            ...context,
            durationMs: 300,
        });
        vi.advanceTimersByTime(5_000);
        expect(invalidate).toHaveBeenCalledTimes(1);
        expect(context.state.interval).toBeUndefined();
        vi.useRealTimers();
    });

    it("renders the recorded duration for a final result", () => {
        const render = createResultRenderer("bash", undefined);
        const component = render(
            textResult,
            { expanded: false, isPartial: false },
            theme,
            makeContext({ durationMs: 300 }),
        );
        expect(component.render(80)).toEqual(["  Took 0.3s"]);
    });

    it("falls back to its own clock when a final result has no duration", () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_010_000);
        const render = createResultRenderer("bash", undefined);
        const component = render(
            textResult,
            { expanded: false, isPartial: false },
            theme,
            makeContext({ state: { startedAt: 1_000_000 } }),
        );
        expect(component.render(80)).toEqual(["  Took 10.0s"]);
        vi.useRealTimers();
    });

    it("renders nothing when there is no timing information", () => {
        const render = createResultRenderer("bash", undefined);
        const component = render(
            textResult,
            { expanded: false, isPartial: false },
            theme,
            makeContext({ durationMs: undefined }),
        );
        expect(component.render(80)).toEqual([]);
    });

    it("clears the interval when an error result is final", () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000);
        const invalidate = vi.fn();
        const context = makeContext({
            state: { startedAt: 1_000_000 },
            invalidate,
        });
        const render = createResultRenderer("bash", undefined);
        render(
            textResult,
            { expanded: false, isPartial: true },
            theme,
            context,
        );

        render(
            { ...textResult, isError: true },
            { expanded: false, isPartial: false },
            theme,
            {
                ...context,
                isError: true,
                durationMs: 300,
            },
        );
        vi.advanceTimersByTime(5_000);
        expect(invalidate).toHaveBeenCalledTimes(0);
        vi.useRealTimers();
    });

    it("does not start an interval when expanded", () => {
        vi.useFakeTimers();
        const invalidate = vi.fn();
        const context = makeContext({
            expanded: true,
            state: { startedAt: 1_000_000 },
            invalidate,
        });
        const render = createResultRenderer("bash", undefined);
        render(textResult, { expanded: true, isPartial: true }, theme, context);
        vi.advanceTimersByTime(5_000);
        expect(invalidate).toHaveBeenCalledTimes(0);
        vi.useRealTimers();
    });

    it("delegates to the base result renderer when expanded", () => {
        const child = { render: () => ["full output"], invalidate: () => {} };
        const base: ToolRenderers = { renderResult: () => child };
        const render = createResultRenderer("bash", base);
        const component = render(
            textResult,
            { expanded: true, isPartial: false },
            theme,
            makeContext({ expanded: true }),
        );
        expect(component).toBe(child);
    });

    it("renders full text output when expanded without a base renderer", () => {
        const render = createResultRenderer("bash", undefined);
        const component = render(
            textResult,
            { expanded: true, isPartial: false },
            theme,
            makeContext({ expanded: true }),
        );
        expect(component.render(80)).toEqual(["line1", "line2"]);
    });
});

describe("extension entry", () => {
    it("registers a resolver that wraps every tool with call and result renderers", () => {
        const pi = { registerToolRenderer: vi.fn() };
        compactToolDisplay(pi as unknown as ExtensionAPI);

        expect(pi.registerToolRenderer).toHaveBeenCalledTimes(1);
        const resolver = pi.registerToolRenderer.mock.calls[0][0];
        const renderers = resolver("mcp__server__tool", () => undefined);

        expect(renderers.renderShell).toBe("default");
        const call = renderers.renderCall(
            { query: "hi" },
            theme,
            makeContext(),
        );
        expect(call.render(80)).toEqual(['› mcp__server__tool query="hi"']);
    });

    it("wraps the renderers of remaining resolvers and the tool itself", () => {
        const pi = { registerToolRenderer: vi.fn() };
        compactToolDisplay(pi as unknown as ExtensionAPI);
        const resolver = pi.registerToolRenderer.mock.calls[0][0];

        const base: ToolRenderers = {
            renderCall: () => ({
                render: () => ["base call"],
                invalidate: () => {},
            }),
        };
        const renderers = resolver("bash", () => base);
        const call = renderers.renderCall(
            {},
            theme,
            makeContext({ expanded: true }),
        );
        expect(call.render(80)).toEqual(["⌄ base call"]);
    });
});
