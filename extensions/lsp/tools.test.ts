import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
    ExtensionAPI,
    ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { MAX_WALK_FILES, walkDirectory } from "./document.ts";
import { LspManager, type LspSpawn } from "./manager.ts";
import {
    lspDiagnosticsTool,
    lspFindReferencesTool,
    lspSymbolsTool,
    registerLspDiagnosticsTool,
    registerLspFindReferencesTool,
    registerLspSymbolsTool,
} from "./tools.ts";
import type { ResolvedServer } from "./types.ts";

const FIXTURE_SERVER = join(import.meta.dirname, "fixtures", "fake-server.mjs");

// No test may leak a fake-server process: every spawn lands here and the
// module-wide afterAll sweep kills anything still running.
const allChildren: ChildProcessWithoutNullStreams[] = [];

/** Waits until every child has exited; kills still-running ones first. */
async function waitForExit(
    children: readonly ChildProcessWithoutNullStreams[],
): Promise<void> {
    for (const child of children) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        await new Promise<void>((resolve) => {
            const killer = setTimeout(() => child.kill("SIGKILL"), 2000);
            child.once("exit", () => {
                clearTimeout(killer);
                resolve();
            });
            if (!child.killed) child.kill();
        });
    }
}

/** A catalog entry backed by the fixture fake server, with overrides. */
function fakeServerEntry(
    overrides: Partial<ResolvedServer> = {},
): ResolvedServer {
    return {
        id: "fake",
        command: [process.execPath, FIXTURE_SERVER],
        extensions: [".ts", ".tsx"],
        source: "config",
        ...overrides,
    };
}

/** Spawn function that adds env seed vars; children tracked for cleanup. */
function fixtureSpawn(env: Record<string, string>): LspSpawn {
    return (command, args) => {
        const child = spawn(command, [...args], {
            env: { ...process.env, ...env },
        });
        allChildren.push(child);
        return child;
    };
}

/** Spawn function that records calls, for proving nothing spawned. */
function recordingSpawn(): {
    calls: { command: string; args: string[] }[];
    fn: LspSpawn;
} {
    const calls: { command: string; args: string[] }[] = [];
    return {
        calls,
        fn: (command, args) => {
            calls.push({ command, args: [...args] });
            const child = spawn(command, [...args]);
            allChildren.push(child);
            return child;
        },
    };
}

/** Structural slice of a tool result, shared across the lsp tools. */
interface ToolResultLike {
    readonly content: readonly unknown[];
    readonly isError?: boolean;
}

function textOf(result: ToolResultLike): string {
    const first = result.content[0];
    if (first === undefined || typeof first !== "object" || first === null)
        throw new Error("expected text content");
    const block = first as { type?: unknown; text?: unknown };
    if (block.type !== "text" || typeof block.text !== "string")
        throw new Error("expected text content");
    return block.text;
}

/** Minimal execute signature: enough to run any lsp tool in tests. */
interface ToolLike<P, R extends ToolResultLike> {
    execute(
        toolCallId: string,
        args: P,
        signal: undefined,
        onUpdate: undefined,
        ctx: ExtensionToolContext,
    ): Promise<R>;
}

async function runTool<P, R extends ToolResultLike>(
    tool: ToolLike<P, R>,
    cwd: string,
    args: P,
): Promise<R> {
    const ctx = { cwd } as unknown as ExtensionToolContext;
    return tool.execute("test-call", args, undefined, undefined, ctx);
}

interface SeedEntry {
    file: string;
    severity: number;
    line: number;
    character: number;
    message: string;
}

function writeSeedFile(dir: string, name: string, entries: unknown): string {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(entries));
    return path;
}

function writeDiagnosticsSeed(dir: string, entries: SeedEntry[]): string {
    return writeSeedFile(dir, "diagnostics-seed.json", entries);
}

let tmpDir: string;

beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-lsp-tools-"));
});

afterAll(async () => {
    await waitForExit(allChildren);
    rmSync(tmpDir, { recursive: true, force: true });
});

