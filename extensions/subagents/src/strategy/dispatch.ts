/**
 * SubagentDispatch - orchestrate a single subagent tool invocation.
 */

import { randomUUID } from "node:crypto";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import { ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  type AgentIndex,
  type AgentRegistry,
  type AgentScope,
  createAgentRegistry,
} from "../discovery/agents.ts";
import { isReadModeActive } from "../../../shared/utils.ts";
import { strategies } from "./agentStrategy.ts";
import { truncate } from "../result/format.ts";
import {
  type SingleResult,
  type SubAgentToolContext,
  type SubagentInvocation,
  type SubagentSession,
  type SubagentToolParams,
} from "../schema/types.ts";
import { classifyParams, type ValidationError } from "../schema/validation.ts";

export type ConfirmationAdapter = {
  available: boolean;
  confirm(title: string, message: string): Promise<boolean>;
};

export type DispatchOutcome =
  | { outcome: "success"; result: AgentToolResult<unknown> }
  | {
      outcome: "blocked";
      context: SubAgentToolContext;
      text: string;
      terminate: boolean;
    }
  | { outcome: "invalid"; context: SubAgentToolContext; text: string }
  | { outcome: "strategyError"; context: SubAgentToolContext; text: string };

export class SubagentDispatch {
  constructor(
    private ctx: ExtensionContext,
    private params: SubagentToolParams,
    private signal: AbortSignal | undefined,
    private onUpdate: AgentToolUpdateCallback<unknown> | undefined,
    private confirmation: ConfirmationAdapter,
    private relayConfirm?: (title: string, message: string) => Promise<boolean>,
    private registry: AgentRegistry = createAgentRegistry(),
  ) {}

  async execute(): Promise<DispatchOutcome> {
    const { session, invocation, index } = this.processConfig();
    const subAgentContext = this.buildSubAgentContext(
      index,
      session,
      invocation,
    );

    const classification = classifyParams(this.params);
    if (classification.kind === "invalid") {
      return {
        outcome: "invalid",
        context: subAgentContext,
        text: this.formatInvalidError(index, classification.error),
      };
    }

    const privilegedBlock = await this.checkPrivilegedGate(subAgentContext);
    if (privilegedBlock) return privilegedBlock;

    const projectBlock = await this.checkProjectGate(subAgentContext);
    if (projectBlock) return projectBlock;

    const strategy = strategies[invocation.mode];
    if (!strategy) {
      return {
        outcome: "strategyError",
        context: subAgentContext,
        text: `Invalid parameters. Available agents: ${index.availabilityText()}`,
      };
    }

    const result = await strategy(
      this.ctx,
      subAgentContext,
      classification,
      this.signal,
      this.onUpdate,
    );
    return { outcome: "success", result };
  }

  private processConfig(): {
    session: SubagentSession;
    invocation: SubagentInvocation;
    index: AgentIndex;
  } {
    const agentScope: AgentScope = this.params.agentScope ?? "user";
    const index = this.registry.resolve(this.ctx.cwd, agentScope);
    const dispatchDefaults = {
      model: this.ctx.model
        ? `${this.ctx.model.provider}/${this.ctx.model.id}`
        : undefined,
      thinkingLevel: this.ctx.thinkingLevel,
    };

    const session: SubagentSession = {
      cwd: this.ctx.cwd,
      agentDir: getAgentDir(),
      dispatchDefaults,
      availableModels: this.ctx.modelRegistry.getAvailable(),
      projectTrusted: this.ctx.isProjectTrusted(),
    };
    const invocation: SubagentInvocation = {
      mode: this.inferMode(this.params),
      requestedAgentNames: this.extractAgentNames(),
      confirmProjectAgents: this.params.confirmProjectAgents ?? true,
      totalSteps: this.params.chain?.length || this.params.tasks?.length || 1,
      invocationId: randomUUID(),
      timeoutSeconds: this.params.timeoutSeconds,
    };
    return { session, invocation, index };
  }

