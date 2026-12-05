import { describe, test, expect, afterEach, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDemo, preferredOllamaModel, projectHasReactiveAgents } from "../src/commands/demo.js";

/**
 * `rax demo` first-run pins (new-user audit 2026-12-05, P2-2..P2-4): the
 * recorded example printed made-up timing and token figures as if measured,
 * the live path took the first listed Ollama model (a 56 s run on a 35B
 * model), and the footer told users inside a project to install it again.
 */

const KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY"] as const;
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
});

describe("rax demo recorded example (no key, no Ollama)", () => {
  test("says it is recorded and prints no duration or token figures", async () => {
    const saved = KEYS.map((k) => [k, process.env[k]] as const);
    for (const k of KEYS) delete process.env[k];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      ((_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
        Promise.reject(new Error("no Ollama in this test"))) as typeof fetch,
    );
    const out: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      out.push(args.join(" "));
    });
    restore = () => {
      log.mockRestore();
      fetchSpy.mockRestore();
      for (const [k, v] of saved) if (v !== undefined) process.env[k] = v;
    };

    await runDemo([]);

    const text = out.join("\n");
    expect(text).toContain("recorded example");
    expect(text).toContain("No model is called");
    // The old line: `✔ 4.2s · 3 steps · 412 tokens · 1 tools`.
    expect(text).not.toMatch(/\d+(\.\d+)?\s*(ms|s)\b/);
    expect(text).not.toMatch(/\d+\s+tokens/);
    expect(text).not.toMatch(/\d+\s+steps/);
  });
});

describe("preferredOllamaModel", () => {
  test("prefers the scaffolder default qwen3:4b when it is pulled", () => {
    expect(
      preferredOllamaModel([
        { name: "qwen4:latest", size: 36_981_025_364 },
        { name: "tiny:1b", size: 1_000_000 },
        { name: "qwen3:4b", size: 2_600_000_000 },
      ]),
    ).toBe("qwen3:4b");
  });

  test("else takes the smallest pulled model, not the first listed", () => {
    expect(
      preferredOllamaModel([
        { name: "qwen4:latest", size: 36_981_025_364 },
        { name: "nosize:7b" },
        { name: "cogito:14b", size: 9_000_000_000 },
      ]),
    ).toBe("cogito:14b");
  });

  test("never picks an embedding model on its own", () => {
    expect(
      preferredOllamaModel([
        { name: "nomic-embed-text:latest", size: 274_000_000 },
        { name: "bge-small:latest", size: 100_000_000, capabilities: ["embedding"] },
        { name: "llama3.2:3b", size: 2_000_000_000, capabilities: ["completion", "tools"] },
      ]),
    ).toBe("llama3.2:3b");
  });

  test("falls back to the first model when no size is listed, null when none is pulled", () => {
    expect(preferredOllamaModel([{ name: "a:1b" }, { name: "b:1b" }])).toBe("a:1b");
    expect(preferredOllamaModel([])).toBeNull();
  });
});

describe("projectHasReactiveAgents", () => {
  test("is true only when package.json depends on the framework", () => {
    const dir = mkdtempSync(join(tmpdir(), "rax-demo-footer-"));
    try {
      expect(projectHasReactiveAgents(dir)).toBe(false);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { chalk: "^5" } }));
      expect(projectHasReactiveAgents(dir)).toBe(false);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "reactive-agents": "^0.20.1" } }));
      expect(projectHasReactiveAgents(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