describe("lsp_diagnostics tool", () => {
    it("reports a seeded error for a single file", async () => {
        const dir = join(tmpDir, "single");
        mkdirSync(dir);
        const file = join(dir, "a.ts");
        writeFileSync(file, "const bad: number = 'x';\n");
        const seed = writeDiagnosticsSeed(dir, [
            {
                file: pathToFileURL(file).href,
                severity: 1,
                line: 1,
                character: 5,
                message: "Type 'string' is not assignable to type 'number'.",
            },
        ]);
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({ FAKE_LSP_DIAGNOSTICS: seed }),
        });
        try {
            const tool = lspDiagnosticsTool(manager, [entry]);
            // Relative path: the tool resolves it against the cwd.
            const result = await runTool(tool, dir, { filePath: "a.ts" });
            expect(result.isError).toBeUndefined();
            const text = textOf(result);
            expect(text).toContain("E:1 W:0 • 1 file(s)");
            expect(text).toContain(
                "E 1:5  Type 'string' is not assignable to type 'number'.",
            );
        } finally {
            manager.disposeAll();
        }
    });

    it("aggregates a directory, skipping non-matching files and node_modules", async () => {
        const dir = join(tmpDir, "dir");
        mkdirSync(dir);
        const fileA = join(dir, "a.ts");
        const fileB = join(dir, "b.ts");
        const fileC = join(dir, "c.ts");
        writeFileSync(fileA, "const a: number = 'x';\n");
        writeFileSync(fileB, "let b = 1;\n");
        writeFileSync(fileC, "let c = 2;\n");
        writeFileSync(join(dir, "notes.txt"), "not code\n");
        const strayDir = join(dir, "node_modules", "pkg");
        mkdirSync(strayDir, { recursive: true });
        const stray = join(strayDir, "index.ts");
        writeFileSync(stray, "module.exports = {};\n");

        const seed = writeDiagnosticsSeed(dir, [
            {
                file: pathToFileURL(fileA).href,
                severity: 1,
                line: 1,
                character: 5,
                message: "error in a",
            },
            {
                file: pathToFileURL(fileB).href,
                severity: 2,
                line: 1,
                character: 4,
                message: "warning in b",
            },
            {
                file: pathToFileURL(stray).href,
                severity: 1,
                line: 1,
                character: 0,
                message: "stray in node_modules",
            },
        ]);
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({ FAKE_LSP_DIAGNOSTICS: seed }),
        });
        try {
            const tool = lspDiagnosticsTool(manager, [entry]);
            const result = await runTool(tool, dir, { filePath: "." });
            const text = textOf(result);
            expect(text).toContain("E:1 W:1 • 3 file(s)");
            expect(text).toContain("a.ts");
            expect(text).toContain("E 1:5  error in a");
            expect(text).toContain("b.ts");
            expect(text).toContain("W 1:4  warning in b");
            expect(text).not.toContain("notes.txt");
            expect(text).not.toContain("stray in node_modules");
        } finally {
            manager.disposeAll();
        }
    });

    it("filters by severity", async () => {
        const dir = join(tmpDir, "filter");
        mkdirSync(dir);
        const file = join(dir, "a.ts");
        writeFileSync(file, "const a: number = 'x';\n");
        const seed = writeDiagnosticsSeed(dir, [
            {
                file: pathToFileURL(file).href,
                severity: 1,
                line: 2,
                character: 5,
                message: "the error",
            },
            {
                file: pathToFileURL(file).href,
                severity: 2,
                line: 4,
                character: 0,
                message: "the warning",
            },
        ]);
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({ FAKE_LSP_DIAGNOSTICS: seed }),
        });
        try {
            const tool = lspDiagnosticsTool(manager, [entry]);
            const result = await runTool(tool, dir, {
                filePath: "a.ts",
                severity: "error",
            });
            const text = textOf(result);
            expect(text).toContain("E:1 W:0 • 1 file(s)");
            expect(text).toContain("E 2:5  the error");
            expect(text).not.toContain("the warning");
        } finally {
            manager.disposeAll();
        }
    });

    it("names the install fix when the server binary is missing", async () => {
        const dir = join(tmpDir, "missing-binary");
        mkdirSync(dir);
        const file = join(dir, "a.ts");
        writeFileSync(file, "const a = 1;\n");
        const rec = recordingSpawn();
        const entry = fakeServerEntry({
            id: "typescript",
            command: ["no-such-lsp-binary-tools", "--stdio"],
            installRecipe: [
                "npm",
                "install",
                "-g",
                "typescript",
                "typescript-language-server",
            ],
            source: "builtin",
        });
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: rec.fn,
        });
        try {
            const tool = lspDiagnosticsTool(manager, [entry]);
            const result = await runTool(tool, dir, { filePath: "a.ts" });
            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("/lsp install typescript");
            expect(rec.calls).toHaveLength(0);
        } finally {
            manager.disposeAll();
        }
    });

    it("returns a friendly error when no server matches the extension", async () => {
        const dir = join(tmpDir, "no-server");
        mkdirSync(dir);
        writeFileSync(join(dir, "readme.xyz"), "hello\n");
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({}),
        });
        try {
            const tool = lspDiagnosticsTool(manager, [entry]);
            const result = await runTool(tool, dir, { filePath: "readme.xyz" });
            expect(result.isError).toBe(true);
            const text = textOf(result);
            expect(text).toContain("no configured language server");
            expect(text).toContain(".xyz");
        } finally {
            manager.disposeAll();
        }
    });

    it("reports 'No diagnostics' for a healthy file", async () => {
        const dir = join(tmpDir, "healthy");
        mkdirSync(dir);
        const file = join(dir, "a.ts");
        writeFileSync(file, "const fine = 1;\n");
        // Seeded for a different document: proves the match is per uri.
        const seed = writeDiagnosticsSeed(dir, [
            {
                file: pathToFileURL(join(dir, "other.ts")).href,
                severity: 1,
                line: 1,
                character: 0,
                message: "elsewhere",
            },
        ]);
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({ FAKE_LSP_DIAGNOSTICS: seed }),
        });
        try {
            const tool = lspDiagnosticsTool(manager, [entry]);
            const result = await runTool(tool, dir, { filePath: "a.ts" });
            expect(textOf(result)).toBe("No diagnostics");
        } finally {
            manager.disposeAll();
        }
    });

    it("registers the tool under the lsp_diagnostics name", () => {
        const registered: { name: string; label: string }[] = [];
        const pi = {
            registerTool: (tool: { name: string; label: string }): void => {
                registered.push(tool);
            },
        } as unknown as ExtensionAPI;
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], { rootPath: tmpDir });
        try {
            registerLspDiagnosticsTool(pi, manager, [entry]);
            expect(registered).toHaveLength(1);
            expect(registered[0]?.name).toBe("lsp_diagnostics");
            expect(registered[0]?.label).toBe("LSP diagnostics");
        } finally {
            manager.disposeAll();
        }
    });
});

