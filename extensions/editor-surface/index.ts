/**
 * Editor Surface Extension
 *
 * Replaces the editor's glyph border with a solid tinted background block
 * (opencode's "raised input" look): the border rows become blank background
 * rows, and every rendered line gets the background color plus full-width
 * padding. Working status and scroll hints render dim on the background rows.
 *
 * Task 2 color source: an appearance-based fallback derived from the theme.
 * Task 3 will replace it with a real terminal background query.
 *
 * Registered via `ctx.ui.setEditorComponent` on `session_start`.
 */

import {
    CustomEditor,
    type CustomEditorOptions,
    type ExtensionAPI,
    type ExtensionContext,
    type KeybindingsManager,
    type Theme,
} from "@earendil-works/pi-coding-agent";
import {
    colorToRgb,
    mixColors,
    rgbColor,
    visibleWidth,
    type EditorTheme,
    type TUI,
    type TuiMouseEvent,
    type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { applyBackground } from "./background.ts";

/** Options for SurfaceEditor: the injected background SGR plus pi's editor options. */
export type SurfaceEditorOptions = CustomEditorOptions & {
    bgSgr: string;
};

/** Columns of background padding left and right of the editor text. */
const SIDE_PADDING = 3;

/** Blank margin around the block: columns left/right, rows above/below. */
const MARGIN_X = 1;
const MARGIN_Y = 1;

/**
 * Minimal shape of pi's working-status indicator. Models only what the
 * surface renders, so no import from pi internals is needed.
 */
interface StatusIndicatorLike {
    renderInBorder(width: number): string;
    dispose?(): void;
}

class SurfaceEditor extends CustomEditor {
    private readonly bgSgr: string;
    private statusIndicator?: StatusIndicatorLike;

    constructor(
        tui: TUI,
        editorTheme: EditorTheme,
        keybindings: KeybindingsManager,
        options: SurfaceEditorOptions,
    ) {
        // embedWorkingStatus: pi only pushes the indicator into editors that
        // opt in; it then calls setWorkingStatusIndicator, which we override.
        super(tui, editorTheme, keybindings, {
            ...options,
            embedWorkingStatus: true,
            paddingX: SIDE_PADDING,
        });
        this.bgSgr = options.bgSgr;
    }

    /**
     * Pin the side padding: pi pushes its own `editorPaddingX` setting
     * (default 0, capped at 3) onto every editor after construction, which
     * would flatten the surface. The surface ignores that push.
     */
    setPaddingX(_padding: number): void {
        super.setPaddingX(SIDE_PADDING);
    }

    /** Capture the indicator locally, then let pi's base keep its copy. */
    setWorkingStatusIndicator(
        indicator: StatusIndicatorLike | undefined,
    ): void {
        this.statusIndicator = indicator;
        super.setWorkingStatusIndicator(indicator as never);
    }

    protected renderTopBorder(width: number, hiddenLineCount: number): string {
        const label =
            this.statusIndicator?.renderInBorder(Math.max(1, width - 6)) ?? "";
        return applyBackground(
            this.composeRow(label, "↑", hiddenLineCount, width),
            this.bgSgr,
            width,
        );
    }

    protected renderBottomBorder(width: number, linesBelow: number): string {
        return applyBackground(
            this.composeRow("", "↓", linesBelow, width),
            this.bgSgr,
            width,
        );
    }

    render(width: number): string[] {
        // Margin too wide for the terminal: fall back to the plain surface.
        if (width <= 2 * MARGIN_X) {
            return this.renderSurface(width, 0);
        }
        return this.renderSurface(width - 2 * MARGIN_X, MARGIN_X);
    }

    /**
     * Clicks arrive in component coordinates; the base maps them against the
     * block. Translate by the margin so cursor placement stays exact.
     */
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        const y = event.y > 0 ? event.y - MARGIN_Y : event.y;
        return super.handleMouse({
            ...event,
            x: Math.max(0, event.x - MARGIN_X),
            y,
            width: Math.max(1, event.width - 2 * MARGIN_X),
        });
    }

    private renderSurface(innerWidth: number, marginX: number): string[] {
        const lines = super.render(innerWidth);
        if (innerWidth <= 0 || lines.length === 0) return lines;
        // Border rows already carry the background; applying it again is
        // harmless (padding is computed from the visible width).
        const block = lines.map((line) =>
            applyBackground(line, this.bgSgr, innerWidth),
        );
        const left = " ".repeat(marginX);
        const out = Array<string>(MARGIN_Y).fill("");
        out.push(...block.map((line) => left + line + left));
        out.push(...Array<string>(MARGIN_Y).fill(""));
        return out;
    }

    /**
     * One background row: `label` on the left, a dim right-aligned
     * `arrow N` hint when `hiddenCount` > 0. Empty when there is nothing
     * to show (blank padding row).
     */
    private composeRow(
        label: string,
        arrow: string,
        hiddenCount: number,
        width: number,
    ): string {
        if (hiddenCount <= 0 || width <= 0) return label;
        const hint = this.borderColor(`${arrow} ${hiddenCount}`);
        const labelWidth = visibleWidth(label);
        const hintWidth = visibleWidth(hint);
        // Drop the hint rather than overflow the row's fixed geometry.
        if (labelWidth + hintWidth + 1 > width) return label;
        return label + " ".repeat(width - labelWidth - hintWidth) + hint;
    }
}

/**
 * Appearance-based fallback background SGR for the editor surface.
 *
 * Base color: dark → rgb(16,16,20), light → rgb(240,240,244), mixed 6%
 * toward the theme's text color (dark gets slightly lighter, light
 * slightly darker). Task 3 replaces this with the terminal's real
 * background color.
 */
export function surfaceBgSgr(theme: Theme): string {
    const base =
        theme.appearance === "light"
            ? rgbColor(240, 240, 244)
            : rgbColor(16, 16, 20);
    const mixed = colorToRgb(mixColors(base, theme.colors.text, 0.06));
    return `\x1b[48;2;${Math.round(mixed.r)};${Math.round(mixed.g)};${Math.round(mixed.b)}m`;
}

export default function (pi: ExtensionAPI) {
    pi.on("session_start", async (_event, ctx: ExtensionContext) => {
        // TUI-only: theme and editor replacement do not exist in other modes.
        if (ctx.mode !== "tui") return;
        const bgSgr = surfaceBgSgr(ctx.ui.theme);
        ctx.ui.setEditorComponent(
            (tui, editorTheme, keybindings) =>
                new SurfaceEditor(tui, editorTheme, keybindings, { bgSgr }),
        );
    });
}
