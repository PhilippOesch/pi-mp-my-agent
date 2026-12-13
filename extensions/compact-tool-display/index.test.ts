import { describe, expect, it } from "vitest";
import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createCallRenderer } from "./index.ts";

/** Theme passthrough: styling is visual only, the tests assert plain text. */
const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as unknown as Theme;

/**
 * The context type, derived from the renderer signature: pi's
 * ToolRenderContext is not exported from the package root.
 */
type RenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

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
    const component = render({ command: "x".repeat(200) }, theme, makeContext());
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
    const component = render({ command: "ls -la" }, theme, makeContext({ expanded: true }));
    expect(component.render(80)).toEqual(["⌄ bash", "  command: ls -la"]);
  });

  it("falls back to pretty-printed JSON args when expanded without a base renderer", () => {
    const render = createCallRenderer("bash", undefined);
    const component = render({ command: "ls" }, theme, makeContext({ expanded: true }));
    expect(component.render(80)).toEqual(["⌄ bash", "", "{", '  "command": "ls"', "}"]);
  });

  it("starts the clock in the render state once execution starts", () => {
    const render = createCallRenderer("bash", undefined);
    const context = makeContext();
    render({ command: "ls" }, theme, context);
    expect(context.state.startedAt).toBeTypeOf("number");
  });
});
