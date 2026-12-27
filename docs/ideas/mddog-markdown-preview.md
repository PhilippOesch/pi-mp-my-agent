# mddog Markdown Preview — in-place handoff

## Problem Statement

How might a pi user read Markdown in mddog's terminal rendering from a pi session, without a browser?

## Recommended Direction

Replace the `marked` HTML pipeline with an in-place terminal handoff to `mdd` (mddog).

`preview_markdown({ path })` resolves the path against `ctx.cwd` and checks the file is readable. Then it hands the terminal to `mdd`:

1. `ctx.ui.custom(...)` obtains the live `TUI`.
2. `tui.stop()`.
3. Spawn `mdd <abs-path>` with `stdio: "inherit"`.
4. On exit: `tui.start()`, `tui.requestRender(true)`, `done()`.
5. Nonzero exit or missing `mdd`: tool error with the stderr text.

This mirrors what pi already does for the external editor (Ctrl+G) in `handleOpenExternalEditor`. No Herdr, terminal-emulator detection, or extra window is needed.

Delete the `marked` renderer, temp HTML, browser opener, and WSL branch. Remove `marked` from `package.json`.

## Key Assumptions to Validate

- [ ] `tui.stop()` / `tui.start()` from a `ctx.ui.custom` component restores pi cleanly, including in fullscreen mode (current default).
- [ ] The handoff works when called from a tool while the agent streams. Fallback: move it to a `/preview` command.
- [ ] `mdd` renders correctly after pi's stop in Ghostty. The kitty graphics protocol carries over.
- [ ] `mdd` missing or unsupported terminal (e.g. plain Terminal.app) gives a clear error before or after the handoff.
- [ ] Non-TUI modes (RPC/JSON/print) return an error naming the manual `mdd <path>` command.
- [ ] `stop/start` on the TUI from a custom component is a de facto seam, not a documented API. Keep it in one helper and re-check on pi upgrades.

## MVP Scope

**In:**

- Tool resolves the path and checks it is readable.
- TUI-mode guard and `mdd` lookup.
- Stop / spawn / start handoff.
- Error reporting with `mdd` stderr.
- Delete `marked` code and dependency.

**Out:**

- Herdr panes and Ghostty windows.
- Terminal-emulator detection.
- Inline images in the pi transcript.
- `mdd --headless` and the tile protocol.
- Slash command or keybinding.

## Not Doing (and Why)

- Herdr/Ghostty launching — the in-place handoff needs no terminal-specific code.
- SIGTSTP suspend — needs manual `fg`; the TUI stop/start pair returns on its own.
- Browser HTML fallback — removed fully, as requested.
- Inline transcript images — static; loses mdd's TUI.
- `--headless` port of mddog's Claude Code plugin — large build for little gain over a pane.

## Open Questions

- Whether the tool call can open `ctx.ui.custom` while the agent streams, or the handoff needs a `/preview` command.
- Behavior when `mdd` is absent: fail before stopping the TUI (preferred).