describe("lsp_find_references tool", () => {
    it("returns seeded references as relative file:line:col lines, grouped by file", async () => {
        const dir = join(tmpDir, "refs-basic");
        mkdirSync(dir);
        mkdirSync(join(dir, "sub"));
        const fileA = join(dir, "a.ts");
        const fileB = join(dir, "sub", "b.ts");
        writeFileSync(fileA, "function foo() {}\n");
        writeFileSync(fileB, "foo();\n");
        const seed = writeSeedFile(dir, "references-seed.json", [
            { file: pathToFileURL(fileB).href, line: 4, character: 0 },
            { file: pathToFileURL(fileA).href, line: 12, character: 5 },
            { file: pathToFileURL(fileA).href, line: 3, character: 1 },
        ]);
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({ FAKE_LSP_REFERENCES: seed }),
        });
        try {
            const tool = lspFindReferencesTool(manager, [entry]);
            const result = await runTool(tool, dir, {
                filePath: "a.ts",
                line: 1,
                character: 9,
            });
            expect(result.isError).toBeUndefined();
            const text = textOf(result);
            expect(text).toContain("3 reference(s)");
            expect(text).toContain("a.ts:3:1");
            expect(text).toContain("a.ts:12:5");
            expect(text).toContain(`${join("sub", "b.ts")}:4:0`);
            // Grouped by file: both a.ts lines sit before the b.ts line.
            const aFirst = text.indexOf("a.ts:3:1");
            const aSecond = text.indexOf("a.ts:12:5");
            const bLine = text.indexOf(`${join("sub", "b.ts")}:4:0`);
            expect(aFirst).toBeGreaterThan(-1);
            expect(aSecond).toBeGreaterThan(aFirst);
            expect(bLine).toBeGreaterThan(aSecond);
        } finally {
            manager.disposeAll();
        }
    });

    it("includes the declaration by default and honors includeDeclaration: false", async () => {
        const dir = join(tmpDir, "refs-decl");
        mkdirSync(dir);
        const fileA = join(dir, "a.ts");
        const fileB = join(dir, "b.ts");
        writeFileSync(fileA, "function foo() {}\n");
        writeFileSync(fileB, "foo();\n");
        const seed = writeSeedFile(dir, "references-seed.json", [
            {
                file: pathToFileURL(fileA).href,
                line: 1,
                character: 9,
                declaration: true,
            },
            { file: pathToFileURL(fileB).href, line: 2, character: 0 },
        ]);
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({ FAKE_LSP_REFERENCES: seed }),
        });
        try {
            const tool = lspFindReferencesTool(manager, [entry]);
            // Default (true) sends a request that includes the declaration.
            const withDefault = await runTool(tool, dir, {
                filePath: "a.ts",
                line: 1,
                character: 9,
            });
            const defaultText = textOf(withDefault);
            expect(defaultText).toContain("2 reference(s)");
            expect(defaultText).toContain("a.ts:1:9");
            expect(defaultText).toContain("b.ts:2:0");
            // Explicit false: the server drops the declaration entry.
            const withoutDeclaration = await runTool(tool, dir, {
                filePath: "a.ts",
                line: 1,
                character: 9,
                includeDeclaration: false,
            });
            const falseText = textOf(withoutDeclaration);
            expect(falseText).toContain("1 reference(s)");
            expect(falseText).toContain("b.ts:2:0");
            expect(falseText).not.toContain("a.ts:1:9");
        } finally {
            manager.disposeAll();
        }
    });

    it("reports 'No references found' when the server returns none", async () => {
        const dir = join(tmpDir, "refs-empty");
        mkdirSync(dir);
        const file = join(dir, "a.ts");
        writeFileSync(file, "const x = 1;\n");
        const seed = writeSeedFile(dir, "references-seed.json", []);
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({ FAKE_LSP_REFERENCES: seed }),
        });
        try {
            const tool = lspFindReferencesTool(manager, [entry]);
            const result = await runTool(tool, dir, {
                filePath: "a.ts",
                line: 1,
                character: 0,
            });
            expect(result.isError).toBeUndefined();
            expect(textOf(result)).toBe("No references found");
        } finally {
            manager.disposeAll();
        }
    });

    it("returns a friendly error when no server matches the extension", async () => {
        const dir = join(tmpDir, "refs-no-server");
        mkdirSync(dir);
        writeFileSync(join(dir, "readme.xyz"), "hello\n");
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({}),
        });
        try {
            const tool = lspFindReferencesTool(manager, [entry]);
            const result = await runTool(tool, dir, {
                filePath: "readme.xyz",
                line: 1,
                character: 0,
            });
            expect(result.isError).toBe(true);
            const text = textOf(result);
            expect(text).toContain("no configured language server");
            expect(text).toContain(".xyz");
        } finally {
            manager.disposeAll();
        }
    });

    it("names the install fix when the server binary is missing", async () => {
        const dir = join(tmpDir, "refs-missing-binary");
        mkdirSync(dir);
        const file = join(dir, "a.ts");
        writeFileSync(file, "const a = 1;\n");
        const rec = recordingSpawn();
        const entry = fakeServerEntry({
            id: "typescript",
            command: ["no-such-lsp-binary-refs", "--stdio"],
            installRecipe: [
                "npm",
                "install",
                "-g",
                "typescript",
                "typescript-language-server",
            ],
            source: "builtin",
        });
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: rec.fn,
        });
        try {
            const tool = lspFindReferencesTool(manager, [entry]);
            const result = await runTool(tool, dir, {
                filePath: "a.ts",
                line: 1,
                character: 0,
            });
            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("/lsp install typescript");
            expect(rec.calls).toHaveLength(0);
        } finally {
            manager.disposeAll();
        }
    });

    it("surfaces a request timeout as an error, not a hang", async () => {
        const dir = join(tmpDir, "refs-timeout");
        mkdirSync(dir);
        const file = join(dir, "a.ts");
        writeFileSync(file, "const a = 1;\n");
        // The fake server delays every response (except initialize) by
        // 10 s; the references request must give up at its own budget.
        const entry = fakeServerEntry({ requestTimeoutMs: 200 });
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({ FAKE_LSP_RESPONSE_DELAY_MS: "10000" }),
        });
        try {
            const tool = lspFindReferencesTool(manager, [entry]);
            const started = Date.now();
            const result = await runTool(tool, dir, {
                filePath: "a.ts",
                line: 1,
                character: 0,
            });
            expect(Date.now() - started).toBeLessThan(5_000);
            expect(result.isError).toBe(true);
            const text = textOf(result);
            expect(text).toContain("timeout");
            expect(text).toContain("textDocument/references");
        } finally {
            manager.disposeAll();
        }
    });
});

