import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../shared/config.ts";
import {
    BUILTIN_CATALOG,
    isBinaryOnPath,
    resolveCatalog,
    resolveServerForFile,
} from "./catalog.ts";

function configWithServers(
    servers: Config["lsp"]["servers"],
): Pick<Config, "lsp"> {
    return { lsp: { servers } };
}

const EMPTY_CONFIG = configWithServers({});

describe("BUILTIN_CATALOG", () => {
    it("contains exactly the typescript server", () => {
        expect(BUILTIN_CATALOG).toHaveLength(1);
        expect(BUILTIN_CATALOG[0]).toEqual({
            id: "typescript",
            displayName: "TypeScript / JavaScript",
            command: ["typescript-language-server", "--stdio"],
            extensions: [
                ".ts",
                ".tsx",
                ".mts",
                ".cts",
                ".js",
                ".jsx",
                ".mjs",
                ".cjs",
            ],
            installRecipe: [
                "npm",
                "install",
                "-g",
                "typescript",
                "typescript-language-server",
            ],
        });
    });
});

describe("resolveCatalog", () => {
    let warnSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        warnSpy = vi.spyOn(console, "warn").mockReturnValue(undefined);
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    it("resolves builtin servers when the config adds nothing", () => {
        expect(resolveCatalog(EMPTY_CONFIG)).toEqual([
            {
                id: "typescript",
                displayName: "TypeScript / JavaScript",
                command: ["typescript-language-server", "--stdio"],
                extensions: [
                    ".ts",
                    ".tsx",
                    ".mts",
                    ".cts",
                    ".js",
                    ".jsx",
                    ".mjs",
                    ".cjs",
                ],
                installRecipe: [
                    "npm",
                    "install",
                    "-g",
                    "typescript",
                    "typescript-language-server",
                ],
                source: "builtin",
            },
        ]);
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it("overrides builtin fields per key and keeps the rest as defaults", () => {
        const config = configWithServers({
            typescript: {
                command: ["npx", "typescript-language-server", "--stdio"],
                requestTimeoutMs: 30000,
            },
        });
        expect(resolveCatalog(config)).toEqual([
            {
                id: "typescript",
                displayName: "TypeScript / JavaScript",
                command: ["npx", "typescript-language-server", "--stdio"],
                extensions: [
                    ".ts",
                    ".tsx",
                    ".mts",
                    ".cts",
                    ".js",
                    ".jsx",
                    ".mjs",
                    ".cjs",
                ],
                installRecipe: [
                    "npm",
                    "install",
                    "-g",
                    "typescript",
                    "typescript-language-server",
                ],
                requestTimeoutMs: 30000,
                source: "config",
            },
        ]);
    });

    it("adds unknown ids as new servers", () => {
        const config = configWithServers({
            roc: {
                command: ["roc", "experimental-lsp"],
                extensions: [".roc"],
                manualInstallHint: "Install the roc toolchain.",
            },
        });
        const catalog = resolveCatalog(config);
        expect(catalog).toHaveLength(2);
        expect(catalog[1]).toEqual({
            id: "roc",
            command: ["roc", "experimental-lsp"],
            extensions: [".roc"],
            manualInstallHint: "Install the roc toolchain.",
            source: "config",
        });
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it("removes a builtin entirely when disabled", () => {
        const config = configWithServers({ typescript: { disabled: true } });
        expect(resolveCatalog(config)).toEqual([]);
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it("drops a new entry without a command and warns", () => {
        const config = configWithServers({
            roc: { extensions: [".roc"] },
        });
        expect(resolveCatalog(config)).toEqual([
            expect.objectContaining({ id: "typescript" }),
        ]);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("roc"));
    });

    it("drops a new entry without extensions and warns", () => {
        const config = configWithServers({
            roc: { command: ["roc", "experimental-lsp"] },
        });
        expect(resolveCatalog(config)).toEqual([
            expect.objectContaining({ id: "typescript" }),
        ]);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("roc"));
    });
});

describe("resolveServerForFile", () => {
    it("matches builtin extensions", () => {
        const catalog = resolveCatalog(EMPTY_CONFIG);
        expect(resolveServerForFile(catalog, "src/app/component.tsx")).toEqual(
            expect.objectContaining({ id: "typescript" }),
        );
    });

    it("matches extensions case-insensitively", () => {
        const catalog = resolveCatalog(EMPTY_CONFIG);
        expect(resolveServerForFile(catalog, "src/app/component.TS")).toEqual(
            expect.objectContaining({ id: "typescript" }),
        );
    });

    it("returns undefined when no server matches", () => {
        const catalog = resolveCatalog(EMPTY_CONFIG);
        expect(resolveServerForFile(catalog, "notes/todo.md")).toBeUndefined();
        expect(resolveServerForFile(catalog, "README")).toBeUndefined();
    });

    it("prefers a config server on extension conflicts", () => {
        const config = configWithServers({
            deno: {
                command: ["deno", "lsp"],
                extensions: [".ts"],
            },
        });
        const catalog = resolveCatalog(config);
        expect(resolveServerForFile(catalog, "src/main.ts")).toEqual(
            expect.objectContaining({ id: "deno", source: "config" }),
        );
    });
});

describe("isBinaryOnPath", () => {
    let binDir: string;

    beforeEach(async () => {
        binDir = await mkdtemp(join(tmpdir(), "lsp-catalog-test-"));
    });

    afterEach(async () => {
        await rm(binDir, { recursive: true, force: true });
    });

    async function writeBinary(name: string, mode: number) {
        const filePath = join(binDir, name);
        await writeFile(filePath, "#!/bin/sh\nexit 0\n");
        await chmod(filePath, mode);
        return filePath;
    }

    it("finds an executable binary in a PATH directory", async () => {
        await writeBinary("my-lsp", 0o755);
        expect(isBinaryOnPath("my-lsp", binDir)).toBe(true);
    });

    it("searches all PATH directories", async () => {
        await writeBinary("my-lsp", 0o755);
        const pathEnv = [join(binDir, "missing"), binDir].join(":");
        expect(isBinaryOnPath("my-lsp", pathEnv)).toBe(true);
    });

    it("rejects a file without the execute bit", async () => {
        await writeBinary("my-lsp", 0o644);
        expect(isBinaryOnPath("my-lsp", binDir)).toBe(false);
    });

    it("returns false when the binary is missing from every directory", () => {
        expect(isBinaryOnPath("nope", binDir)).toBe(false);
    });

    it("checks a binary given as a path directly", async () => {
        const filePath = await writeBinary("my-lsp", 0o755);
        expect(isBinaryOnPath(filePath, binDir)).toBe(true);
    });
});
