// Bridges Pi's blocking UI prompts to herdr's agent state hook.
//
// herdr-agent-state.ts (installed by herdr) only marks the pane "blocked"
// when something emits the custom "herdr:blocked" event on Pi's event bus.
// Stock Pi never emits it: it has no approval lifecycle events. Pi does emit
// ui_prompt_start/ui_prompt_end around every blocking extension dialog, so
// this extension forwards them. Without the bridge, herdr never shows Pi as
// blocked, because it also skips screen detection for hooked agents.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
    pi.on("ui_prompt_start", (event) => {
        // Confirm dialogs put "title\nmessage" into the title; keep only the
        // first line so herdr's blocked label stays single-line.
        const title = event.title?.split("\n", 1)[0];
        pi.events.emit("herdr:blocked", {
            active: true,
            label: title ?? event.kind,
        });
    });

    pi.on("ui_prompt_end", () => {
        pi.events.emit("herdr:blocked", { active: false });
    });
}