describe("lsp_symbols tool", () => {
    it("renders the document outline with indented children", async () => {
        const dir = join(tmpDir, "syms-doc");
        mkdirSync(dir);
        const file = join(dir, "a.ts");
        const other = join(dir, "other.ts");
        writeFileSync(file, "class Foo { bar() {} }\n");
        writeFileSync(other, "const elsewhere = 1;\n");
        const seed = writeSeedFile(dir, "symbols-seed.json", [
            {
                file: pathToFileURL(file).href,
                name: "Foo",
                kind: 5,
                line: 1,
                character: 0,
                children: [
                    { name: "bar", kind: 6, line: 1, character: 12 },
                    { name: "baz", kind: 6, line: 1, character: 18 },
                ],
            },
            {
                file: pathToFileURL(file).href,
                name: "qux",
                kind: 12,
                line: 5,
                character: 0,
            },
            {
                file: pathToFileURL(other).href,
                name: "elsewhere",
                kind: 13,
                line: 1,
                character: 6,
            },
        ]);
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({ FAKE_LSP_SYMBOLS: seed }),
        });
        try {
            const tool = lspSymbolsTool(manager, [entry]);
            const result = await runTool(tool, dir, {
                filePath: "a.ts",
                scope: "document",
            });
            expect(result.isError).toBeUndefined();
            const text = textOf(result);
            expect(text).toContain("4 symbol(s)");
            expect(text).toContain("Class Foo");
            expect(text).toContain("  Method bar");
            expect(text).toContain("  Method baz");
            expect(text).toContain("Function qux");
            // Children are indented under their parent, before the next
            // top-level symbol; other documents' symbols never appear.
            expect(text.indexOf("Class Foo")).toBeLessThan(
                text.indexOf("  Method bar"),
            );
            expect(text.indexOf("  Method baz")).toBeLessThan(
                text.indexOf("Function qux"),
            );
            expect(text).not.toContain("elsewhere");
        } finally {
            manager.disposeAll();
        }
    });

    it("returns workspace matches for a query, with relative locations", async () => {
        const dir = join(tmpDir, "syms-ws");
        mkdirSync(dir);
        const fileA = join(dir, "a.ts");
        const fileB = join(dir, "b.ts");
        writeFileSync(fileA, "function findFoo() {}\n");
        writeFileSync(fileB, "const fooBar = 1;\n");
        const seed = writeSeedFile(dir, "workspace-symbols-seed.json", [
            {
                file: pathToFileURL(fileA).href,
                name: "findFoo",
                kind: 12,
                line: 1,
                character: 9,
            },
            {
                file: pathToFileURL(fileB).href,
                name: "fooBar",
                kind: 13,
                line: 1,
                character: 6,
            },
            {
                file: pathToFileURL(fileB).href,
                name: "unrelated",
                kind: 13,
                line: 2,
                character: 0,
            },
        ]);
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({ FAKE_LSP_WORKSPACE_SYMBOLS: seed }),
        });
        try {
            const tool = lspSymbolsTool(manager, [entry]);
            const result = await runTool(tool, dir, {
                filePath: "a.ts",
                scope: "workspace",
                query: "foo",
            });
            expect(result.isError).toBeUndefined();
            const text = textOf(result);
            expect(text).toContain("2 symbol(s)");
            expect(text).toContain("Function findFoo");
            expect(text).toContain("a.ts:1");
            expect(text).toContain("Variable fooBar");
            expect(text).toContain("b.ts:1");
            expect(text).not.toContain("unrelated");
        } finally {
            manager.disposeAll();
        }
    });

    it("asks for a query when workspace scope has none", async () => {
        const dir = join(tmpDir, "syms-no-query");
        mkdirSync(dir);
        const file = join(dir, "a.ts");
        writeFileSync(file, "const x = 1;\n");
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({}),
        });
        try {
            const tool = lspSymbolsTool(manager, [entry]);
            const result = await runTool(tool, dir, {
                filePath: "a.ts",
                scope: "workspace",
            });
            expect(result.isError).toBe(true);
            const text = textOf(result);
            expect(text).toContain("workspace");
            expect(text).toContain("query");
        } finally {
            manager.disposeAll();
        }
    });

    it("enforces the limit and notes the truncation", async () => {
        const dir = join(tmpDir, "syms-limit");
        mkdirSync(dir);
        const file = join(dir, "a.ts");
        writeFileSync(file, "class Foo { bar() {} baz() {} }\n");
        const seed = writeSeedFile(dir, "symbols-seed.json", [
            {
                file: pathToFileURL(file).href,
                name: "Foo",
                kind: 5,
                line: 1,
                character: 0,
                children: [
                    { name: "bar", kind: 6, line: 1, character: 12 },
                    { name: "baz", kind: 6, line: 1, character: 18 },
                ],
            },
            {
                file: pathToFileURL(file).href,
                name: "qux",
                kind: 12,
                line: 5,
                character: 0,
            },
        ]);
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn({ FAKE_LSP_SYMBOLS: seed }),
        });
        try {
            const tool = lspSymbolsTool(manager, [entry]);
            const result = await runTool(tool, dir, {
                filePath: "a.ts",
                scope: "document",
                limit: 2,
            });
            const text = textOf(result);
            // Four symbols exist; only the first two are shown.
            expect(text).toContain("4 symbol(s)");
            expect(text).toContain("Class Foo");
            expect(text).toContain("  Method bar");
            expect(text).not.toContain("Method baz");
            expect(text).not.toContain("Function qux");
            expect(text).toContain("2 more");
            expect(text).toContain("limit");
        } finally {
            manager.disposeAll();
        }
    });

    it("registers both tools under their names and labels", () => {
        const registered: { name: string; label: string }[] = [];
        const pi = {
            registerTool: (tool: { name: string; label: string }): void => {
                registered.push(tool);
            },
        } as unknown as ExtensionAPI;
        const entry = fakeServerEntry();
        const manager = new LspManager([entry], { rootPath: tmpDir });
        try {
            registerLspFindReferencesTool(pi, manager, [entry]);
            registerLspSymbolsTool(pi, manager, [entry]);
            expect(registered.map((tool) => tool.name)).toEqual([
                "lsp_find_references",
                "lsp_symbols",
            ]);
            expect(registered[0]?.label).toBe("LSP find references");
            expect(registered[1]?.label).toBe("LSP symbols");
        } finally {
            manager.disposeAll();
        }
    });
});

