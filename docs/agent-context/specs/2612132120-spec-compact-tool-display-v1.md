---
id: 2612132120
type: specs
project: pi-mp-my-agent
status: active
created: 2026-12-13
updated: 2026-12-13
tags:
    - spec
    - extension
    - tool-rendering
audience: both
---

# Spec: Compact Tool Display — V1

Status: approved

## Objective

Collapsed tool calls show exactly two lines in the transcript. Everything else stays hidden until expanded. The title line always starts with a state icon: `›` when collapsed, `⌄` when expanded.

```
› bash ls -la
  Took 0.3s
```

- Line 1: state icon, tool name, short args summary, cut to terminal width.
- Line 2: duration, indented two cells to align with the tool name. `Elapsed 12.3s` live while running, `Took 0.3s` once finished. If no duration exists (call never ran), omit line 2.
- Applies to all tools: built-in, extension-registered, and MCP.
- Expanded view keeps pi's default content: full args and full output. The icon is prepended to pi's default title line; nothing else changes.
- Click-to-expand keeps working (pi wraps renderer output in a mouse region already).

## Tech Stack

- One new TypeScript extension in this Pi package. No new dependencies.
- Uses `ctx.ui.registerToolRenderer` with a resolver that wraps `next()`.

## Commands

```
Install: npm install
Format:  npm run format
Check:   npm run check
Manual:  reload Pi with /reload, run a tool call, verify lines and icon
```

## Project Structure

```
extensions/compact-tool-display/index.ts  → new extension
package.json                               → add to pi.extensions and files
```

## Code Style

Follow the existing extensions. Default-exported factory. Short functions. Example of the target output:

```ts
// collapsed render must produce exactly this shape
["› bash ls -la", "  Took 0.3s"];
```

## Testing Strategy

- Vitest, test file colocated with the extension.
- Unit-test the collapsed formatting: two lines, icon per state, args truncation, duration formatting, no-duration case.
- Test the resolver: collapsed path replaces the result preview with one line, expanded path delegates to `next()` and prepends the icon.

## Boundaries

- Always: run `npm run check` before done. Keep the package portable.
- Ask first: new dependencies, changes to shared modules.
- Never: render more than two lines collapsed. Edit pi internals or node_modules.

## Success Criteria

- Every tool — bash, read, MCP, unknown — shows exactly two content lines when collapsed.
- The title line starts with `›` when collapsed and `⌄` when expanded.
- A running tool redraws line 2 every second and clears its timer when the result is final.
- A finished tool shows `Took <duration>` on line 2.
- Expanded rendering matches pi's default content, with the icon prepended.
- No interval leaks after a result is final or after `/reload`.
- `npm run check` passes.

## Out of Scope (Deferred)

- Config toggle in the shared config file.
- Per-tool custom summaries.
- Extra error text beyond the theme's error background tint.

## Decisions from Review

1. Live elapsed timer on line 2 while running: yes.
2. Errors: theme background tint only, no extra text.
3. Extension name: `compact-tool-display`.
4. Icon pair: `›` collapsed, `⌄` expanded.
