import { describe, it, expect, afterAll, beforeAll } from "bun:test";
import { Effect } from "effect";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Server } from "bun";

import { httpGetHandler } from "../src/skills/http-client.js";
import { fileReadHandler, fileWriteHandler } from "../src/skills/file-operations.js";
import { webSearchHandler } from "../src/skills/web-search.js";
import { codeExecuteHandler } from "../src/skills/code-execution.js";
import { ToolExecutionError } from "../src/errors.js";
import { builtinTools, BUILTIN_TOOL_NAMES, BUILTIN_TOOLSET_ALIASES, isBuiltinToolsetAlias, resolveBuiltinNames } from "../src/skills/builtin.js";
import { BUILTIN_SHELL_PRESETS } from "../src/skills/scoped-shell.js";

describe("builtinTools registration", () => {
  it("does not include scratchpad-write (superseded by recall)", () => {
    const names = builtinTools.map(t => t.definition.name);
    expect(names).not.toContain("scratchpad-write");
  });

  it("does not include scratchpad-read (superseded by recall)", () => {
    const names = builtinTools.map(t => t.definition.name);
    expect(names).not.toContain("scratchpad-read");
  });

  it("does not include rag-search (superseded by find)", () => {
    const names = builtinTools.map(t => t.definition.name);
    expect(names).not.toContain("rag-search");
  });

  it("includes the core capability tools", () => {
    const names = builtinTools.map(t => t.definition.name);
    expect(names).toContain("web-search");
    expect(names).toContain("http-get");
    expect(names).toContain("file-read");
    expect(names).toContain("file-write");
    expect(names).toContain("file-edit");
    expect(names).toContain("code-execute");
    expect(names).toContain("grep");
  });
});

describe("resolveBuiltinNames (toolset aliases)", () => {
  it("expands a named alias to its curated built-in subset", () => {
    expect([...resolveBuiltinNames(["research"])].sort()).toEqual(
      ["grep", "http-get", "web-search"],
    );
  });

  it("matches aliases case-insensitively", () => {
    expect([...resolveBuiltinNames(["Research"])].sort()).toEqual(
      [...resolveBuiltinNames(["research"])].sort(),
    );
  });

  it("'*' and 'all' resolve to every canonical built-in", () => {
    const viaStar = resolveBuiltinNames(["*"]);
    const viaAll = resolveBuiltinNames(["ALL"]);
    expect(viaStar.size).toBe(BUILTIN_TOOL_NAMES.size);
    expect(viaAll.size).toBe(BUILTIN_TOOL_NAMES.size);
    for (const n of BUILTIN_TOOL_NAMES) {
      expect(viaStar.has(n)).toBe(true);
    }
  });

  it("mixes literal tool names and aliases in the same array", () => {
    expect([...resolveBuiltinNames(["grep", "code"])].sort()).toEqual(
      ["code-execute", "grep"],
    );
  });

  it("passes an unrecognized token through unchanged as a literal name", () => {
    expect([...resolveBuiltinNames(["some-custom-tool"])]).toEqual(["some-custom-tool"]);
  });

  it("every alias expands only into BUILTIN_TOOL_NAMES, or is a shell preset", () => {
    // The framework's core policy: an alias is sugar for an explicit list,
    // never a way to pull in something the caller couldn't have named directly.
    // Shell presets (git, coding) are the one exception: they may include
    // shell-execute alongside BUILTIN_TOOL_NAMES, and BUILTIN_SHELL_PRESETS
    // names the programs that shell may run.
    for (const [alias, names] of Object.entries(BUILTIN_TOOLSET_ALIASES)) {
      const isShellPreset = Object.hasOwn(BUILTIN_SHELL_PRESETS, alias);
      if (isShellPreset) {
        expect(names).toContain("shell-execute");
      }
      for (const n of names) {
        if (isShellPreset && n === "shell-execute") continue;
        expect(BUILTIN_TOOL_NAMES.has(n)).toBe(true);
      }
    }
  });

  it("`read` alias is the read-only filesystem preset", () => {
    expect([...BUILTIN_TOOLSET_ALIASES.read]).toEqual(["file-read", "list-directory", "grep"]);
    expect([...resolveBuiltinNames(["read"])].sort()).toEqual(
      ["file-read", "grep", "list-directory"],
    );
  });

  it("alias table is exactly the pinned preset namespace (existing aliases unchanged)", () => {
    const snapshot = Object.fromEntries(
      Object.entries(BUILTIN_TOOLSET_ALIASES).map(([k, v]) => [k, [...v]]),
    );
    expect(snapshot).toEqual({
      research: ["web-search", "http-get", "grep"],
      web: ["web-search", "http-get"],
      file: ["file-read", "file-write", "file-edit", "list-directory", "grep"],
      read: ["file-read", "list-directory", "grep"],
      code: ["code-execute"],
      git: ["shell-execute"],
      coding: ["file-read", "file-write", "file-edit", "list-directory", "grep", "shell-execute"],
    });
  });

  it("isBuiltinToolsetAlias matches own alias keys only, case-insensitively", () => {
    expect(isBuiltinToolsetAlias("read")).toBe(true);
    expect(isBuiltinToolsetAlias("READ")).toBe(true);
    expect(isBuiltinToolsetAlias("constructor")).toBe(false);
    expect(isBuiltinToolsetAlias("file-read")).toBe(false);
  });

  it("an Object.prototype key is a literal name, not an alias", () => {
    expect([...resolveBuiltinNames(["constructor"])]).toEqual(["constructor"]);
  });
});