describe("walkDirectory", () => {
    let walkDir: string;

    beforeAll(() => {
        walkDir = join(tmpDir, "walk");
        mkdirSync(join(walkDir, "sub"), { recursive: true });
        mkdirSync(join(walkDir, "node_modules", "pkg"), { recursive: true });
        mkdirSync(join(walkDir, ".hidden"), { recursive: true });
        writeFileSync(join(walkDir, "a.ts"), "a\n");
        writeFileSync(join(walkDir, "b.TSX"), "b\n");
        writeFileSync(join(walkDir, "c.txt"), "c\n");
        writeFileSync(join(walkDir, "sub", "d.ts"), "d\n");
        writeFileSync(join(walkDir, "node_modules", "pkg", "index.ts"), "i\n");
        writeFileSync(join(walkDir, ".hidden", "e.ts"), "e\n");
    });

    it("matches extensions case-insensitively and skips excluded directories", () => {
        const walk = walkDirectory(walkDir, [".ts", ".tsx"]);
        const relative = walk.files.map((file) =>
            file.slice(walkDir.length + 1),
        );
        expect(relative).toEqual(["a.ts", "b.TSX", join("sub", "d.ts")]);
        expect(walk.skippedBeyondCap).toBe(0);
    });

    it("caps the walk and reports the overflow", () => {
        const dir = join(walkDir, "cap");
        mkdirSync(dir);
        for (let i = 0; i < MAX_WALK_FILES + 5; i++) {
            writeFileSync(join(dir, `f${i}.ts`), "x\n");
        }
        const walk = walkDirectory(dir, [".ts"]);
        expect(walk.files).toHaveLength(MAX_WALK_FILES);
        expect(walk.skippedBeyondCap).toBe(5);
    });
});

