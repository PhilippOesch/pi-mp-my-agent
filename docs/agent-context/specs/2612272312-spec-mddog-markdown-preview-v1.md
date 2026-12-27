---
id: 2612272312
type: specs
state: done
created: 2026-12-27
updated: 2026-12-27
tags:
  - spec
  - extension
  - markdown-preview
  - mddog
---

# Spec: mddog Markdown Preview — V1

Status: implemented

## Objective

Replace the browser-based Markdown preview with an in-place handoff to mddog (`mdd`).

The user is a pi user at the terminal. They call `preview_markdown({ path })` (usually by asking the agent). Pi pauses, hands the terminal to `mdd <path>` in the same pane, and resumes after the user quits `mdd`. No browser, no extra window, no terminal-specific integration.

Success looks like: Markdown opens in mddog's TUI inside the current terminal; after quitting, pi is back exactly as before; no HTML path remains.

## Tech Stack

- TypeScript Pi extension in this package. No new dependencies.
- Remove `marked` from `package.json`; delete the HTML generation, temp-dir page, browser opener, and WSL branch.
- Uses pi extension APIs: `ctx.ui.custom` to obtain the live `TUI` object, `TUI.stop()` to restore the terminal, `TUI.start()` + `requestRender(true)` to resume.
- Uses pi's existing external-editor pattern (`handleOpenExternalEditor`) as prior art.
- `mdd` is an external binary on `PATH`.

## Commands

```
Install: npm install
Format:  npm run format
Check:   npm run check
Test:    npm test
Manual:  reload Pi with /reload, ask the agent to preview a Markdown file
```

## Project Structure

```
extensions/markdown-preview/index.ts       → reworked extension (tool + handoff)
extensions/markdown-preview/index.test.ts  → new colocated tests
extensions/markdown-preview/.gitignore     → unchanged
package.json                               → remove marked dependency
```

## Code Style

Follow existing extensions. Default-exported factory. Extract the handoff into one small helper with injectable spawn and TUI so tests need no real terminal or real `mdd`.

Illustrative shape:

```ts
async function runInPlaceHandoff(options: {
    tui: TUI;
    filePath: string;
    run: (filePath: string) => Promise<{ code: number | null; stderr: string }>;
}): Promise<void> {
    options.tui.stop();
    try {
        const result = await options.run(options.filePath);
        // nonzero code becomes an error in the caller
    } finally {
        options.tui.start();
        options.tui.requestRender(true);
    }
}
```

## Testing Strategy

- Vitest, colocated file `extensions/markdown-preview/index.test.ts` (included by `extensions/**/*.test.ts`).
- Unit tests with fake `TUI` and fake spawn:
  - resolves relative paths against `ctx.cwd`; absolute paths pass through.
  - missing or unreadable file errors before touching the TUI; message names the resolved path.
  - non-TUI mode (`ctx.mode !== "tui"`) returns an actionable error naming `mdd <path>` and does not call the TUI.
  - `mdd` missing returns a clear error and still restarts the TUI.
  - handoff order: `tui.stop()` → spawn `mdd <abs path>` → `tui.start()` → `requestRender(true)`.
  - nonzero exit returns an error including mdd's stderr, and the TUI is restarted.
  - success returns a short text result identifying the file.
- Manual check in Ghostty: run under default fullscreen TUI mode; preview `README.md`; scroll and quit `mdd`; verify pi redraws and accepts input.
- Manual check of failure paths: missing `mdd` on `PATH`, plain terminal without kitty graphics.

## Boundaries

- **Always:** run `npm run check` before done; restart the TUI in a `finally` block; keep the package portable; resolve paths against `ctx.cwd`; pass the file path as a single argv entry (no shell string); check `mdd` is on `PATH` before stopping the TUI; surface mdd's stderr in the tool error.
- **Ask first:** adding dependencies; changing shared modules; changing the tool name or parameters; adding any non-TUI fallback behavior; changing pi internals.
- **Never:** leave pi's TUI stopped after the tool returns; edit `node_modules` or pi internals; keep or add an HTML/browser path; invoke a shell to compose the mdd command.

## Success Criteria

