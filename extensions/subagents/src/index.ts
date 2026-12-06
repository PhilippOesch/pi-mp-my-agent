/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import * as path from "node:path";
import {
  CONFIG_DIR_NAME,
  type ExtensionAPI,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { registerAwareness } from "./discovery/awareness.ts";
import { loadConfig } from "../../shared/config.ts";
import { setTraceEnabled, shutdownAgents } from "./runner/agentRunner.ts";
import { SubagentDispatch } from "./strategy/dispatch.ts";
import { createTextResult } from "./result/result.ts";
import { renderCall, renderResult } from "./ui/render.ts";
import { SubagentParams } from "./schema/types.ts";

export default function (pi: ExtensionAPI) {
  registerAwareness(pi);
  pi.on("session_shutdown", () => shutdownAgents());

  pi.registerTool({
    name: "subagent",
    // Codemode does not forward nested onUpdate; keep orchestration visible.
    exposure: "model-only",
    label: "Subagent",
    description: [
      "Delegate tasks to specialized subagents with isolated context.",
      "Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
      `Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
      `To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
    ].join(" "),
    parameters: SubagentParams,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      // Read the package config on every call so trace mode can be toggled
      // without a reload. loadConfig() itself never rejects (it warns and
      // returns defaults), but a failure here must never break dispatch:
      // keep the previous flag and continue.
      let relayConfirm:
        ((title: string, message: string) => Promise<boolean>) | undefined;
      try {
        const config = await loadConfig();
        setTraceEnabled(config.subagents.trace);
        // Relay worker confirm dialogs only with a UI and with
        // subagents.approvalRelay enabled; otherwise the runner
        // auto-declines (today's behavior).
        if (ctx.hasUI && config.subagents.approvalRelay) {
          relayConfirm = (title, message) => ctx.ui.confirm(title, message);
        }
      } catch {
        /* keep previous trace flag; relay stays off */
      }

      const dispatch = new SubagentDispatch(
        ctx,
        params,
        signal,
        onUpdate,
        ctx.hasUI
          ? {
              available: true,
              confirm: (title, message) => ctx.ui.confirm(title, message),
            }
          : { available: false, confirm: async () => false },
        relayConfirm,
      );

      const outcome = await dispatch.execute();
      if (outcome.outcome === "success") {
        return outcome.result;
      }

      const terminate =
        outcome.outcome === "blocked" ? outcome.terminate : false;
      return createTextResult(outcome.context, outcome.text, [], terminate);
    },

    renderCall,
    renderResult,
  });
}