describe("lsp_diagnostics wait behavior (delayed fake server)", () => {
    /** One seeded error file in a fresh dir, spawned with a publish delay. */
    function delayedFixture(
        delayMs: number,
        extraEnv: Record<string, string> = {},
    ): {
        dir: string;
        file: string;
        entry: ResolvedServer;
        env: Record<string, string>;
    } {
        const dir = join(
            tmpDir,
            `delay-${delayMs}-${Math.random().toString(36).slice(2)}`,
        );
        mkdirSync(dir);
        const file = join(dir, "a.ts");
        writeFileSync(file, "const bad: number = 'x';\n");
        const seed = writeDiagnosticsSeed(dir, [
            {
                file: pathToFileURL(file).href,
                severity: 1,
                line: 1,
                character: 5,
                message: "delayed error",
            },
        ]);
        return {
            dir,
            file,
            entry: fakeServerEntry(),
            env: {
                FAKE_LSP_DIAGNOSTICS: seed,
                FAKE_LSP_PUBLISH_DELAY_MS: String(delayMs),
                ...extraEnv,
            },
        };
    }

    it("returns early when diagnostics publish within the budget", async () => {
        const { dir, entry, env } = delayedFixture(300);
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn(env),
        });
        try {
            // Generous budget: the tool must not block for all of it.
            const tool = lspDiagnosticsTool(manager, [entry], {
                diagnosticsWaitMs: 60_000,
                totalWaitMs: 120_000,
            });
            const started = Date.now();
            const result = await runTool(tool, dir, { filePath: "a.ts" });
            expect(Date.now() - started).toBeLessThan(5_000);
            expect(textOf(result)).toContain("E 1:5  delayed error");
        } finally {
            manager.disposeAll();
        }
    });

    it("still works when the publish is late but within the default budget", async () => {
        // 2.5 s is beyond the old fixed 2 s settle window: pins the
        // regression class of "cold server needs more than 2 s".
        const { dir, entry, env } = delayedFixture(2_500);
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn(env),
        });
        try {
            const tool = lspDiagnosticsTool(manager, [entry]);
            const result = await runTool(tool, dir, { filePath: "a.ts" });
            expect(result.isError).toBeUndefined();
            expect(textOf(result)).toContain("E 1:5  delayed error");
        } finally {
            manager.disposeAll();
        }
    });

    it("times out with a useful retry message", async () => {
        // 60 s delay: the publish never arrives inside the small budgets.
        const { dir, entry, env } = delayedFixture(60_000);
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn(env),
        });
        try {
            const tool = lspDiagnosticsTool(manager, [entry], {
                diagnosticsWaitMs: 200,
                totalWaitMs: 1_000,
            });
            const result = await runTool(tool, dir, { filePath: "a.ts" });
            expect(result.isError).toBe(true);
            const text = textOf(result);
            expect(text).toContain("still loading");
            expect(text).toContain("again");
        } finally {
            manager.disposeAll();
        }
    });

    it("does not re-wait for an unchanged file on a second call", async () => {
        const { dir, entry, env } = delayedFixture(300);
        const manager = new LspManager([entry], {
            rootPath: dir,
            spawn: fixtureSpawn(env),
        });
        try {
            const tool = lspDiagnosticsTool(manager, [entry], {
                diagnosticsWaitMs: 60_000,
                totalWaitMs: 120_000,
            });
            const firstStart = Date.now();
            const first = await runTool(tool, dir, { filePath: "a.ts" });
            const firstMs = Date.now() - firstStart;
            const secondStart = Date.now();
            const second = await runTool(tool, dir, { filePath: "a.ts" });
            const secondMs = Date.now() - secondStart;
            // First call waits out the publish delay; the second call
            // resolves from stored diagnostics without waiting again.
            expect(firstMs).toBeGreaterThanOrEqual(300);
            expect(secondMs).toBeLessThan(150);
            expect(textOf(second)).toContain("E 1:5  delayed error");
            expect(textOf(second)).toBe(textOf(first));
        } finally {
            manager.disposeAll();
        }
    });
});
