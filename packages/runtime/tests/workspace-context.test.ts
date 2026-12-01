/**
 * Workspace context primitive (`engine/workspace-context.ts`, N3 of the
 * 2026-11-30 coding spike): `.withTools({ workspaceContext: true })` renders
 * the run's working directory, a capped top-level listing, root manifest
 * scripts and AGENTS.md/CLAUDE.md into the system prompt's `Environment:`
 * block, and records presence (not contents) in `run-started.config`.
 *
 * Pins: renderer caps and precedence; off === unchanged request bytes; the
 * block reaches the system prompt the model receives; per-run `workspace`
 * wins; toConfig round-trip.
 *
 * Run: bun test packages/runtime/tests/workspace-context.test.ts --timeout 20000
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LLMService, TestLLMService } from "@reactive-agents/llm-provider";
import { loadTrace } from "@reactive-agents/trace";
import { ReactiveAgents } from "../src/builder.js";
import {
  agentWorkspaceContextLayer,
  renderWorkspaceContext,
  runEnvironmentContext,
  WORKSPACE_CONTEXT_KEYS as K,
  WORKSPACE_MAX_ENTRIES,
  WORKSPACE_MAX_INSTRUCTION_CHARS,
  WORKSPACE_MAX_SCRIPTS,
} from "../src/engine/workspace-context.js";

type Req = import("@reactive-agents/llm-provider").CompletionRequest;

const ROOT = mkdtempSync(join(tmpdir(), "ra-ws-ctx-"));
const TRACE_DIR = mkdtempSync(join(tmpdir(), "ra-ws-ctx-trace-"));
const PRIOR_DIR = process.env.REACTIVE_AGENTS_TRACE_DIR;
const PRIOR_FLAG = process.env.REACTIVE_AGENTS_TRACE;
process.env.REACTIVE_AGENTS_TRACE_DIR = TRACE_DIR;
delete process.env.REACTIVE_AGENTS_TRACE;

afterAll(() => {
  if (PRIOR_DIR === undefined) delete process.env.REACTIVE_AGENTS_TRACE_DIR;
  else process.env.REACTIVE_AGENTS_TRACE_DIR = PRIOR_DIR;
  if (PRIOR_FLAG !== undefined) process.env.REACTIVE_AGENTS_TRACE = PRIOR_FLAG;
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(TRACE_DIR, { recursive: true, force: true });
});

let n = 0;
/** A fresh fixture dir under ROOT with the given files (`dir/` keys make directories). */
function fixture(files: Record<string, string>): string {
  const dir = join(ROOT, `ws-${n++}`);
  mkdirSync(dir);
  for (const [name, body] of Object.entries(files)) {
    if (name.endsWith("/")) mkdirSync(join(dir, name), { recursive: true });
    else writeFileSync(join(dir, name), body);
  }
  return dir;
}

const PROJECT = {
  "package.json": JSON.stringify({ name: "demo", scripts: { test: "bun test", build: "tsc -p ." } }),
  "AGENTS.md": "# Demo rules\nRun the tests with bun test.",
  "src/": "",
  "tests/": "",
  ".git/": "",
  "node_modules/": "",
  ".env": "SECRET=1",
};

