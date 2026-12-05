import { describe, test, expect, afterEach, spyOn, type Mock } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { runDemo } from "../src/commands/demo.js";
import { runBench } from "../src/commands/bench.js";
import { runEval } from "../src/commands/eval.js";

/**
 * First-run help pins. `rax demo --help` used to run the demo (a live model
 * call when a key is set), `rax bench --help` started a benchmark run and
 * `rax eval --help` printed usage as an error and exited 1.
 *
 * Each case is built so a missing guard fails the test without doing the
 * expensive thing: demo has no key and no reachable Ollama (recorded replay),
 * bench names an unknown session (rejected before any run), eval has no suite.
 */

const INDEX_SOURCE = readFileSync(path.resolve(import.meta.dir, "../src/index.ts"), "utf8");
const ENTRY = path.resolve(import.meta.dir, "../src/index.ts");
/** Column where a command's description starts in `rax --help`. */
const DESCRIPTION_COLUMN = 54;

class ExitCalled extends Error {}

interface Captured {
  readonly out: string[];
  readonly err: string[];
  readonly exit: Mock<typeof process.exit>;
  restore(): void;
}

function capture(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    out.push(args.join(" "));
  });
  const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    err.push(args.join(" "));
  });
  const exit = spyOn(process, "exit").mockImplementation(() => {
    throw new ExitCalled("process.exit called");
  });
  return {
    out,
    err,
    exit,
    restore() {
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
    },
  };
}

let captured: Captured | undefined;
let restoreEnv: (() => void) | undefined;

afterEach(() => {
  captured?.restore();
  captured = undefined;
  restoreEnv?.();
  restoreEnv = undefined;
});

describe("command --help returns before the command does any work", () => {
  for (const flag of ["--help", "-h"]) {
    test(`rax demo ${flag} prints usage and detects no provider`, async () => {
      const keys = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY"] as const;
      const saved = keys.map((k) => [k, process.env[k]] as const);
      for (const k of keys) delete process.env[k];
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
        ((_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
          Promise.reject(new Error("no network in the help test"))) as typeof fetch,
      );
      restoreEnv = () => {
        fetchSpy.mockRestore();
        for (const [k, v] of saved) if (v !== undefined) process.env[k] = v;
      };
      captured = capture();

      await runDemo([flag]);

      const stdout = captured.out.join("\n");
      expect(stdout).toContain("Usage: rax demo");
      // The demo banner, the provider probe and the recorded replay never ran.
      expect(stdout).not.toContain("Live Demo");
      expect(stdout).not.toContain("Task");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captured.err).toEqual([]);
      expect(captured.exit).not.toHaveBeenCalled();
    });

    test(`rax bench ${flag} prints usage and starts no benchmark`, async () => {
      captured = capture();

      // The unknown session is the safety net: without the help guard this
      // exits on "Unknown session" instead of running the default benchmark.
      await runBench([flag, "--session", "__help-test__"]);

      const stdout = captured.out.join("\n");
      expect(stdout).toContain("Usage: rax bench");
      expect(stdout).toContain("Repo checkout only");
      expect(stdout).toContain("rax bench --provider test");
      expect(captured.err).toEqual([]);
      expect(captured.exit).not.toHaveBeenCalled();
    });

    test(`rax eval ${flag} and rax eval run ${flag} print usage to stdout, no error`, async () => {
      for (const args of [[flag], ["run", flag]]) {
        captured = capture();

        await runEval(args);

        const stdout = captured.out.join("\n");
        expect(stdout).toContain("rax eval run --suite <path>");
        expect(stdout).toContain("Example:");
        expect(captured.err).toEqual([]);
        expect(captured.exit).not.toHaveBeenCalled();
        captured.restore();
        captured = undefined;
      }
    });
  }
});

describe("rax --help Quick start", () => {
  const quickStart = INDEX_SOURCE.slice(
    INDEX_SOURCE.indexOf("Quick start:"),
    INDEX_SOURCE.indexOf("  Commands:"),
  );
  const quickStartCommands = [...quickStart.matchAll(/^\s+rax (\S+)/gm)].map((m) => m[1]!);
  const registered = new Set([...INDEX_SOURCE.matchAll(/^\s+case "([^"]+)":/gm)].map((m) => m[1]!));

  test("every command it names is a registered command", () => {
    expect(quickStartCommands.length).toBeGreaterThan(0);
    for (const command of quickStartCommands) expect(registered.has(command)).toBe(true);
  });

  test("comes first and names only commands that work from an npm install", () => {
    expect(INDEX_SOURCE.indexOf("Quick start:")).toBeLessThan(INDEX_SOURCE.indexOf("  Commands:"));
    expect(quickStartCommands).toEqual(["demo", "init", "run"]);
  });

  test("user help hides the repo-checkout-only commands (they still run)", () => {
    // `examples` runs the repo's example sources; `bench` needs the private
    // benchmarks package. Neither works from an npm install (audit P2-1).
    const help = INDEX_SOURCE.slice(INDEX_SOURCE.indexOf("export const HELP"), INDEX_SOURCE.indexOf("`.trimEnd()"));
    for (const command of ["bench", "examples"]) {
      expect(help).not.toMatch(new RegExp(`^ {4}${command} `, "m"));
      expect(registered.has(command)).toBe(true);
    }
  });

  test("off a TTY, help prints no banner", () => {
    const r = spawnSync(process.execPath, [ENTRY, "--help"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      timeout: 30_000,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("Reactive Agents eXecutable");
    expect(r.stdout.trimStart().startsWith("Usage: rax")).toBe(true);
  });

  test("command descriptions start in one column", () => {
    const r = spawnSync(process.execPath, [ENTRY, "--help"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      timeout: 30_000,
    });
    expect(r.status).toBe(0);
    const rows = r.stdout
      .slice(r.stdout.indexOf("Commands:"))
      .split("\n")
      .slice(1)
      .filter((line) => line.trim() !== "" && !line.includes("Quick start:"));
    expect(rows.length).toBeGreaterThan(30);
    for (const line of rows) {
      const indent = line.length - line.trimStart().length;
      if (indent !== 4) {
        // A continuation line: description only, in the description column.
        expect({ line, indent }).toEqual({ line, indent: DESCRIPTION_COLUMN });
        continue;
      }
      const gap = /\S {2,}(?=\S)/.exec(line);
      // No gap: the command is too long for one line, description follows below.
      if (gap) expect({ line, column: gap.index + gap[0].length }).toEqual({ line, column: DESCRIPTION_COLUMN });
    }
  });
});
