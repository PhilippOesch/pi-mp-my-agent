/**
 * Subagent awareness — inject the discovered agent list into the system prompt
 * so the main agent knows which subagents it can delegate to.
 *
 * Skipped inside spawned subagent processes: AgentRunner marks children with
 * the PI_SUBAGENT env var (inherited by nested spawns), and the hook checks it
 * so subagents neither pay the token cost nor try to re-delegate.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createAgentRegistry,
  type AgentConfig,
  type AgentRegistry,
} from "./agents.ts";

export const SUBAGENT_ENV_MARKER = "PI_SUBAGENT";

export function buildSpawnEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, [SUBAGENT_ENV_MARKER]: "1" };
}

export function isSubagentProcess(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(env[SUBAGENT_ENV_MARKER]);
}

export function buildAwarenessSection(
  cwd: string,
  registry: AgentRegistry = createAgentRegistry(),
): string | undefined {
  // Default dispatch scope: user + package agents. Mirrors what the subagent
  // tool accepts without opt-in, so the prompt never advertises agents that
  // default dispatch would reject.
  const index = registry.resolve(cwd, "user");
  const agents = index.list();
  if (agents.length === 0) return undefined;

  const lines = agents
    .map((a: AgentConfig) => `- ${a.name} (${a.source}): ${a.description}`)
    .join("\n");

  return [
    "You are the main agent. Delegate to these subagents with the subagent tool:",
    lines,
    'Project-local agents (.pi/agents) are not listed. Pass agentScope: "both" to the subagent tool to enable them; they ask for confirmation.',
    "Prefer an available specialist subagent over direct MCP calls when it covers the task, including initial lookups. Use direct MCP when no suitable specialist exists or to recover from failed delegation.",
    "On subagent failure, honor user cancellation. Otherwise recover without waiting for the user when possible: verify consequential claims in PARTIAL/UNVERIFIED reports; if no usable report, complete read-only work directly. For potentially write-capable work, inspect working-tree changes first. Do not retry the child automatically.",
  ].join("\n");
}

export function registerAwareness(pi: ExtensionAPI): void {
  pi.on("before_agent_start", async (event, ctx) => {
    if (isSubagentProcess()) return undefined;
    const section = buildAwarenessSection(ctx.cwd);
    if (!section) return undefined;
    // Mutate prompt sections instead of returning `systemPrompt`: Pi records
    // section deltas in the transcript, so the injection survives export/share.
    event.systemPromptOptions.sections["subagent_orchestration"] = section;
    return undefined;
  });
}
