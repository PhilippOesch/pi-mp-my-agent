# LSP Extension

Three read-only tools backed by real language servers — `lsp_diagnostics`
(errors/warnings for a file or directory), `lsp_find_references`
(workspace-wide usages of the symbol at a position), `lsp_symbols` (document
outline and workspace symbol search) — plus the `/lsp` command
(`/lsp status`, `/lsp install <serverId>`). Catalog-driven: the builtin
catalog plus `lsp.servers` config entries resolve once per session into one
`LspManager`; nothing spawns until the first matching tool call. User-facing
behavior and the config format: `README.md`, section "## LSP tools".

## When you touch this code

- **JSON-RPC framing (Content-Length headers, incremental decoding)** → `jsonrpc.ts`
- **Wire protocol: initialize, requests, document sync, publishDiagnostics** → `client.ts`
- **Process lifetime, spawn injection, error classes** → `manager.ts`
- **Catalog merge, per-file server resolution, PATH probe** → `catalog.ts`
- **Disk-to-server sync, languageId mapping, directory walker** → `document.ts`
- **Tool definitions, wait budgets, output rendering** → `tools.ts`
- **`/lsp status` and `/lsp install`** → `commands.ts`
- **Schemas and tool parameter types** → `types.ts`

Tests sit beside each source file (`*.test.ts`); every spawn in them goes
through `fixtures/fake-server.mjs`.

## Adding a builtin server

Add an entry to `BUILTIN_CATALOG` in `catalog.ts`. Fields
(`BuiltinServerSchema` in `types.ts`): `id`, `displayName`, `command` (argv;
the first element must be the binary `isBinaryOnPath` probes), `extensions`
(case-insensitive match on the file extension), optional `installRecipe`
(run by `/lsp install`). Config-only servers need no code change — the
`lsp.servers` config entry is enough (see the README section above).

## Testing model

- Every test talks to `fixtures/fake-server.mjs`, seeded through env vars
  pointing at JSON files: `FAKE_LSP_DIAGNOSTICS`, `FAKE_LSP_REFERENCES`,
  `FAKE_LSP_SYMBOLS`, `FAKE_LSP_WORKSPACE_SYMBOLS`. Late/slow behavior comes
  from `FAKE_LSP_PUBLISH_DELAY_MS` and `FAKE_LSP_RESPONSE_DELAY_MS`. The
  fixture's header comment documents every knob.
- Never make a test depend on a real server binary, the network, or
  machine state.
- Process-leak discipline: every spawned child lands in the module-wide
  `allChildren` array; a module-wide `afterAll` kills anything still
  running. Copy that sweep pattern (`waitForExit` in `tools.test.ts`).

## Invariants to preserve

- The initialize handshake declares `textDocument.publishDiagnostics`:
  real servers gate their diagnostics push on it
  (typescript-language-server never publishes without it). The fixture
  cannot reproduce that gate — `client.test.ts` pins the declared shape.
- Diagnostics waits are event-driven with budgets: per-file settle 10 s
  (`DIAGNOSTICS_WAIT_MS`), shared deadline 30 s per call
  (`DIAGNOSTICS_TOTAL_WAIT_MS`), both injectable in `tools.ts`. A stored
  payload resolves immediately; the budget only bounds a late publisher.
  `FAKE_LSP_PUBLISH_DELAY_MS` exists to pin that late-publish behavior.
- One client per server id, cached for the whole session: lazy spawn on the
  first matching call, no idle reaping by design. `disposeAll` runs on
  `session_shutdown`, with a `process.once("exit")` fallback for abrupt
  ends.
- No new runtime dependencies — JSON-RPC framing is hand-rolled in
  `jsonrpc.ts`. No `any`, no enums; unknown wire input is narrowed at the
  decoder/client boundary.
- Error messages name the fix: `/lsp install <id>` when the entry has an
  `installRecipe`, otherwise the entry's `manualInstallHint`
  (`manager.ts` error classes).
- Tool input lines are 1-based, wire positions 0-based; `tools.ts` is the
  only conversion site.

## Verify changes

Run from the repo root (the module shares the root configs):

```bash
npx vitest run extensions/lsp
npm run check
```

For a manual end-to-end check, reload Pi (`/reload`) and exercise
`lsp_diagnostics`, `lsp_find_references`, `lsp_symbols`, and `/lsp status`.

## Entry points

- `index.ts` builds the session (`createLspManager`), registers the three
  tools and the `/lsp` command, and owns the shutdown wiring.
