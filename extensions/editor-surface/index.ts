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
import { makeSurfaceFooter } from "./footer.ts";
import { surfaceBgSgr } from "./color.ts";
import { colorTier, effectiveTier } from "../favorite-models/tiers.ts";
import { loadTierOverrides } from "../favorite-models/storage.ts";

/** Options for SurfaceEditor: the injected background SGR plus pi's editor options. */
export type SurfaceEditorOptions = CustomEditorOptions & {
    bgSgr: string;
};

/** Columns of background padding left and right of the editor text. */
const SIDE_PADDING = 2;

/** Blank margin around the block: columns left/right, rows above/below. */
const MARGIN_X = 0;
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
    private modelName = "";
    private tierText = "";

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

    /**
     * Current model, shown on the right of the status row: the name dim,
     * its cost tier in the tier color. `unknown` tiers show no word.
     */
    setModel(
        model: { id: string; provider: string; name?: string } | undefined,
    ): void {
        const name = model ? (model.name ?? model.id) : "";
        const tier = model
            ? effectiveTier(model, loadTierOverrides())
            : "unknown";
        const tierText = tier === "unknown" ? "" : colorTier(tier);
        if (name === this.modelName && tierText === this.tierText) return;
        this.modelName = name;
        this.tierText = tierText;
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
        const statusRow = this.composeStatusRow(status, left, innerWidth);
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
        const statusText = status ? left + status : "";
        // Name and tier are colored separately: borderColor wraps the name,
        // and an SGR reset inside would kill its dim color after the tier.
        const modelText =
            this.modelName && this.tierText
                ? `${this.borderColor(this.modelName)} ${this.tierText}`
                : this.modelName
                  ? this.borderColor(this.modelName)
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

/**
 * Frames for a comet of segments bouncing between the row edges,
 * cycling through the rainbow as it travels. Every segment moves one
 * cell per frame and reflects at the walls on its own: the bright head
 * reverses at contact while the tail streams in and compresses against
 * the wall, then re-expands. No frozen or jumping frames.
 */
function sweepFrames(width: number): string[] {
    // Bright head first; it starts as the rightmost segment.
    const SEGMENTS = ["\u25c9", "\u25ce", "\u25cb", "\u00b7", "\u00b7"];
    // Spacing 1: the segments form one solid fading bar.
    const SPACING = 1;
    const positions = SEGMENTS.map(
        (_segment, i) => (SEGMENTS.length - 1 - i) * SPACING,
    );
    const dirs = SEGMENTS.map(() => 1);
    const frames: string[] = [];
    const period = 2 * (width - 1);
    for (let frame = 0; frame < period; frame++) {
        const cells = Array<string>(width).fill(" ");
        // Dim first, bright last: overlapping cells keep the brighter glyph.
        for (let i = SEGMENTS.length - 1; i >= 0; i--) {
            cells[positions[i]!] = SEGMENTS[i]!;
        }
        const [r, g, b] = RAINBOW[frame % RAINBOW.length]!;
        frames.push(`\x1b[38;2;${r};${g};${b}m${cells.join("")}${RESET}`);
        for (let i = 0; i < SEGMENTS.length; i++) {
            positions[i]! += dirs[i]!;
            if (positions[i]! <= 0) dirs[i]! = 1;
            else if (positions[i]! >= width - 1) dirs[i]! = -1;
        }
    }
    return frames;
}

export default function (pi: ExtensionAPI) {
    pi.on("session_start", async (_event, ctx: ExtensionContext) => {
        // TUI-only: theme and editor replacement do not exist in other modes.
        if (ctx.mode !== "tui") return;
        ctx.ui.setWorkingMessage("Clanking...");
        ctx.ui.setWorkingIndicator({ frames: sweepFrames(10), intervalMs: 70 });
        const bgSgr = surfaceBgSgr(ctx.ui.theme);
        ctx.ui.setEditorComponent((tui, editorTheme, keybindings) => {
            const editor = new SurfaceEditor(tui, editorTheme, keybindings, {
                bgSgr,
            });
            editor.setModel(ctx.model);
            activeEditor = editor;
            return editor;
        });
        // Footer without the model: the surface shows it below the box.
        ctx.ui.setFooter((tui, theme, footerData) =>
            makeSurfaceFooter(ctx, tui, theme, footerData),
        );
    });
    pi.on("model_select", (_event, ctx: ExtensionContext) => {
        if (ctx.mode !== "tui") return;
        activeEditor?.setModel(ctx.model);
    });
}
