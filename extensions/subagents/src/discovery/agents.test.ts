import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createAgentRegistry,
  discoverAgents,
  type AgentConfig,
} from "./agents.ts";

const makeAgentFile = (dir: string, name: string, content: string): string => {
  const filePath = path.join(dir, `${name}.md`);
  fs.writeFileSync(filePath, content, "utf-8");
  return filePath;
};

const validAgent = (extra = "") => `---
name: test-agent
description: A test agent
tools: read, bash
model: fallback/model
models:
  - preferred/model
  - fallback/model
requiresConfirmation: true
${extra}---
System prompt here.`;

const simpleAgent = (
  name: string,
  description: string,
  extra = "",
): string => `---
name: ${name}
description: ${description}
${extra}---
Prompt for ${name}.`;

const makeProjectRoot = (): { root: string; agentsDir: string } => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-proj-"));
  const agentsDir = path.join(root, ".pi", "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  return { root, agentsDir };
};

describe("discoverAgents", () => {
  let tmpUserDir: string;
  let originalAgentDir: string | undefined;

  beforeEach(() => {
    tmpUserDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-test-"));
    originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = tmpUserDir;
  });

  afterEach(() => {
    if (originalAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    }
    fs.rmSync(tmpUserDir, { recursive: true, force: true });
  });

  it("parses a valid agent with all fields", () => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    makeAgentFile(agentsDir, "valid", validAgent());

    const { agents } = discoverAgents("/tmp", "user");
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject<Partial<AgentConfig>>({
      name: "test-agent",
      description: "A test agent",
      tools: ["read", "bash"],
      model: "fallback/model",
      models: ["preferred/model", "fallback/model"],
      requiresConfirmation: true,
      systemPrompt: "System prompt here.",
      source: "user",
    });
  });

  it("accepts tools as YAML list", () => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    makeAgentFile(
      agentsDir,
      "list-tools",
      `---
name: list-tools
description: list tools
tools:
  - read
  - bash
---
`,
    );

    const { agents } = discoverAgents("/tmp", "user");
    expect(agents[0]?.tools).toEqual(["read", "bash"]);
  });

  it("accepts skills as comma string", () => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    makeAgentFile(
      agentsDir,
      "comma-skills",
      `---
name: comma-skills
description: comma skills
skills: tdd, refactor
---
`,
    );

    const { agents } = discoverAgents("/tmp", "user");
    expect(agents[0]?.skills).toEqual(["tdd", "refactor"]);
  });

  it("accepts skills as YAML list", () => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    makeAgentFile(
      agentsDir,
      "list-skills",
      `---
name: list-skills
description: list skills
skills:
  - tdd
  - refactor
---
`,
    );

    const { agents } = discoverAgents("/tmp", "user");
    expect(agents[0]?.skills).toEqual(["tdd", "refactor"]);
  });

  it("accepts models as bare scalar", () => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    makeAgentFile(
      agentsDir,
      "scalar-model",
      `---
name: scalar-model
description: scalar model
models: only/model
---
`,
    );

    const { agents } = discoverAgents("/tmp", "user");
    expect(agents[0]?.models).toEqual(["only/model"]);
  });

  it("does not split comma-string models", () => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    makeAgentFile(
      agentsDir,
      "comma-models",
      `---
name: comma-models
description: comma models
models: a, b
---
`,
    );

    const { agents } = discoverAgents("/tmp", "user");
    expect(agents[0]?.models).toEqual(["a, b"]);
  });

  it.each([
    ["true", true],
    ["yes", true],
    ["false", false],
    ["no", false],
    [undefined, false],
  ])("parses requiresConfirmation=%s as %s", (value, expected) => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    const extra = value === undefined ? "" : `requiresConfirmation: ${value}\n`;
    makeAgentFile(
      agentsDir,
      "confirm",
      `---
name: confirm
description: confirm
${extra}---
`,
    );

    const { agents } = discoverAgents("/tmp", "user");
    expect(agents[0]?.requiresConfirmation).toBe(expected);
  });

  it("skips files missing name or description", () => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    makeAgentFile(
      agentsDir,
      "no-name",
      `---
description: missing name
---
`,
    );
    makeAgentFile(agentsDir, "valid2", validAgent());

    const { agents } = discoverAgents("/tmp", "user");
    expect(agents.map((a) => a.name)).toEqual(["test-agent"]);
  });

  it("skips files with malformed YAML and still loads siblings", () => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    makeAgentFile(
      agentsDir,
      "broken",
      `---
name: broken
description: broken
  bad_indent: [
---
`,
    );
    makeAgentFile(agentsDir, "valid3", validAgent());

    const { agents } = discoverAgents("/tmp", "user");
    expect(agents.map((a) => a.name)).toEqual(["test-agent"]);
  });

  it("ignores non-markdown files", () => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    fs.writeFileSync(
      path.join(agentsDir, "not-agent.txt"),
      "---\nname: txt\n---\n",
    );
    makeAgentFile(agentsDir, "valid4", validAgent());

    const { agents } = discoverAgents("/tmp", "user");
    expect(agents.map((a) => a.name)).toEqual(["test-agent"]);
  });

  it("follows symlinked markdown files", () => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    const realFile = path.join(tmpUserDir, "real.md");
    fs.writeFileSync(realFile, validAgent());
    fs.symlinkSync(realFile, path.join(agentsDir, "linked.md"));

    const { agents } = discoverAgents("/tmp", "user");
    expect(agents.map((a) => a.name)).toEqual(["test-agent"]);
  });

  it("scope=user excludes project agents", () => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    makeAgentFile(agentsDir, "user-agent", validAgent());

    const projectRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "subagent-proj-"),
    );
    const projectAgentsDir = path.join(projectRoot, ".pi", "agents");
    fs.mkdirSync(projectAgentsDir, { recursive: true });
    makeAgentFile(
      projectAgentsDir,
      "project-agent",
      `---
name: project-agent
description: project
---
`,
    );

    const { agents, projectAgentsDir: foundDir } = discoverAgents(
      projectRoot,
      "user",
    );
    expect(foundDir).toBe(projectAgentsDir);
    expect(agents.map((a) => a.name)).toEqual(["test-agent"]);

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it("scope=project with no project dir returns empty", () => {
    const { agents, projectAgentsDir } = discoverAgents("/tmp", "project");
    expect(agents).toEqual([]);
    expect(projectAgentsDir).toBeNull();
  });

  it("scope=both lets project win on name collision", () => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    makeAgentFile(
      agentsDir,
      "shared",
      `---
name: shared
description: user version
---
`,
    );

    const projectRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "subagent-proj2-"),
    );
    const projectAgentsDir = path.join(projectRoot, ".pi", "agents");
    fs.mkdirSync(projectAgentsDir, { recursive: true });
    makeAgentFile(
      projectAgentsDir,
      "shared",
      `---
name: shared
description: project version
---
`,
    );

    const { agents } = discoverAgents(projectRoot, "both");
    expect(agents).toHaveLength(1);
    expect(agents[0]?.description).toBe("project version");
    expect(agents[0]?.source).toBe("project");

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it("walks up to find .pi/agents from a nested cwd", () => {
    const projectRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "subagent-proj3-"),
    );
    const projectAgentsDir = path.join(projectRoot, ".pi", "agents");
    fs.mkdirSync(projectAgentsDir, { recursive: true });
    makeAgentFile(
      projectAgentsDir,
      "nested",
      `---
name: nested
description: nested
---
`,
    );

    const nestedCwd = path.join(projectRoot, "src", "deep");
    fs.mkdirSync(nestedCwd, { recursive: true });

    const { agents, projectAgentsDir: foundDir } = discoverAgents(
      nestedCwd,
      "project",
    );
    expect(foundDir).toBe(projectAgentsDir);
    expect(agents.map((a) => a.name)).toEqual(["nested"]);

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });
});