// ─── Temp directory for file tests (under cwd to pass path traversal check) ───

const tmpDir = path.join(process.cwd(), ".tmp-test-" + Date.now());

const setup = async () => {
  await fs.mkdir(tmpDir, { recursive: true });
};
const cleanup = async () => {
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
};

afterAll(cleanup);

// GH #103: local in-process server replaces httpbin.org (recurring CI flake).
let httpFixture: Server | undefined;
let fixtureBaseUrl = "";

beforeAll(() => {
  httpFixture = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/get") {
        return new Response(JSON.stringify({ url: req.url, ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  fixtureBaseUrl = `http://localhost:${httpFixture.port}`;
  // Loopback fixture — opt in past the F6 egress guard (blocks loopback by default).
  process.env.RA_HTTP_ALLOW_PRIVATE = "1";
});

afterAll(() => {
  httpFixture?.stop();
  delete process.env.RA_HTTP_ALLOW_PRIVATE;
});

describe("Built-in Tool Handlers", () => {
  it("httpGetHandler makes an HTTP call against the local fixture", async () => {
    const result = await Effect.runPromise(
      httpGetHandler()({ url: `${fixtureBaseUrl}/get` }),
    );

    const typed = result as { status: number; body: unknown };
    expect(typed.status).toBe(200);
    expect(typed.body).toBeDefined();
  });

  it("fileReadHandler reads a real temp file", async () => {
    await setup();
    const filePath = path.join(tmpDir, "test-read.txt");
    await fs.writeFile(filePath, "hello from test");

    const result = await Effect.runPromise(
      fileReadHandler({ path: filePath, lineNumbers: false }),
    );

    expect(result).toBe("hello from test");
  });

  it("fileWriteHandler writes to temp dir", async () => {
    await setup();
    const filePath = path.join(tmpDir, "test-write.txt");

    const result = await Effect.runPromise(
      fileWriteHandler({ path: filePath, content: "written by test" }),
    );

    const typed = result as { written: boolean; path: string };
    expect(typed.written).toBe(true);

    const contents = await fs.readFile(filePath, "utf-8");
    expect(contents).toBe("written by test");
  });

  it("webSearchHandler fails when no keys and DuckDuckGo has no instant answer", async () => {
    const originalFetch = globalThis.fetch;
    const original = process.env.TAVILY_API_KEY;
    const origBrave = process.env.BRAVE_SEARCH_API_KEY;
    const origBraveAlt = process.env.BRAVE_API_KEY;
    delete process.env.TAVILY_API_KEY;
    delete process.env.BRAVE_SEARCH_API_KEY;
    delete process.env.BRAVE_API_KEY;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (href.includes("api.duckduckgo.com")) {
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return originalFetch(input);
    }) as typeof fetch;

    try {
      const result = await Effect.runPromise(
        webSearchHandler({ query: "test query" }).pipe(Effect.flip),
      );

      expect(result).toBeInstanceOf(ToolExecutionError);
      // Env var names are developer-facing (cause), never model-facing (message).
      expect(result.message).not.toContain("TAVILY_API_KEY");
      expect(String((result.cause as { cause?: unknown }).cause)).toContain("TAVILY_API_KEY");
    } finally {
      globalThis.fetch = originalFetch;
      if (original) process.env.TAVILY_API_KEY = original;
      if (origBrave) process.env.BRAVE_SEARCH_API_KEY = origBrave;
      if (origBraveAlt) process.env.BRAVE_API_KEY = origBraveAlt;
    }
  });

  it("codeExecuteHandler executes code in subprocess and returns result", async () => {
    const result = await Effect.runPromise(
      codeExecuteHandler()({ code: "console.log(2 + 2)" }),
    );

    const typed = result as { executed: boolean; result: unknown; output: string; exitCode: number };
    expect(typed.executed).toBe(true);
    // console.log() output is captured in `output`; `result` is null when there is no `return`
    expect(typed.output).toBe("4");
    expect(typed.exitCode).toBe(0);
  });
});