- `preview_markdown({ path })` in TUI mode stops pi's TUI, runs `mdd <absolute path>` in the same terminal, restarts the TUI with a full redraw after `mdd` exits, and returns a tool result.
- Relative paths resolve against `ctx.cwd`; absolute paths pass through.
- A missing or unreadable file fails before the TUI stops; the error names the resolved path.
- Non-TUI modes (RPC/JSON/print) return an error naming the manual `mdd <path>` command and do nothing else.
- The custom component shows a brief `Opening mddog...` line before the handoff.
- A missing `mdd` binary is detected before the TUI stops and returns a clear error; no screen flicker.
- A nonzero `mdd` exit returns a tool error that includes mdd's stderr; the TUI is restored.
- No `marked` import, HTML generation, temp HTML file, browser opener, or WSL path branch remains; `marked` is gone from `package.json`.
- `npm run check` passes.

## Out of Scope (Deferred)

- Herdr pane or new Ghostty window launching — the in-place handoff needs no terminal-specific code.
- Inline rendered images in the pi transcript (`mdd --render`) — static; loses the TUI.
- Native pi pane via `mdd --headless` tiles — large build; revisit only if the handoff proves too limited.
- Browser HTML fallback — removed by decision.
- SIGTSTP suspend — requires manual `fg`; the TUI stop/start pair returns on its own.
- Slash command or keybinding — keep the agent tool; revisit only if calling `ctx.ui.custom` from a streaming tool is unreliable.

## Assumptions to Validate During Planning/Implementation

- `ctx.ui.custom` from a tool `execute` works while the agent is streaming, and `TUI.stop()` / `TUI.start()` restore pi cleanly in fullscreen mode (current default).
- `mdd` renders correctly after pi's TUI stop in Ghostty; the kitty graphics protocol carries over.
- `TUI.stop()/start()` via the object passed to `ctx.ui.custom` is a de facto seam, not a documented extension API. Keep it in one helper and re-check on pi upgrades.

### Elaboration: tool-driven handoff during a turn

What happens mechanically:

1. The agent calls `preview_markdown`. Tool calls run inside the agent turn, and `execute()` stays pending until the tool returns. The turn waits on it.
2. `ctx.ui.custom()` wraps the call in `withUIPrompt`, which emits `ui_prompt_start` / `ui_prompt_end` and has **no idle/streaming guard** in the shipped code.
3. `showExtensionCustom()` pushes the component as a dialog and waits for `done()`. Our factory receives the live `TUI`, stops it, awaits `mdd`, then restarts it and calls `done()`.
4. While `mdd` runs, the agent turn is frozen at the tool call. pi's event loop and timers keep running, including loader/spinner `requestRender` calls while the TUI is stopped.

What is uncertain and must be validated:

- **Dialog during a turn:** `custom()` has no code-level guard against streaming, but no extension in this package calls it from a tool. Existing dialogs (`confirm`/`select`) do run during `tool_call` approval, so dialogs mid-turn are exercised. `custom` from tool `execute` is not.
- **Rendering while stopped:** confirm spinner renders during the stopped period never write over `mdd`, and the resume full redraw shows the correct transcript. Fullscreen mode uses `ViewportTUI` with extra layout state.
- **Prompt bridge side effect:** this package's `herdr-approval-bridge` listens to `ui_prompt_start` / `ui_prompt_end` for every blocking extension dialog. During `mdd`, the pi pane is reported as blocked to Herdr until `mdd` closes. That matches reality (the turn waits on the user) but is a visible side effect.
- **Input and signals:** keys belong to `mdd` while it runs. `mdd` sets raw mode itself, so Ctrl+C is handled by `mdd`, not delivered as SIGINT to pi.

Validation plan and fallback:

- Build the handoff as one helper and test it first from a real tool call in a normal turn, in fullscreen mode.
- If the tool-driven dialog misbehaves, keep the same helper and trigger it from a `/preview <path>` command instead. Commands run when pi is idle, which removes the mid-turn variable.

## Decisions from Review

1. The custom component shows a brief `Opening mddog...` line before the handoff.
2. Check `mdd` is on `PATH` before stopping the TUI.
3. Keep the tool trigger unless validation shows `ctx.ui.custom` from a streaming tool is unreliable; fallback is a `/preview <path>` command.
4. Fullscreen stop mirrors pi 1.12's external editor: `tui.stop({ preserveScreen: true })`, then render the children into a `TuiMainScreen` transcript and stop it.
5. mdd stderr is piped, teed to pi's stderr, and the last 16 KiB is kept for the tool error.

## Open Questions

None blocking. The streaming/tool-dialog risk above is validated in the first implementation slice.