describe("renderWorkspaceContext", () => {
  test("root, sorted listing (dirs end in /, dot-entries and node_modules skipped), scripts, instructions", () => {
    const dir = fixture(PROJECT);
    const ctx = renderWorkspaceContext(dir);
    expect(Object.keys(ctx)).toEqual([K.root, K.entries, K.scripts, K.instructions]);
    expect(ctx[K.root]).toBe(dir);
    expect(ctx[K.entries]).toBe("AGENTS.md, package.json, src/, tests/");
    expect(ctx[K.scripts]).toBe("declared in root manifests\n- package.json scripts: test = bun test; build = tsc -p .");
    expect(ctx[K.instructions]).toBe("from AGENTS.md\n# Demo rules\nRun the tests with bun test.");
  });

  test("deterministic: same directory, same bytes", () => {
    const dir = fixture(PROJECT);
    expect(JSON.stringify(renderWorkspaceContext(dir))).toBe(JSON.stringify(renderWorkspaceContext(dir)));
  });

  test("listing is capped with a (+N more) marker", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < WORKSPACE_MAX_ENTRIES + 5; i++) files[`f${String(i).padStart(3, "0")}.txt`] = "";
    const entries = renderWorkspaceContext(fixture(files))[K.entries]!;
    expect(entries.split(", ")).toHaveLength(WORKSPACE_MAX_ENTRIES);
    expect(entries.endsWith(" (+5 more)")).toBe(true);
  });

  test("scripts are capped per manifest; deno tasks, composer arrays and Makefile targets are read", () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < WORKSPACE_MAX_SCRIPTS + 2; i++) many[`s${String(i).padStart(2, "0")}`] = "echo";
    const dir = fixture({
      "package.json": JSON.stringify({ scripts: many }),
      "deno.json": JSON.stringify({ tasks: { dev: "deno run main.ts" } }),
      "composer.json": JSON.stringify({ scripts: { test: ["phpunit", "phpstan"] } }),
      Makefile: ".PHONY: test\nCC := gcc\ntest:\n\tgo test ./...\nlint: test\n",
    });
    const lines = renderWorkspaceContext(dir)[K.scripts]!.split("\n");
    expect(lines[1]!.endsWith("(+2 more)")).toBe(true);
    expect(lines.slice(2)).toEqual([
      "- deno.json tasks: dev = deno run main.ts",
      "- composer.json scripts: test = phpunit; phpstan",
      "- Makefile targets: test; lint",
    ]);
  });

  test("AGENTS.md wins over CLAUDE.md; CLAUDE.md alone is used; long files carry a truncation marker", () => {
    const both = renderWorkspaceContext(fixture({ "AGENTS.md": "agents", "CLAUDE.md": "claude" }));
    expect(both[K.instructions]).toBe("from AGENTS.md\nagents");
    const claude = renderWorkspaceContext(fixture({ "CLAUDE.md": "claude only" }));
    expect(claude[K.instructions]).toBe("from CLAUDE.md\nclaude only");
    const long = renderWorkspaceContext(fixture({ "AGENTS.md": "x".repeat(WORKSPACE_MAX_INSTRUCTION_CHARS + 50) }));
    expect(long[K.instructions]).toBe(
      `from AGENTS.md\n${"x".repeat(WORKSPACE_MAX_INSTRUCTION_CHARS)}\n[truncated at ${WORKSPACE_MAX_INSTRUCTION_CHARS} chars; read AGENTS.md for the rest]`,
    );
  });

  test("missing files and bad manifests are omitted; an instruction symlink escaping the root is ignored", () => {
    const outside = fixture({ "secret.md": "outside" });
    const dir = fixture({ "package.json": "{ not json", "README.md": "" });
    symlinkSync(join(outside, "secret.md"), join(dir, "AGENTS.md"));
    const ctx = renderWorkspaceContext(dir);
    expect(Object.keys(ctx)).toEqual([K.root, K.entries]);
    expect(renderWorkspaceContext(fixture({}))[K.entries]).toBe("(empty)");
    expect(renderWorkspaceContext(join(ROOT, "does-not-exist"))).toEqual({ [K.root]: join(ROOT, "does-not-exist") });
  });
});

describe("runEnvironmentContext", () => {
  test("off: the caller's environment context passes through as the same object", () => {
    const env = { Region: "eu" };
    expect(Effect.runSync(runEnvironmentContext(env))).toBe(env);
    expect(Effect.runSync(runEnvironmentContext(undefined))).toBeUndefined();
  });

  test("on: workspace keys follow the caller's keys; a caller key with the same name wins", () => {
    const out = Effect.runSync(
      runEnvironmentContext({ Region: "eu", [K.root]: "mine" }).pipe(Effect.provide(agentWorkspaceContextLayer)),
    )!;
    expect(Object.keys(out)[0]).toBe("Region");
    expect(out[K.root]).toBe("mine");
  });
});