  private inferMode(params: SubagentToolParams) {
    const hasChain = (params.chain?.length ?? 0) > 0;
    const hasTasks = (params.tasks?.length ?? 0) > 0;
    return hasChain ? "chain" : hasTasks ? "parallel" : "single";
  }

  private buildSubAgentContext(
    index: AgentIndex,
    session: SubagentSession,
    invocation: SubagentInvocation,
  ): SubAgentToolContext {
    return {
      index,
      session,
      invocation,
      details: {
        make: (results: SingleResult[]) => ({
          mode: invocation.mode,
          agentScope: index.scope,
          projectAgentsDir: index.projectDir(),
          results,
          totalSteps: invocation.totalSteps,
        }),
      },
      relayConfirm: this.relayConfirm,
    };
  }

  private extractAgentNames(): string[] {
    const requestedAgentNames: string[] = [];
    if (this.params.chain)
      for (const step of this.params.chain)
        requestedAgentNames.push(step.agent);
    if (this.params.tasks)
      for (const t of this.params.tasks) requestedAgentNames.push(t.agent);
    if (this.params.agent) requestedAgentNames.push(this.params.agent);
    return requestedAgentNames;
  }

  private formatInvalidError(
    index: AgentIndex,
    error: ValidationError,
  ): string {
    switch (error.type) {
      case "invalidModeCount": {
        return `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${index.availabilityText()}`;
      }
    }
  }

  private async checkPrivilegedGate(
    subAgentContext: SubAgentToolContext,
  ): Promise<DispatchOutcome | null> {
    if (!isReadModeActive(this.ctx)) return null;

    // Intersect through the requested names so the dialog lists agents in
    // request order, not index order.
    const privileged = new Set(
      subAgentContext.index
        .filterBy({ requiresConfirmation: true })
        .map((a) => a.name),
    );
    const names = subAgentContext.invocation.requestedAgentNames
      .filter((name) => privileged.has(name))
      .join(", ");

    if (!names) return null;

    if (!this.confirmation.available) {
      return {
        outcome: "blocked",
        context: subAgentContext,
        text: "Cannot request permission without a UI. The subagent was blocked because the session is in save mode.",
        terminate: true,
      };
    }

    const preview =
      this.params.task ??
      this.params.tasks?.[0]?.task ??
      this.params.chain?.[0]?.task ??
      "";
    const shortPreview = truncate(preview, 120);
    const ok = await this.confirmation.confirm(
      "Run privileged subagent in save mode?",
      `Agents: ${names}\nTask preview: ${shortPreview || "(none)"}\n\nThis subagent can modify files. Approve?`,
    );
    if (!ok) {
      return {
        outcome: "blocked",
        context: subAgentContext,
        text: "Subagent blocked: the session is in save mode and the privileged subagent was not approved.",
        terminate: true,
      };
    }

    return null;
  }

  private async checkProjectGate(
    subAgentContext: SubAgentToolContext,
  ): Promise<DispatchOutcome | null> {
    if (!["project", "both"].includes(subAgentContext.index.scope)) return null;
    if (!subAgentContext.invocation.confirmProjectAgents) return null;
    if (!this.confirmation.available) return null;

    // Intersect through the requested names so the dialog lists agents in
    // request order, not index order.
    const project = new Set(
      subAgentContext.index.filterBy({ source: "project" }).map((a) => a.name),
    );
    const names = subAgentContext.invocation.requestedAgentNames
      .filter((name) => project.has(name))
      .join(", ");

    if (!names) return null;

    const dir = subAgentContext.index.projectDir() ?? "(unknown)";
    const ok = await this.confirmation.confirm(
      "Run project-local agents?",
      `Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
    );
    if (!ok) {
      return {
        outcome: "blocked",
        context: subAgentContext,
        text: "Canceled: project-local agents not approved.",
        terminate: false,
      };
    }

    return null;
  }
}
