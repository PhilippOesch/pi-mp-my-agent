---
id: 2612132129
type: tasks
project: pi-mp-my-agent
status: active
created: 2026-12-13
updated: 2026-12-13
tags:
  - plan
  - extension
  - tool-rendering
audience: both
---

# Implementation Plan: Compact Tool Display

Source spec: Spec: Compact Tool Display — V1

## Overview

One new extension `compact-tool-display`. It registers a tool renderer resolver that wraps every tool call. Collapsed, a tool shows exactly two lines: `› tool args…` and `  Took 0.3s`. Expanded, rendering delegates to pi's default renderers with the icon `⌄` prepended to the title line. A live `Elapsed` timer redraws line 2 every second while a tool runs.

## Architecture Decisions

- **Resolver wraps `next()` for every tool name.** pi chains resolvers in extension load order (`runner.resolveToolRenderers`), then falls back to the registered tool's renderers. We return renderers for every tool, so all tools — built-in, MCP, unknown — take the same path.
- **Custom `Component` wrapper, not subclassing.** pi's `Component` is a structural interface (`render(width): string[]`, `invalidate()`). We build small wrapper objects that delegate and prepend the icon to the first rendered line. No imports from pi internals.
- **Own formatting helpers, own timer.** `formatToolCallWithArgs`, `formatToolDuration`, `startToolTimer`, and `toolTimerText` live in `dist/core/tools/render-utils` and are not exported. We reimplement the small parts we need (duration format, one-line args summary, interval timer driven by `context.invalidate()`).
- **Line 2 ownership: `renderResult`.** `renderCall` owns line 1 (icon + title + args summary) and starts the clock in `context.state`. `renderResult` owns line 2: `Elapsed` while partial, `Took` when final, omitted when no duration exists. Before the first result arrives, only line 1 shows.
- **Unknown tools get our own fallback.** Tools without default renderers (MCP, unregistered) currently fall into pi's raw-JSON path. Our resolver supplies them a call line and, expanded, pretty-printed JSON args plus full text output — close to pi's fallback, minus the 10-line preview hint.

## Task List

### Phase 1: Formatting helpers

- [x] Task 1: Duration and title formatting helpers with tests
    - Acceptance: `formatDuration` renders `0.3s`, `59.9s`, `1m 30s`, `2h 3m 4s`. `stateIcon` returns `›` collapsed, `⌄` expanded. `summarizeArgs` builds `key=value` pairs cut to a character limit, one line.
    - Verify: `npx vitest run extensions/compact-tool-display`
    - Files: `extensions/compact-tool-display/format.ts`, `extensions/compact-tool-display/format.test.ts`
    - Estimated scope: Small

### Checkpoint: Formatting

- [x] Helpers tested and passing

### Phase 2: Renderer resolver

- [x] Task 2: `renderCall` wrapper — icon line for all tools
    - Acceptance: Collapsed call renders one line: icon, tool name, args summary. Expanded call delegates to `next()` and prepends the icon to its first line; tools without default renderers get pretty-printed JSON args. Clock starts in `context.state` once execution starts.
    - Verify: `npx vitest run extensions/compact-tool-display` (fake `next()`, fake context, assert rendered lines)
    - Files: `extensions/compact-tool-display/index.ts`, `extensions/compact-tool-display/index.test.ts`
    - Estimated scope: Small

- [x] Task 3: `renderResult` wrapper — single duration line, live timer
    - Acceptance: Collapsed result renders exactly one line: `  Elapsed 12.3s` while partial (redrawn every second via `context.invalidate()`), `  Took 0.3s` when final, nothing when no duration. Expanded result delegates to `next()` unchanged. Timer interval stored in `context.state` and cleared when the result is final or the view is expanded.
    - Verify: `npx vitest run extensions/compact-tool-display` (fake timers for the redraw cycle)
    - Files: `extensions/compact-tool-display/index.ts`, `extensions/compact-tool-display/index.test.ts`
    - Estimated scope: Medium

### Checkpoint: Resolver

- [x] Resolver unit tests pass; no timer leaks under fake timers

### Phase 3: Wiring and end-to-end

- [x] Task 4: Register extension in package and verify end-to-end
    - Acceptance: `package.json` lists the extension under `pi.extensions`; `files` already ships `extensions`. `npm run check` passes. Manual `/reload` in Pi: a bash call shows two collapsed lines with `›`, expands on click to default content with `⌄`, an MCP/unknown tool shows the same two-line shape.
    - Verify: `npm run check`, then manual `/reload` check
    - Files: `package.json`, `extensions/compact-tool-display/index.ts`
    - Estimated scope: Small

### Checkpoint: Complete

- [ ] All spec success criteria met — pending the manual `/reload` verification by the user
- [ ] Ready for review

## Implementation Notes

- Feature commits: `6a30682` (formatting helpers), `c229da9` (call renderer), `24a9546` (result renderer), `c444bfc` (extension registration). 27 vitest tests, all green.
- Follow-up commits: `cf8c909` prettier-formatted `ci.yml` (pre-existing `format:check` failure on main, user approved), `e543816` excluded the agent-context vault from prettier (MCP-written markdown is not prettier-formatted and never will be), `0392b2b` committed the local agent-context store (`.agent-context.json` + spec + plan).
- `npm run check` passes fully. The manual `/reload` verification in a running Pi session is the only open item.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| `Text` wraps long args summaries into extra lines | Medium | Pre-truncate the summary with pi-tui's `truncateToWidth` (already used in editor-surface) so line 1 stays one line |
| Stale timer after `/reload` during a running tool | Low | Timer lives in `context.state` and is cleared on final or expanded; a stale partial timer only calls `invalidate` on a dead row until it fires once — same exposure as pi's own shell timer |
| Unknown-tool expanded view diverges slightly from pi's fallback (no `… N more lines` hint) | Low | Documented divergence; collapsed is the two-line target anyway |
| Another package extension registers a resolver after ours and skips `next()` | Low | Resolvers chain; our extension is last in `pi.extensions` load order so we wrap whatever others produce |

## Open Questions

- None. Behavior while running with no result yet: only line 1 shows until the first partial result arrives (spec's two-line promise holds from the first output update).
