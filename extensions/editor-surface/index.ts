/**
 * Editor Surface Extension
 *
 * Replaces the editor's glyph border with a solid tinted background block
 * (opencode's "raised input" look): the border rows become blank background
 * rows, and every rendered line gets the background color plus full-width
 * padding. Working status and scroll hints render dim on the background rows.
 *
 * Color source: the theme's userMessageBg token — the same background
 * user messages get in the transcript.
 *
 * Registered via `ctx.ui.setEditorComponent` on `session_start`.
 */

import {
    CustomEditor,
    type CustomEditorOptions,
    type ExtensionAPI,
    type ExtensionContext,
    type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
    visibleWidth,
    type EditorTheme,
    type TUI,
    type TuiMouseEvent,
    type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { applyBackground } from "./background.ts";
import { statusBgSgr, surfaceBgSgr } from "./color.ts";

/** Options for SurfaceEditor: the injected background SGR plus pi's editor options. */
export type SurfaceEditorOptions = CustomEditorOptions & {
    bgSgr: string;
    statusBgSgr: string;
};

/** Columns of background padding left and right of the editor text. */
const SIDE_PADDING = 2;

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
    private readonly statusBgSgr: string;
    private statusIndicator?: StatusIndicatorLike;
    private modelLabel = "";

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
        this.statusBgSgr = options.statusBgSgr;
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

    /** Current model label, shown dim on the right of the status row. */
    setModelLabel(label: string): void {
        if (label === this.modelLabel) return;
        this.modelLabel = label;
        this.invalidate();
        this.tui.requestRender();
    }

    protected renderTopBorder(width: number, hiddenLineCount: number): string {
        // Top row stays blank padding; the working status lives at the bottom.
        return applyBackground(
            this.composeRow("", "↑", hiddenLineCount, width),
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
        // Working status renders below the box, on its own always-present
        // row: blank when idle, so the row count never changes.
        const status =
            this.statusIndicator?.renderInBorder(Math.max(1, innerWidth)) ?? "";
        // The status row sits on a slightly darker strip than the terminal.
        const statusRow = applyBackground(
            this.composeStatusRow(status, left, innerWidth),
            this.statusBgSgr,
            innerWidth,
        );
        const out = Array<string>(MARGIN_Y).fill("");
        out.push(...block.map((line) => left + line + left));
        out.push(""); // one blank row between the box and the status
        out.push(statusRow);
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

    /**
     * The row below the box: working status on the left, current model
     * dim on the right. Either side may be empty; the model drops first
     * when the two cannot fit.
     */
    private composeStatusRow(
        status: string,
        left: string,
        width: number,
    ): string {
        const statusText = status
            ? left + " ".repeat(SIDE_PADDING) + status
            : "";
        const modelText = this.modelLabel
            ? this.borderColor(this.modelLabel)
            : "";
        const statusWidth = visibleWidth(statusText);
        const modelWidth = visibleWidth(modelText);
        if (statusWidth === 0 && modelWidth === 0) return "";
        if (statusWidth + modelWidth + 1 > width) {
            return statusText || modelText;
        }
        return (
            statusText +
            " ".repeat(width - statusWidth - modelWidth) +
            modelText
        );
    }
}

/** Display label for the current model: its name, falling back to its id. */
function modelLabel(model: { id: string; name?: string } | undefined): string {
    return model ? (model.name ?? model.id) : "";
}

/** The editor of the active session, for model updates. */
let activeEditor: SurfaceEditor | undefined;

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

/** The comet: a fading bar, bright head on the right. */
const COMET = "\u2591\u2591\u2592\u2593\u2588";

/**
 * Frames for a comet bar sweeping left-right-left across `width` cells,
 * cycling through the rainbow as it travels.
 */
function sweepFrames(width: number): string[] {
    const positions = Array.from(
        { length: width - COMET.length + 1 },
        (_, i) => i,
    );
    const forward = positions.map((p, i) => {
        const [r, g, b] = RAINBOW[i % RAINBOW.length]!;
        return (
            " ".repeat(p) +
            `\x1b[38;2;${r};${g};${b}m${COMET}${RESET}` +
            " ".repeat(width - COMET.length - p)
        );
    });
    const backward = [...forward].reverse().slice(1, -1);
    return [...forward, ...backward];
}

export default function (pi: ExtensionAPI) {
    pi.on("session_start", async (_event, ctx: ExtensionContext) => {
        // TUI-only: theme and editor replacement do not exist in other modes.
        if (ctx.mode !== "tui") return;
        ctx.ui.setWorkingIndicator({ frames: sweepFrames(10), intervalMs: 80 });
        const bgSgr = surfaceBgSgr(ctx.ui.theme);
        const statusBg = statusBgSgr(ctx.ui.theme);
        const initialLabel = modelLabel(ctx.model);
        ctx.ui.setEditorComponent((tui, editorTheme, keybindings) => {
            const editor = new SurfaceEditor(tui, editorTheme, keybindings, {
                bgSgr,
                statusBgSgr: statusBg,
            });
            editor.setModelLabel(initialLabel);
            activeEditor = editor;
            return editor;
        });
    });
    pi.on("model_select", (_event, ctx: ExtensionContext) => {
        if (ctx.mode !== "tui") return;
        activeEditor?.setModelLabel(modelLabel(ctx.model));
    });
}
