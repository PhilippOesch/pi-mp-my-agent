# Subagents Glossary

## Collapsible

The UI module that turns a list of pre-rendered rows into a display block. It owns the collapsed/expanded switch for row lists, the maximum number of visible rows in collapsed form, the skipped-rows counter, always-visible footer rows (usage lines), and the "(Ctrl+O to expand)" hint. Callers render rows and state their cap; the module decides what is visible. `src/ui/collapsible.ts`.

## ResultsOverview

The pure derivation module for a collection of sub-agent results: `deriveOverview(results, opts)` → `{ iconKind, counts }`. It owns the shared success predicate (`!RUNNING && !isFailedResult`), the running/queued distinction, and the per-mode icon-kind rule (chain: waiting/success/error; parallel: waiting/partialFail/success). No theme, no strings. The strategy layer consumes counts for model-facing update text; the ui layer maps `iconKind` to themed characters. `src/result/overview.ts`.

## SubagentDispatch

The module that orchestrates a single subagent tool invocation. It owns parameter validation, confirmation gating, strategy selection, and result assembly. `src/index.ts` is a thin adapter that registers the tool and delegates execution to `SubagentDispatch`.

## AgentRunner

The module that runs one subagent by building the `pi` CLI invocation, writing the temporary system prompt file, and assembling the `SingleResult`. It depends on a `SubagentProcessAdapter` for the actual process execution.

## SubagentProcessAdapter

The seam around spawning a subagent `pi` process. The production adapter uses `child_process.spawn` and exposes a JSONL stdin writer (`SubagentRecordWriter`: write one record per LF-terminated line; `end()` closes stdin for an orderly RPC shutdown). Tests substitute an in-memory adapter that emits stdout lines, stderr, exit codes, and errors, and captures written records.
