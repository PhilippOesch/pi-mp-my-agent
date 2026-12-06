import { describe, expect, it, vi } from "vitest";
import { strategies } from "./agentStrategy.ts";
import { runAgent } from "../runner/agentRunner.ts";
import * as sharedUtils from "../../../shared/utils.ts";
import {
  EXIT_CODE,
  MAX_CONCURRENCY,
  MAX_PARALLEL_TASKS,
  type SingleResult,
  type SubAgentToolContext,
  type SubagentDetails,
  type SubagentInvocation,
  type SubagentSession,
} from "../schema/types.ts";
import type { AgentIndex } from "../discovery/agents.ts";
import type { Message } from "@earendil-works/pi-ai";
import type { ClassifiedParams } from "../schema/validation.ts";

vi.mock("../runner/agentRunner.ts");
vi.mock("../../../shared/utils.ts", async (importOriginal) => {
  const original = await importOriginal<typeof sharedUtils>();
  return {
    ...original,
    mapLimit: vi.fn(original.mapLimit),
  };
});

const makeSuccess = (
  agent: string,
  text: string,
  overrides: Partial<SingleResult> = {},
): SingleResult =>
  ({
    agent,
    agentSource: "user",
    task: "task",
    exitCode: EXIT_CODE.SUCCESS,
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text }],
      } as unknown as Message,
    ],
    stderr: "",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      contextTokens: 0,
      turns: 0,
    },
    ...overrides,
  }) as SingleResult;

const makeFailure = (
  agent: string,
  reason: string,
  overrides: Partial<SingleResult> = {},
): SingleResult => ({
  agent,
  agentSource: "user",
  task: "task",
  exitCode: EXIT_CODE.FAILED,
  messages: [],
  stderr: reason,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    contextTokens: 0,
    turns: 0,
  },
  ...overrides,
});

const stubContext = (): SubAgentToolContext => ({
  index: {
    scope: "user",
    get: () => undefined,
    list: () => [],
    sourceOf: () => undefined,
    projectDir: () => null,
    availabilityText: () => "none",
    filterBy: () => [],
  } satisfies AgentIndex,
  session: {
    cwd: "/tmp",
    agentDir: "/tmp/agent",
    dispatchDefaults: {},
    availableModels: [],
    projectTrusted: true,
  } satisfies SubagentSession,
  invocation: {
    mode: "single",
    requestedAgentNames: [],
    confirmProjectAgents: false,
  } satisfies SubagentInvocation,
  details: {
    make: (results: SingleResult[]) =>
      ({
        mode: "single",
        agentScope: "user",
        projectAgentsDir: null,
        results,
      }) as SubagentDetails,
  },
});

describe("strategies.single", () => {
  it("returns final output on success", async () => {
    vi.mocked(runAgent).mockResolvedValueOnce(makeSuccess("a", "done"));
    const result = await strategies.single(
      {} as Parameters<typeof strategies.single>[0],
      stubContext(),
      { kind: "single", agent: "a", task: "t" } as ClassifiedParams,
    );
    expect((result.content[0] as { text: string }).text).toBe("done");
    expect(result.terminate).toBe(false);
  });

  it("marks opaque toolUse failure without suppressing parent recovery", async () => {
    vi.mocked(runAgent).mockResolvedValueOnce(
      makeFailure("a", "", {
        stopReason: "toolUse",
        reportPath: "/runs/a/report.md",
      }),
    );
    const result = await strategies.single(
      {} as Parameters<typeof strategies.single>[0],
      stubContext(),
      { kind: "single", agent: "a", task: "t" } as ClassifiedParams,
    );
    const output = (result.content[0] as { text: string }).text;
    expect(output).toContain(
      "Agent failed: Child failed (exit code: 1; stopReason: toolUse)",
    );
    expect(output).toContain("No completed assistant text available.");
    expect(output).toContain("Persisted report: /runs/a/report.md");
    expect(result.terminate).toBe(false);
    expect(result.isError).toBe(true);
  });
});

