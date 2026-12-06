import { describe, expect, it } from "vitest";
import type {
  AgentConfig,
  AgentIndex,
  AgentRegistry,
  AgentScope,
  AgentSource,
} from "./agents.ts";
import {
  SUBAGENT_ENV_MARKER,
  buildAwarenessSection,
  buildSpawnEnv,
  isSubagentProcess,
} from "./awareness.ts";

const agent = (
  name: string,
  source: AgentSource,
  description: string,
): AgentConfig => ({
  name,
  source,
  description,
  systemPrompt: `System prompt for ${name}.`,
  filePath: `/fake/agents/${name}.md`,
});

const fakeIndex = (agents: AgentConfig[]): AgentIndex => ({
  scope: "user",
  get: (name) => agents.find((a) => a.name === name),
  list: () => agents,
  sourceOf: (name) => agents.find((a) => a.name === name)?.source,
  projectDir: () => null,
  availabilityText: () =>
    agents.map((a) => `"${a.name}" (${a.source})`).join(", ") || "none",
  filterBy: (criteria) =>
    agents.filter(
      (a) =>
        (criteria.source === undefined || a.source === criteria.source) &&
        (criteria.requiresConfirmation === undefined ||
          a.requiresConfirmation === criteria.requiresConfirmation),
    ),
});

const makeRegistry = (agents: AgentConfig[]) => {
  const calls: Array<{ cwd: string; scope: AgentScope }> = [];
  const registry: AgentRegistry = {
    resolve: (cwd, scope) => {
      calls.push({ cwd, scope });
      return fakeIndex(agents);
    },
  };
  return { registry, calls };
};

describe("buildAwarenessSection", () => {
  it("lists user and package agents from the index", () => {
    const { registry, calls } = makeRegistry([
      agent("writer", "user", "Writes prose"),
      agent("reviewer", "package", "Reviews code"),
    ]);

    const section = buildAwarenessSection("/tmp/project", registry);

    expect(calls).toEqual([{ cwd: "/tmp/project", scope: "user" }]);
    expect(section).toContain("- writer (user): Writes prose");
    expect(section).toContain("- reviewer (package): Reviews code");
    // Project agents are outside the default scope, so a project-only fake
    // index would never be produced by scope "user"; the scope assertion above
    // is the guarantee.
  });

  it("keeps the guidance lines", () => {
    const { registry } = makeRegistry([
      agent("writer", "user", "Writes prose"),
    ]);

    const section = buildAwarenessSection("/tmp", registry);

    expect(section).toContain(
      "You are the main agent. Delegate to these subagents with the subagent tool:",
    );
    expect(section).toContain("specialist subagent over direct MCP calls");
    expect(section).toContain("including initial lookups");
    expect(section).toContain(
      "no suitable specialist exists or to recover from failed delegation",
    );
    expect(section).toContain(
      "verify consequential claims in PARTIAL/UNVERIFIED reports",
    );
    expect(section).toContain("complete read-only work directly");
    expect(section).toContain("inspect working-tree changes first");
    expect(section).toContain("Do not retry the child automatically");
  });

  it("hints at project agents with the agentScope opt-in and confirmation", () => {
    const { registry } = makeRegistry([
      agent("writer", "user", "Writes prose"),
    ]);

    const section = buildAwarenessSection("/tmp", registry)!;

    const hintLines = section
      .split("\n")
      .filter((line) => line.includes("agentScope"));
    expect(hintLines).toHaveLength(1);
    expect(hintLines[0]).toContain('agentScope: "both"');
    expect(hintLines[0]).toContain("confirmation");
    expect(hintLines[0]).toContain(".pi/agents");
  });

  it("contains no duplicated line", () => {
    const { registry } = makeRegistry([
      agent("writer", "user", "Writes prose"),
      agent("reviewer", "package", "Reviews code"),
    ]);

    const section = buildAwarenessSection("/tmp", registry)!;

    const lines = section.split("\n");
    expect(new Set(lines).size).toBe(lines.length);
  });

  it("returns undefined for an empty index", () => {
    const { registry } = makeRegistry([]);

    expect(buildAwarenessSection("/tmp", registry)).toBeUndefined();
  });
});

describe("isSubagentProcess", () => {
  it("is false without the marker and true with it", () => {
    expect(isSubagentProcess({})).toBe(false);
    expect(isSubagentProcess({ [SUBAGENT_ENV_MARKER]: "1" })).toBe(true);
  });
});

describe("buildSpawnEnv", () => {
  it("adds the marker without dropping existing variables", () => {
    const env = buildSpawnEnv({ PATH: "/bin" });

    expect(env[SUBAGENT_ENV_MARKER]).toBe("1");
    expect(env.PATH).toBe("/bin");
  });
});