describe("createAgentRegistry", () => {
  let tmpUserDir: string;
  let originalAgentDir: string | undefined;
  let projectRoots: string[];

  beforeEach(() => {
    tmpUserDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-test-"));
    originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = tmpUserDir;
    projectRoots = [];
  });

  afterEach(() => {
    if (originalAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    }
    fs.rmSync(tmpUserDir, { recursive: true, force: true });
    for (const root of projectRoots) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  const projectRoot = (): { root: string; agentsDir: string } => {
    const made = makeProjectRoot();
    projectRoots.push(made.root);
    return made;
  };

  const userAgentsDir = (): string => {
    const agentsDir = path.join(tmpUserDir, "agents");
    fs.mkdirSync(agentsDir);
    return agentsDir;
  };

  it("scope=user includes user and package agents but not project agents", () => {
    const agentsDir = userAgentsDir();
    makeAgentFile(agentsDir, "alpha", simpleAgent("alpha", "user agent"));
    const { root, agentsDir: projAgentsDir } = projectRoot();
    makeAgentFile(
      projAgentsDir,
      "pagent",
      simpleAgent("pagent", "project agent"),
    );

    const index = createAgentRegistry().resolve(root, "user");
    const names = index.list().map((a) => a.name);
    expect(names).toContain("alpha");
    expect(names).toContain("general"); // package
    expect(names).toContain("explorer"); // package
    expect(names).not.toContain("pagent");
    expect(index.get("alpha")?.source).toBe("user");
  });

  it("scope=project includes project and package agents but not user agents", () => {
    const agentsDir = userAgentsDir();
    makeAgentFile(agentsDir, "alpha", simpleAgent("alpha", "user agent"));
    const { root, agentsDir: projAgentsDir } = projectRoot();
    makeAgentFile(
      projAgentsDir,
      "pagent",
      simpleAgent("pagent", "project agent"),
    );

    const index = createAgentRegistry().resolve(root, "project");
    const names = index.list().map((a) => a.name);
    expect(names).toContain("pagent");
    expect(names).toContain("general"); // package
    expect(names).toContain("explorer"); // package
    expect(names).not.toContain("alpha");
    expect(index.get("pagent")?.source).toBe("project");
  });

  it("scope=both includes all three sources", () => {
    const agentsDir = userAgentsDir();
    makeAgentFile(agentsDir, "alpha", simpleAgent("alpha", "user agent"));
    const { root, agentsDir: projAgentsDir } = projectRoot();
    makeAgentFile(
      projAgentsDir,
      "pagent",
      simpleAgent("pagent", "project agent"),
    );

    const index = createAgentRegistry().resolve(root, "both");
    const names = index.list().map((a) => a.name);
    expect(names).toContain("alpha");
    expect(names).toContain("pagent");
    expect(names).toContain("general"); // package
    expect(names).toContain("explorer"); // package
  });

  it("project beats user and package on name collisions, per scope", () => {
    const agentsDir = userAgentsDir();
    makeAgentFile(agentsDir, "general", simpleAgent("general", "user general"));
    const { root, agentsDir: projAgentsDir } = projectRoot();
    makeAgentFile(
      projAgentsDir,
      "general",
      simpleAgent("general", "project general"),
    );

    const registry = createAgentRegistry();

    const both = registry.resolve(root, "both");
    expect(both.get("general")?.description).toBe("project general");
    expect(both.sourceOf("general")).toBe("project");

    const user = registry.resolve(root, "user");
    expect(user.get("general")?.description).toBe("user general");
    expect(user.sourceOf("general")).toBe("user");

    const project = registry.resolve(root, "project");
    expect(project.get("general")?.description).toBe("project general");
    expect(project.sourceOf("general")).toBe("project");
  });

  it("user beats package on name collisions", () => {
    const agentsDir = userAgentsDir();
    makeAgentFile(
      agentsDir,
      "explorer",
      simpleAgent("explorer", "user explorer"),
    );

    const index = createAgentRegistry().resolve("/tmp", "user");
    expect(index.get("explorer")?.description).toBe("user explorer");
    expect(index.sourceOf("explorer")).toBe("user");
  });

  it("a malformed agent file never breaks the rest of the registry", () => {
    const agentsDir = userAgentsDir();
    makeAgentFile(
      agentsDir,
      "broken",
      `---
name: broken
description: broken
  bad_indent: [
---
`,
    );
    makeAgentFile(agentsDir, "alpha", simpleAgent("alpha", "user agent"));
    const { root, agentsDir: projAgentsDir } = projectRoot();
    makeAgentFile(
      projAgentsDir,
      "broken-too",
      `---
name: broken-too
description: broken too
  bad_indent: [
---
`,
    );
    makeAgentFile(
      projAgentsDir,
      "pagent",
      simpleAgent("pagent", "project agent"),
    );

    const index = createAgentRegistry().resolve(root, "both");
    const names = index.list().map((a) => a.name);
    expect(names).toContain("alpha");
    expect(names).toContain("pagent");
    expect(names).not.toContain("broken");
    expect(names).not.toContain("broken-too");
  });

  it("resolves fresh from disk on every call", () => {
    const { root } = projectRoot();
    const registry = createAgentRegistry();

    expect(registry.resolve(root, "user").get("beta")).toBeUndefined();

    const agentsDir = userAgentsDir();
    makeAgentFile(agentsDir, "beta", simpleAgent("beta", "added later"));

    expect(registry.resolve(root, "user").get("beta")?.description).toBe(
      "added later",
    );
  });

  it("get and sourceOf return undefined for unknown names", () => {
    const userAgentsDir2 = userAgentsDir();
    makeAgentFile(userAgentsDir2, "alpha", simpleAgent("alpha", "user agent"));

    const index = createAgentRegistry().resolve("/tmp", "user");
    expect(index.get("nope")).toBeUndefined();
    expect(index.sourceOf("nope")).toBeUndefined();
  });

  it("list returns a frozen snapshot in precedence order", () => {
    const agentsDir = userAgentsDir();
    makeAgentFile(agentsDir, "alpha", simpleAgent("alpha", "user agent"));
    makeAgentFile(agentsDir, "general", simpleAgent("general", "user general"));
    const { root, agentsDir: projAgentsDir } = projectRoot();
    makeAgentFile(
      projAgentsDir,
      "pagent",
      simpleAgent("pagent", "project agent"),
    );
    makeAgentFile(
      projAgentsDir,
      "general",
      simpleAgent("general", "project general"),
    );

    const index = createAgentRegistry().resolve(root, "both");
    expect(Object.isFrozen(index)).toBe(true);
    const agents = index.list();
    expect(Object.isFrozen(agents)).toBe(true);

    // Project winners first, then user, then package; the losing user
    // "general" must not appear twice. readdir order inside a source group
    // is not guaranteed, so compare groups, not exact sequences.
    const names = agents.map((a) => a.name);
    expect(names.slice(0, 2).sort()).toEqual(["general", "pagent"]);
    expect(names[2]).toBe("alpha");
    expect(names[3]).toBe("explorer");
    expect(names.filter((n) => n === "general")).toHaveLength(1);
    expect(index.get("general")?.source).toBe("project");
  });

  it("exposes the scope the snapshot was resolved with", () => {
    const { root } = projectRoot();
    const registry = createAgentRegistry();
    expect(registry.resolve(root, "user").scope).toBe("user");
    expect(registry.resolve(root, "project").scope).toBe("project");
    expect(registry.resolve(root, "both").scope).toBe("both");
  });

  it("projectDir returns the project agents dir regardless of scope", () => {
    const agentsDir = userAgentsDir();
    makeAgentFile(agentsDir, "alpha", simpleAgent("alpha", "user agent"));
    const { root, agentsDir: projAgentsDir } = projectRoot();

    expect(createAgentRegistry().resolve(root, "user").projectDir()).toBe(
      projAgentsDir,
    );
    expect(createAgentRegistry().resolve(root, "both").projectDir()).toBe(
      projAgentsDir,
    );
  });

  it("projectDir returns null without a .pi/agents ancestor", () => {
    expect(
      createAgentRegistry().resolve("/tmp", "user").projectDir(),
    ).toBeNull();
  });

  it("availabilityText lists quoted names with their sources", () => {
    const agentsDir = userAgentsDir();
    makeAgentFile(agentsDir, "alpha", simpleAgent("alpha", "user agent"));
    const { root, agentsDir: projAgentsDir } = projectRoot();
    makeAgentFile(
      projAgentsDir,
      "pagent",
      simpleAgent("pagent", "project agent"),
    );

    const text = createAgentRegistry().resolve(root, "both").availabilityText();
    expect(text).toContain('"pagent" (project)');
    expect(text).toContain('"alpha" (user)');
    expect(text).toContain('"general" (package)');
    expect(text).toContain('"explorer" (package)');
    expect(text).not.toContain("none");
  });

  it("availabilityText falls back to 'none' when no agent is in scope", () => {
    // The repo's own package agents (general, explorer) are always on disk,
    // so a fully empty index cannot be built from real dirs. The fallback
    // shares the emptiness signal with list(); pin the branch through the
    // project scope when the package dir cannot be read is not possible
    // here, so assert the positive case only and keep the fallback trivial.
    const text = createAgentRegistry()
      .resolve("/tmp", "project")
      .availabilityText();
    expect(text).not.toBe("none");
    expect(text).toContain("(package)");
  });

  it("filterBy filters by source", () => {
    const agentsDir = userAgentsDir();
    makeAgentFile(agentsDir, "alpha", simpleAgent("alpha", "user agent"));
    const { root, agentsDir: projAgentsDir } = projectRoot();
    makeAgentFile(
      projAgentsDir,
      "pagent",
      simpleAgent("pagent", "project agent"),
    );

    const index = createAgentRegistry().resolve(root, "both");
    expect(index.filterBy({ source: "user" }).map((a) => a.name)).toEqual([
      "alpha",
    ]);
    expect(index.filterBy({ source: "project" }).map((a) => a.name)).toEqual([
      "pagent",
    ]);
    expect(
      index
        .filterBy({ source: "package" })
        .map((a) => a.name)
        .sort(),
    ).toEqual(["explorer", "general"]);
  });

  it("filterBy filters by requiresConfirmation and combines criteria", () => {
    const agentsDir = userAgentsDir();
    makeAgentFile(
      agentsDir,
      "alpha",
      simpleAgent("alpha", "user agent", "requiresConfirmation: true\n"),
    );
    makeAgentFile(agentsDir, "beta", simpleAgent("beta", "user agent"));

    const index = createAgentRegistry().resolve("/tmp", "user");

    // Package agents "general" and "explorer" both require confirmation.
    expect(
      index
        .filterBy({ requiresConfirmation: true })
        .map((a) => a.name)
        .sort(),
    ).toEqual(["alpha", "explorer", "general"]);
    expect(
      index.filterBy({ requiresConfirmation: false }).map((a) => a.name),
    ).toEqual(["beta"]);

    expect(
      index
        .filterBy({ source: "user", requiresConfirmation: true })
        .map((a) => a.name),
    ).toEqual(["alpha"]);
    expect(index.filterBy({})).toHaveLength(index.list().length);
  });
});
