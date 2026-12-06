/**
 * Shared confirmation gate for tool calls.
 *
 * Registers a `tool_call` handler that asks the user to approve matching
 * tool calls via `ctx.ui.confirm()`. Extensions can check afterwards whether
 * a specific call was approved with `isConfirmedByGate()`.
 *
 * The record of approved calls lives on `globalThis` (under a Symbol.for
 * registry key) so it survives module reloads and is shared between gate
 * instances. Symbol.for is load-bearing: pi loads every extension with
 * moduleCache: false, so each importer evaluates this file separately and a
 * plain Symbol(desc) would mint a unique key per evaluation, splitting the
 * record between the gate and its consumers (e.g. read-mode-toggle).
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";

export interface ConfirmationGateOptions {
  /** Tool names the gate applies to. Calls to other tools pass through. */
  tools: readonly string[];
  /**
   * Return a preview string to ask for confirmation, or undefined to pass
   * the call through without asking.
   */
  match: (event: ToolCallEvent) => string | undefined;
  /** Title of the confirmation dialog. */
  title: string;
  /** Block reason shown when no UI is available. */
  headlessReason?: string;
}

const CONFIRMED_CALLS_KEY = Symbol.for("pi-mp-my-agent confirmed gate calls");
const DEFAULT_HEADLESS_REASON = "Cannot request permission without a UI";

function confirmedCalls(): Set<string> {
  const store = (globalThis as Record<symbol, unknown>)[CONFIRMED_CALLS_KEY] as
    Set<string> | undefined;
  if (store !== undefined) return store;
  const fresh = new Set<string>();
  (globalThis as Record<symbol, unknown>)[CONFIRMED_CALLS_KEY] = fresh;
  return fresh;
}

export function registerConfirmationGate(
  pi: ExtensionAPI,
  options: ConfirmationGateOptions,
): void {
  const tools = new Set(options.tools);

  pi.on(
    "tool_call",
    async (
      event: ToolCallEvent,
      ctx: ExtensionContext,
    ): Promise<undefined | { block: true; reason: string }> => {
      if (!tools.has(event.toolName)) return undefined;
      const preview = options.match(event);
      if (preview === undefined) return undefined;

      if (!ctx.hasUI) {
        return {
          block: true,
          reason: options.headlessReason ?? DEFAULT_HEADLESS_REASON,
        };
      }

      const ok = await ctx.ui.confirm(options.title, preview);
      if (!ok) {
        return { block: true, reason: "Declined by user" };
      }

      confirmedCalls().add(event.toolCallId);
      return undefined;
    },
  );
}

/** True when a confirmation gate already approved this exact call. */
export function isConfirmedByGate(toolCallId: string): boolean {
  return confirmedCalls().has(toolCallId);
}

/** Test helper: forget all recorded approvals. */
export function resetConfirmedCalls(): void {
  confirmedCalls().clear();
}
