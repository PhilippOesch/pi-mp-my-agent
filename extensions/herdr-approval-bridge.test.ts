import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import registerBridge from "./herdr-approval-bridge.ts";

type PromptHandler = (event: {
    type: "ui_prompt_start" | "ui_prompt_end";
    reason: "ui_prompt";
    kind: "select" | "confirm" | "input" | "editor" | "custom";
    title?: string;
}) => void;

function makePi() {
    const handlers = new Map<string, PromptHandler>();
    const emit = vi.fn();
    const on = vi.fn((event: string, handler: PromptHandler) => {
        handlers.set(event, handler);
        return () => handlers.delete(event);
    });
    const pi = { on, events: { emit } } as unknown as ExtensionAPI;
    return { pi, handlers, emit };
}

describe("herdr approval bridge", () => {
    it("emits herdr:blocked with the dialog title on ui_prompt_start", () => {
        const { pi, handlers, emit } = makePi();
        registerBridge(pi);

        handlers.get("ui_prompt_start")!({
            type: "ui_prompt_start",
            reason: "ui_prompt",
            kind: "confirm",
            title: "Allow tool?\nRuns rm -rf",
        });

        expect(emit).toHaveBeenCalledWith("herdr:blocked", {
            active: true,
            label: "Allow tool?",
        });
    });

    it("falls back to the prompt kind when the title is missing", () => {
        const { pi, handlers, emit } = makePi();
        registerBridge(pi);

        handlers.get("ui_prompt_start")!({
            type: "ui_prompt_start",
            reason: "ui_prompt",
            kind: "select",
        });

        expect(emit).toHaveBeenCalledWith("herdr:blocked", {
            active: true,
            label: "select",
        });
    });

    it("emits herdr:blocked inactive on ui_prompt_end", () => {
        const { pi, handlers, emit } = makePi();
        registerBridge(pi);

        handlers.get("ui_prompt_end")!({
            type: "ui_prompt_end",
            reason: "ui_prompt",
            kind: "confirm",
        });

        expect(emit).toHaveBeenCalledWith("herdr:blocked", { active: false });
    });
});