function capturingLayer(captured: Req[]): Layer.Layer<LLMService> {
  const base = TestLLMService([{ text: "FINAL ANSWER: ok" }]);
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: (r) => {
        captured.push(r);
        return base.complete(r);
      },
      stream: (r) => {
        captured.push(r);
        return base.stream(r);
      },
    }),
  );
}

async function runArm(dir: string, workspaceContext: boolean | undefined, runWorkspace?: string) {
  const captured: Req[] = [];
  const agent = await ReactiveAgents.create()
    .withName("ws-ctx")
    .withProvider("test")
    .withModel("test-model")
    .withReasoning({ defaultStrategy: "reactive" })
    .withReplayLLM(capturingLayer(captured))
    .withTools({ builtins: ["file-read"], workspace: dir, ...(workspaceContext !== undefined ? { workspaceContext } : {}) })
    .withMaxIterations(2)
    .build();
  try {
    const result = await agent.run("say ok", runWorkspace !== undefined ? { workspace: runWorkspace } : undefined);
    const started = (await loadTrace(result.metadata.tracePath!)).events.find((e) => e.kind === "run-started");
    const mechanisms =
      started?.kind === "run-started" ? (started.config as { mechanisms: Record<string, unknown> }).mechanisms : {};
    return { systemPrompts: captured.map((r) => r.systemPrompt ?? ""), mechanisms };
  } finally {
    await agent.dispose();
  }
}

/** The `Key: value` lines the renderer adds to the Environment block. */
const rendered = (dir: string): string =>
  Object.entries(renderWorkspaceContext(dir))
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");

describe(".withTools({ workspaceContext }) end to end", () => {
  test("on: the block reaches the system prompt; removing it gives the off prompt byte for byte", async () => {
    const dir = fixture(PROJECT);
    const off = await runArm(dir, undefined);
    const offFalse = await runArm(dir, false);
    const on = await runArm(dir, true);

    expect(on.systemPrompts.length).toBeGreaterThanOrEqual(1);
    const sp = on.systemPrompts[0]!;
    expect(sp).toContain(`Working directory: ${dir}`);
    expect(sp).toContain("- package.json scripts: test = bun test; build = tsc -p .");
    expect(sp).toContain("Run the tests with bun test.");
    // The block sits inside the Environment section, before the persona.
    expect(sp.indexOf(`Working directory: ${dir}`)).toBeGreaterThan(sp.indexOf("Environment:"));

    // Off (absent or false) carries no workspace facts at all.
    expect(off.systemPrompts.join("\n")).not.toContain("Working directory:");
    expect(JSON.stringify(offFalse.systemPrompts)).toBe(JSON.stringify(off.systemPrompts));
    // The only delta between on and off is the rendered block.
    expect(sp.replace(`\n${rendered(dir)}`, "")).toBe(off.systemPrompts[0]!);

    // run-started records presence only, never the contents.
    expect(on.mechanisms.workspaceContext).toBe(true);
    expect(off.mechanisms.workspaceContext).toBe(false);
    expect(JSON.stringify(on.mechanisms)).not.toContain("bun test");
  });

  test("a per-run workspace is the one described", async () => {
    const agentDir = fixture(PROJECT);
    const runDir = fixture({ "Makefile": "check:\n\techo ok\n" });
    const on = await runArm(agentDir, true, runDir);
    const sp = on.systemPrompts[0]!;
    expect(sp).toContain(`Working directory: ${runDir}`);
    expect(sp).toContain("- Makefile targets: check");
    expect(sp).not.toContain(agentDir);
  });

  test("toConfig round-trips the option", async () => {
    const dir = fixture({});
    const builder = ReactiveAgents.create().withProvider("test").withTools({ workspace: dir, workspaceContext: true });
    const config = builder.toConfig();
    expect(config.tools?.workspaceContext).toBe(true);
    expect((await ReactiveAgents.fromConfig(config)).toConfig().tools?.workspaceContext).toBe(true);
  });
});
