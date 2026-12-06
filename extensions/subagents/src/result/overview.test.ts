import { describe, expect, it } from "vitest";
import {
  deriveOverview,
  type IconKind,
  type OverviewCounts,
} from "./overview.ts";
import {
  createEmptyUsage,
  EXIT_CODE,
  type SingleResult,
} from "../schema/types.ts";

const makeResult = (overrides: Partial<SingleResult> = {}): SingleResult => ({
  agent: "agent",
  agentSource: "user",
  task: "task",
  exitCode: EXIT_CODE.SUCCESS,
  messages: [],
  stderr: "",
  usage: createEmptyUsage(),
  ...overrides,
});

interface Case {
  name: string;
  mode: "chain" | "parallel";
  totalSteps?: number;
  results: SingleResult[];
  iconKind: IconKind;
  counts: OverviewCounts;
}

describe("deriveOverview", () => {
  const cases: Case[] = [
    {
      name: "chain: all steps success → success",
      mode: "chain",
      totalSteps: 2,
      results: [makeResult({ step: 1 }), makeResult({ step: 2 })],
      iconKind: "success",
      counts: { success: 2, failed: 0, running: 0, queued: 0 },
    },
    {
      name: "chain: a running step → waiting",
      mode: "chain",
      totalSteps: 2,
      results: [
        makeResult({ step: 1 }),
        makeResult({ step: 2, exitCode: EXIT_CODE.RUNNING, phase: "thinking" }),
      ],
      iconKind: "waiting",
      counts: { success: 1, failed: 0, running: 1, queued: 0 },
    },
    {
      name: "chain: a failed step → error",
      mode: "chain",
      totalSteps: 2,
      results: [
        makeResult({ step: 1 }),
        makeResult({
          step: 2,
          exitCode: EXIT_CODE.FAILED,
          stopReason: "error",
        }),
      ],
      iconKind: "error",
      counts: { success: 1, failed: 1, running: 0, queued: 0 },
    },
    {
      name: "chain: early stop with all-success steps → error",
      mode: "chain",
      totalSteps: 3,
      results: [makeResult({ step: 1 }), makeResult({ step: 2 })],
      iconKind: "error",
      counts: { success: 2, failed: 0, running: 0, queued: 0 },
    },
    {
      name: "chain: totalSteps defaults to results.length",
      mode: "chain",
      results: [makeResult({ step: 1 })],
      iconKind: "success",
      counts: { success: 1, failed: 0, running: 0, queued: 0 },
    },
    {
      name: "chain: running result with error stopReason still counts as running",
      mode: "chain",
      totalSteps: 1,
      results: [
        makeResult({
          exitCode: EXIT_CODE.RUNNING,
          phase: "failed",
          stopReason: "error",
        }),
      ],
      iconKind: "waiting",
      counts: { success: 0, failed: 0, running: 1, queued: 0 },
    },
    {
      name: "parallel: distinguishes running from queued",
      mode: "parallel",
      results: [
        makeResult({ exitCode: EXIT_CODE.RUNNING, phase: "thinking" }),
        makeResult({ exitCode: EXIT_CODE.RUNNING, phase: "queued" }),
      ],
      iconKind: "waiting",
      counts: { success: 0, failed: 0, running: 1, queued: 1 },
    },
    {
      name: "parallel: failed task without running → partialFail",
      mode: "parallel",
      results: [
        makeResult(),
        makeResult({ exitCode: EXIT_CODE.SUCCESS, stopReason: "aborted" }),
      ],
      iconKind: "partialFail",
      counts: { success: 1, failed: 1, running: 0, queued: 0 },
    },
    {
      name: "parallel: all tasks success → success",
      mode: "parallel",
      results: [makeResult(), makeResult(), makeResult()],
      iconKind: "success",
      counts: { success: 3, failed: 0, running: 0, queued: 0 },
    },
    {
      name: "parallel: mixed done, running, and queued counts",
      mode: "parallel",
      results: [
        makeResult(),
        makeResult({ exitCode: EXIT_CODE.FAILED, stopReason: "error" }),
        makeResult({ exitCode: EXIT_CODE.RUNNING, phase: "tool" }),
        makeResult({ exitCode: EXIT_CODE.RUNNING, phase: "queued" }),
        makeResult({ exitCode: EXIT_CODE.RUNNING, phase: "queued" }),
      ],
      iconKind: "waiting",
      counts: { success: 1, failed: 1, running: 1, queued: 2 },
    },
    {
      name: "parallel: queued-only pending state → waiting",
      mode: "parallel",
      results: [
        makeResult(),
        makeResult({ exitCode: EXIT_CODE.RUNNING, phase: "queued" }),
      ],
      iconKind: "waiting",
      counts: { success: 1, failed: 0, running: 0, queued: 1 },
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      expect(
        deriveOverview(c.results, {
          mode: c.mode,
          ...(c.totalSteps !== undefined ? { totalSteps: c.totalSteps } : {}),
        }),
      ).toEqual({ iconKind: c.iconKind, counts: c.counts });
    });
  }
});
