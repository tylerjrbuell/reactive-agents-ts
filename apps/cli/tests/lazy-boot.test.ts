import { describe, test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { listTemplates } from "create-reactive-agent";
import { HELP } from "../src/index.js";
import { VERSION } from "../src/banner.js";
import { DEFAULT_TEMPLATE } from "../src/commands/init.js";
import { DIAGNOSE_SUBCOMMANDS } from "../src/commands/diagnose.js";

const ENTRY = path.resolve(import.meta.dir, "../src/index.ts");
const INDEX_SOURCE = readFileSync(ENTRY, "utf8");

function runRax(args: readonly string[]) {
  return spawnSync(process.execPath, [ENTRY, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      NO_COLOR: "1",
    },
    timeout: 30_000,
  });
}

const LAZY_COMMAND_MODULES = [
  "./commands/ps.js",
  "./commands/attach.js",
  "./commands/trigger.js",
  "./commands/reflex.js",
  "./commands/cortex-route.js",
  "./commands/agent-context.js",
  "./commands/init.js",
  "./commands/create-agent.js",
  "./commands/dev.js",
  "./commands/eval.js",
  "./commands/playground.js",
  "./commands/inspect.js",
  "./commands/bench.js",
  "./commands/cortex.js",
  "./commands/demo.js",
  "./commands/examples.js",
  "./commands/run.js",
  "./commands/serve.js",
  "./commands/discover.js",
  "./commands/deploy/index.js",
  "./commands/trace.js",
  "./commands/skills.js",
  "./commands/diagnose.js",
  "./commands/mcp.js",
  "./commands/keys.js",
  "./commands/policy.js",
  "./commands/trust.js",
] as const;

describe("CLI lazy boot", () => {
  test("index.ts does not statically import heavy command modules at top level", () => {
    const staticImports = [...INDEX_SOURCE.matchAll(/^\s*import\s+[\s\S]*?from\s+["']([^"']+)["'];?/gm)].map(
      (m) => m[1]!,
    );
    const eagerCommandImports = staticImports.filter((spec) =>
      (LAZY_COMMAND_MODULES as readonly string[]).includes(spec),
    );
    expect(eagerCommandImports).toEqual([]);
  });

  test("index.ts lazily imports each command module via dynamic import()", () => {
    const dynamicImports = new Set(
      [...INDEX_SOURCE.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]!),
    );
    for (const mod of LAZY_COMMAND_MODULES) {
      expect(dynamicImports.has(mod)).toBe(true);
    }
  });

  test("HELP preserves default template, template list, and diagnose subcommands", () => {
    expect(HELP).toContain(`(default template: ${DEFAULT_TEMPLATE})`);
    expect(HELP).toContain(`templates: ${listTemplates().map((t) => t.name).join(", ")}`);
    expect(HELP).toContain(DIAGNOSE_SUBCOMMANDS.join(" | "));
  });

  test("lightweight help commands exit 0 and print identical HELP output", () => {
    for (const args of [["--help"], ["-h"], ["help"], []]) {
      const r = runRax(args);
      expect(r.status).toBe(0);
      expect(r.stderr).toBe("");
      expect(r.stdout).toBe(`${HELP}\n`);
    }
  });

  test("lightweight version commands exit 0 and print version", () => {
    for (const args of [["--version"], ["-v"], ["version"]]) {
      const r = runRax(args);
      expect(r.status).toBe(0);
      expect(r.stderr).toBe("");
      expect(r.stdout.trim()).toBe(`rax v${VERSION}`);
    }
  });

  test("unknown command exits 1 with error on stderr and HELP on stdout", () => {
    const r = runRax(["__nonexistent_cmd__"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Unknown command: __nonexistent_cmd__");
    expect(r.stdout).toBe(`${HELP}\n`);
  });

  test("unknown create subcommand exits 1 without loading command modules", () => {
    const r = runRax(["create", "__unknown__"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Unknown create subcommand: __unknown__");
    expect(r.stderr).toContain("Usage: rax create agent <name>");
  });
});
