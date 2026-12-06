# Subagents Extension

Subagent tool for `pi`. Spawns a separate `pi --mode rpc` process per invocation so delegated work runs in an isolated context window.

## When you touch this code

Most changes fall into one branch. Start with the branch that matches your task, then read the named file(s).

- **Agent registry / agent file format** → `src/discovery/agents.ts` (`createAgentRegistry`, `AgentIndex`)
- **Spawning, streaming, model resolution** → `src/runner/agentRunner.ts`
- **Single / parallel / chain semantics** → `src/strategy/agentStrategy.ts`
- **Parameter schema or limits** → `src/schema/types.ts`
- **TUI output** → `src/ui/render.ts`, `src/result/format.ts`, `src/ui/ui.ts`

## Invariants to preserve

- The registry reads the disk on every `resolve`; there is no cache by design, so new agent files work without a reload.
- Name collisions resolve by precedence: project > user > package (`src/discovery/agents.ts`).
- A single malformed agent file must never break discovery for the rest of the directory (`src/discovery/agents.ts` swallows per-file errors).
- Dispatch, awareness, and the runner query the `AgentIndex`; no consumer re-merges or scans raw agent arrays.
- Awareness lists only the default dispatch scope (user + package) plus one hint line about project-local agents (`agentScope: "both"`); it never duplicates its header lines.
- `MAX_PARALLEL_TASKS = 8`, `MAX_CONCURRENCY = 4`.
- Parallel output per task is capped at `PER_TASK_OUTPUT_CAP` (50 KB); full output lives in tool details.
- Chain `{previous}` placeholder is capped at 4000 chars (`MAX_PREVIOUS_OUTPUT_CHARS`).
- In save mode, agents with `requiresConfirmation: true` require UI approval before running (`src/index.ts`).
- Project-local agents (`.pi/agents/*.md`) require interactive confirmation when `agentScope` is `"project"` or `"both"`.
- Model preference resolution order: first available entry in `models`, then `model`, then the dispatching session's model/thinking level.
- Trace mode is opt-in via the package config (`subagents.trace`), never default-on; traces are written to `<runDir>/session` via `--session-dir`, never into Pi's default session dir.
- The approval relay is default-on via the package config (`subagents.approvalRelay`): worker `confirm` dialogs surface in the main TUI as `[<agent>] <title>` and stay open until answered — never auto-resolved. Relay off or headless main session → confirm requests auto-decline, so gated commands block with the report-back reason. Non-confirm worker dialogs are auto-cancelled; fire-and-forget worker UI records are dropped.

## Agent file format

Agent definitions are Markdown with YAML frontmatter in `~/.pi/agent/agents/` or `.pi/agents/`:

```yaml
---
name: my-agent
description: What this agent does
tools: read, grep, bash # string or YAML list
skills: tdd, refactor # string or YAML list; loaded into the subagent even with --no-skills
model: provider/id # fallback single model
models: # ordered preference list
  - provider/id-a
  - provider/id-b
requiresConfirmation: true # save-mode gate
---
System prompt goes here.
```

`tools` accepts a comma-separated string or YAML list. `skills` accepts a comma-separated string or YAML list of skill names; the runner resolves them through Pi's built-in package manager and passes them as `--skill <path>` to the subagent process. `models` accepts a YAML list or a bare scalar (treated as one-element list). Comma-strings for `models` are intentionally **not** split.

### Skill rendering internals

To understand how `--skill` interacts with `--no-skills`, or why skills only render when the agent has a `read` or `bash` tool, see Pi's resource loader and system prompt builder in the installed package:

- `@earendil-works/pi-coding-agent/dist/core/resource-loader.js`
- `@earendil-works/pi-coding-agent/dist/core/system-prompt.js`
- `@earendil-works/pi-coding-agent/dist/core/skills.js`

## Verify changes

Run from `home/pi/agent/extensions/subagents/`:

```bash
npm test
npm run typecheck
npm run lint
npm run format:check
npm run circular
```

For a manual end-to-end check, invoke the tool from `pi`:

```text
Use scout to list the files in this directory
```

## Entry points

- `src/index.ts` registers the `subagent` tool, gates privileged/project-local agents, and dispatches each call through `SubagentDispatch`, which resolves the agent registry per call.
- `src/strategy/dispatch.ts` resolves the registry once per tool call (fresh disk read), runs the privileged/project gates via `filterBy`, and hands off to the strategy.
- `src/runner/agentRunner.ts` writes the agent's system prompt to a temp file, spawns `pi --mode rpc`, sends the task as a `prompt` command, streams RPC records, and cleans up in a `finally` block. On `agent_settled` the worker's stdin is closed for an orderly shutdown. With trace on, `--no-session` is replaced by `--session-dir <runDir>/session`, and the resolved trace path (`*_<sessionId>.jsonl`) lands in `SingleResult`, `manifest.json`, and the report footer.
- `src/strategy/agentStrategy.ts` implements `single`, `parallel`, and `chain`; parallel uses `mapLimit` from `../../../shared/utils.ts`.