describe("strategies.parallel", () => {
  it("rejects more than MAX_PARALLEL_TASKS tasks", async () => {
    // Use a literal count so the test fails if the source constant is raised.
    const tasks = Array.from({ length: 9 }, (_, i) => ({
      agent: `a${i}`,
      task: `t${i}`,
    }));
    const result = await strategies.parallel(
      {} as Parameters<typeof strategies.parallel>[0],
      stubContext(),
      { kind: "parallel", tasks } as ClassifiedParams,
    );
    expect(runAgent).not.toHaveBeenCalled();
    expect((result.content[0] as { text: string }).text).toContain(
      "Too many parallel tasks",
    );
    expect((result.content[0] as { text: string }).text).toContain(
      String(MAX_PARALLEL_TASKS),
    );
  });

  it("passes MAX_CONCURRENCY to mapLimit", async () => {
    vi.mocked(runAgent).mockResolvedValue(makeSuccess("a", "ok"));
    const tasks = [
      { agent: "a1", task: "t1" },
      { agent: "a2", task: "t2" },
    ];
    await strategies.parallel(
      {} as Parameters<typeof strategies.parallel>[0],
      stubContext(),
      { kind: "parallel", tasks } as ClassifiedParams,
    );
    expect(sharedUtils.mapLimit).toHaveBeenCalledWith(
      tasks,
      MAX_CONCURRENCY,
      expect.any(Function),
    );
  });

  it("keeps failed report pointers visible when parallel output is capped", async () => {
    vi.mocked(runAgent).mockResolvedValueOnce(
      makeFailure("a", "", {
        reportPath: "/runs/a/report.md",
        messages: makeSuccess("a", "x".repeat(60_000)).messages,
      }),
    );
    const result = await strategies.parallel(
      {} as Parameters<typeof strategies.parallel>[0],
      stubContext(),
      { kind: "parallel", tasks: [{ agent: "a", task: "t" }] },
    );
    const output = (result.content[0] as { text: string }).text;
    expect(output).toContain("Persisted report: /runs/a/report.md");
    expect(output).toContain("bytes omitted");
    expect(result.isError).toBe(true);
  });

  it("summarizes parallel results", async () => {
    vi.mocked(runAgent)
      .mockResolvedValueOnce(makeSuccess("a", "ok"))
      .mockResolvedValueOnce(
        makeFailure("b", "", {
          stopReason: "error",
          errorMessage: "Subagent exceeded 30s deadline",
          messages: makeSuccess("b", "usable findings").messages,
          reportPath: "/runs/b/report.md",
        }),
      );
    const result = await strategies.parallel(
      {} as Parameters<typeof strategies.parallel>[0],
      stubContext(),
      {
        kind: "parallel",
        tasks: [
          { agent: "a", task: "t1" },
          { agent: "b", task: "t2" },
        ],
      } as ClassifiedParams,
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("Parallel: 1/2 succeeded");
    expect(text).toContain("### [a] completed");
    expect(text).toContain("### [b] failed");
    expect(text).toContain("Subagent exceeded 30s deadline");
    expect(text).toContain("PARTIAL/UNVERIFIED completed assistant text");
    expect(text).toContain("usable findings");
    expect(text).toContain("Persisted report: /runs/b/report.md");
    expect(result.isError).toBe(true);
    expect(result.terminate).toBe(false);
  });
});

describe("strategies.chain", () => {
  it("replaces {previous} with prior output", async () => {
    vi.mocked(runAgent)
      .mockResolvedValueOnce(makeSuccess("a", "step-one"))
      .mockResolvedValueOnce(makeSuccess("b", "step-two"));
    await strategies.chain(
      {} as Parameters<typeof strategies.chain>[0],
      stubContext(),
      {
        kind: "chain",
        chain: [
          { agent: "a", task: "first" },
          { agent: "b", task: "second {previous}" },
        ],
      } as ClassifiedParams,
    );
    expect(runAgent).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      "b",
      "second step-one",
      undefined,
      2,
      undefined,
      undefined,
    );
  });

  it("truncates {previous} to 4000 chars with literal marker", async () => {
    const longOutput = "x".repeat(5000);
    vi.mocked(runAgent)
      .mockResolvedValueOnce(
        makeSuccess("a", longOutput, { reportPath: "/private/run/report.md" }),
      )
      .mockResolvedValueOnce(makeSuccess("b", "ok"));
    await strategies.chain(
      {} as Parameters<typeof strategies.chain>[0],
      stubContext(),
      {
        kind: "chain",
        chain: [
          { agent: "a", task: "first" },
          { agent: "b", task: "second {previous}" },
        ],
      } as ClassifiedParams,
    );
    const secondTask = vi.mocked(runAgent).mock.calls[1]?.[2] as string;
    expect(secondTask).toContain("x".repeat(4000));
    expect(secondTask).toContain(
      "Read the previous step's report for the complete handoff: /private/run/report.md",
    );
  });

  it("stops chain on first failure with an error result", async () => {
    vi.mocked(runAgent)
      .mockResolvedValueOnce(makeSuccess("a", "ok"))
      .mockResolvedValueOnce(
        makeFailure("b", "bad", {
          messages: makeSuccess("b", "partial handoff").messages,
          reportPath: "/runs/b/report.md",
        }),
      );
    const result = await strategies.chain(
      {} as Parameters<typeof strategies.chain>[0],
      stubContext(),
      {
        kind: "chain",
        chain: [
          { agent: "a", task: "first" },
          { agent: "b", task: "second" },
        ],
      } as ClassifiedParams,
    );
    expect(runAgent).toHaveBeenCalledTimes(2);
    const output = (result.content[0] as { text: string }).text;
    expect(output).toContain("Chain stopped at step 2 (b)");
    expect(output).toContain("PARTIAL/UNVERIFIED completed assistant text");
    expect(output).toContain("partial handoff");
    expect(output).toContain("Persisted report: /runs/b/report.md");
    expect(result.terminate).toBe(false);
    expect(result.isError).toBe(true);
  });

  it("does not start another chain step after cancellation and keeps completed results", async () => {
    const controller = new AbortController();
    vi.mocked(runAgent).mockImplementationOnce(async () => {
      controller.abort();
      return makeSuccess("a", "saved", { reportPath: "/private/a/report.md" });
    });
    const result = await strategies.chain(
      {} as Parameters<typeof strategies.chain>[0],
      stubContext(),
      {
        kind: "chain",
        chain: [
          { agent: "a", task: "first" },
          { agent: "b", task: "second" },
        ],
      },
      controller.signal,
    );
    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
    expect((result.details as SubagentDetails).results[0]?.reportPath).toBe(
      "/private/a/report.md",
    );
  });

  it("passes previous output literally, including replacement syntax", async () => {
    vi.mocked(runAgent)
      .mockResolvedValueOnce(makeSuccess("a", "$& $` $'"))
      .mockResolvedValueOnce(makeSuccess("b", "done"));
    await strategies.chain(
      {} as Parameters<typeof strategies.chain>[0],
      stubContext(),
      {
        kind: "chain",
        chain: [
          { agent: "a", task: "first" },
          { agent: "b", task: "Read {previous}" },
        ],
      },
    );
    expect(vi.mocked(runAgent).mock.calls[1]?.[2]).toBe("Read $& $` $'");
  });
});
