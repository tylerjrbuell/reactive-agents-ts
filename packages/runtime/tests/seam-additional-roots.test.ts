// Run: bun test packages/runtime/tests/seam-additional-roots.test.ts --timeout 20000
//
// `.withTools({ additionalRoots })`: directories besides the workspace that the
// file tools and `shell-execute` may use, each "read" (default) or "read-write".
// The policy lives in @reactive-agents/tools (skills/path-policy.ts); this pin
// covers the runtime plumbing: wither validation (builder/withers/additional-roots.ts),
// the agent-runtime layer (builder/build/build-effect.ts), the run-slot binding
// (engine/start-run.ts), the AgentConfig round-trip (toConfig, fromConfig,
// config source, Agent Spec) and the run-started record
// (engine/execute-run-config.ts, `builder.tools.additionalRoots`).
//
// RED-ON-CUT (verified by temporary mutation):
// - drop the `additionalRootsSlot` binding in `startRun`: the builder,
//   fromConfig, shell and trace cells fail (reads under the extra root are refused,
//   the record is absent).
// - drop the `additionalRoots` line in `to-config.ts`, or the `additionalRoots`
//   key in `config-calls.ts` (fromConfig): the two round-trip cells fail.
import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Effect, Either, Schema } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import {
  AgentConfigSchema,
  ReactiveAgents,
  ToolsOptionError,
  agentConfigFromAgentSpec,
  agentConfigToAgentSpec,
  agentConfigToBuilder,
  agentConfigToSource,
  type ReactiveAgentBuilder,
} from "../src/index.js";
import { resolveAdditionalRoots } from "../src/builder/withers/additional-roots.js";

const dirs: string[] = [];
const mkDir = (tag: string): string => {
  const d = mkdtempSync(join(tmpdir(), `ra-roots-${tag}-`));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type ToolDone = { readonly toolName: string; readonly success: boolean; readonly result?: unknown; readonly error?: unknown };
type Root = { readonly path: string; readonly access?: "read" | "read-write" };

/** A builder whose one model turn calls `tool` with `args`, then answers. */
const scripted = (
  tool: string,
  args: Record<string, unknown>,
  workspace: string,
  additionalRoots?: ReadonlyArray<Root>,
): ReactiveAgentBuilder =>
  ReactiveAgents.create()
    .withName("roots-agent")
    .withProvider("test")
    .withModel("test")
    .withTestScenario([
      { match: "GO", text: "Working.", toolCall: { name: tool, args } },
      { text: "FINAL ANSWER: done." },
    ] as never)
    .withTools({
      builtins: ["file-read", "file-write"],
      ...(tool === "shell-execute" ? { terminal: true } : {}),
      adaptive: false,
      workspace,
      ...(additionalRoots !== undefined ? { additionalRoots } : {}),
    })
    .withMaxIterations(4);

/** Build, run once, and collect the scripted tool's completions and the AgentStarted config. */
const runOnce = async (builder: ReactiveAgentBuilder, tool: string) => {
  const agent = await builder.build();
  const done: ToolDone[] = [];
  let startedConfig: unknown;
  await agent.subscribe((e: AgentEvent) => {
    if (e._tag === "ToolCallCompleted" && e.toolName === tool) done.push(e);
    if (e._tag === "AgentStarted") startedConfig = e.config;
  });
  try {
    // A refused write can fail the run; only the tool outcome matters here.
    await agent.run("GO: use the tool.").catch(() => undefined);
  } finally {
    await agent.dispose();
  }
  expect(done.length).toBeGreaterThan(0);
  return { done, text: JSON.stringify(done.map((d) => d.result ?? d.error)), startedConfig };
};

describe("resolveAdditionalRoots: validation and normalization", () => {
  it("defaults access to read, resolves absolute, expands ~ and de-duplicates", () => {
    const ws = mkDir("norm");
    const out = resolveAdditionalRoots([{ path: ws }, { path: "~/docs", access: "read-write" }, { path: ws, access: "read-write" }]);
    expect(Either.isRight(out)).toBe(true);
    if (Either.isRight(out)) {
      expect(out.right).toEqual([
        { path: ws, access: "read" },
        { path: join(process.env.HOME || homedir(), "docs"), access: "read-write" },
      ]);
    }
  });

  it.each([
    ["not an array", { path: "/x" }, "must be an array"],
    ["empty path", [{ path: "  " }], "non-empty string path"],
    ["bad access", [{ path: "/x", access: "write" }], 'use "read" or "read-write"'],
    ["~user path", [{ path: "~bob/x" }], "only '~' and '~/dir' expand"],
  ])("%s is a ToolsOptionError that says what is allowed", (_label, raw, why) => {
    const out = resolveAdditionalRoots(raw);
    expect(Either.isLeft(out)).toBe(true);
    if (Either.isLeft(out)) {
      expect(out.left).toBeInstanceOf(ToolsOptionError);
      expect(out.left.option).toBe("additionalRoots");
      expect(out.left.message).toContain(why);
      expect(out.left.message).toContain('access?: "read" or "read-write"');
    }
  });

  it("withTools throws the typed error before any state changes", () => {
    expect(() =>
      ReactiveAgents.create().withTools({ additionalRoots: [{ path: "/x", access: "all" as never }] }),
    ).toThrow(ToolsOptionError);
  });
});

describe(".withTools({ additionalRoots }) reaches the tools path policy", () => {
  it("a read under a read-only extra root succeeds; without the option it is refused", async () => {
    const ws = mkDir("ws");
    const extra = mkDir("extra");
    const file = join(extra, "notes.txt");
    writeFileSync(file, "EXTRA-ROOT-CONTENT-7f3a");

    const granted = await runOnce(scripted("file-read", { path: file }, ws, [{ path: extra }]), "file-read");
    expect(granted.done.some((d) => d.success)).toBe(true);
    expect(granted.text).toContain("EXTRA-ROOT-CONTENT-7f3a");

    const control = await runOnce(scripted("file-read", { path: file }, ws), "file-read");
    expect(control.done.every((d) => !d.success)).toBe(true);
    expect(control.text).not.toContain("EXTRA-ROOT-CONTENT-7f3a");
  }, 30000);

  it("a write under a read-only root fails with the allowed-roots message; read-write allows it", async () => {
    const ws = mkDir("ws-w");
    const extra = mkDir("extra-w");
    const target = join(extra, `out-${randomUUID()}.txt`);

    const ro = await runOnce(
      scripted("file-write", { path: target, content: "x" }, ws, [{ path: extra, access: "read" }]),
      "file-write",
    );
    expect(existsSync(target)).toBe(false);
    expect(ro.done.every((d) => !d.success)).toBe(true);
    expect(ro.text).toContain("read-only root");
    expect(ro.text).toContain(`Writable roots: ${ws}`);
    expect(ro.text).toContain("allowed directory (read-only or read-write) in your workspace settings or tool configuration");
    expect(ro.text).not.toContain(".withTools({ additionalRoots");

    await runOnce(scripted("file-write", { path: target, content: "x" }, ws, [{ path: extra, access: "read-write" }]), "file-write");
    expect(existsSync(target)).toBe(true);
  }, 30000);

  it("shell-execute may read a file under the extra root", async () => {
    const ws = mkDir("ws-sh");
    const extra = mkDir("extra-sh");
    const file = join(extra, "data.txt");
    writeFileSync(file, "SHELL-SAW-ROOT-2b9e");
    const granted = await runOnce(scripted("shell-execute", { command: `cat ${file}` }, ws, [{ path: extra }]), "shell-execute");
    expect(granted.text).toContain("SHELL-SAW-ROOT-2b9e");
    const control = await runOnce(scripted("shell-execute", { command: `cat ${file}` }, ws), "shell-execute");
    expect(control.text).not.toContain("SHELL-SAW-ROOT-2b9e");
  }, 30000);

  it("the run-started config records the resolved roots", async () => {
    const ws = mkDir("ws-t");
    const extra = mkDir("extra-t");
    writeFileSync(join(extra, "a.txt"), "a");
    const { startedConfig } = await runOnce(
      scripted("file-read", { path: join(extra, "a.txt") }, ws, [{ path: extra, access: "read-write" }]),
      "file-read",
    );
    const tools = (startedConfig as { builder: { tools?: { additionalRoots?: unknown } } }).builder.tools;
    expect(tools?.additionalRoots).toEqual([{ path: extra, access: "read-write" }]);

    const none = await runOnce(scripted("file-read", { path: "a.txt" }, ws), "file-read");
    const noneTools = (none.startedConfig as { builder: { tools?: Record<string, unknown> } }).builder.tools;
    expect(noneTools?.["additionalRoots"]).toBeUndefined();
  }, 30000);
});

describe("additionalRoots round-trips through AgentConfig", () => {
  it("toConfig records absolute roots; fromConfig(toConfig) enforces the same policy", async () => {
    const ws = mkDir("ws-rt");
    const extra = mkDir("extra-rt");
    const file = join(extra, "rt.txt");
    writeFileSync(file, "ROUND-TRIP-ROOT-5c1d");
    const target = join(extra, `rt-${randomUUID()}.txt`);

    const config = scripted("file-read", { path: file }, ws, [{ path: extra }]).toConfig();
    expect(config.tools?.additionalRoots).toEqual([{ path: extra, access: "read" }]);

    // Read under the read-only root, through the rebuilt builder.
    const rebuilt = (await agentConfigToBuilder(config))
      .withTestScenario([
        { match: "GO", text: "Working.", toolCall: { name: "file-read", args: { path: file } } },
        { text: "FINAL ANSWER: done." },
      ] as never);
    const read = await runOnce(rebuilt, "file-read");
    expect(read.text).toContain("ROUND-TRIP-ROOT-5c1d");

    // Write under the same read-only root, through the rebuilt builder: refused.
    const rebuiltW = (await agentConfigToBuilder(config))
      .withTestScenario([
        { match: "GO", text: "Working.", toolCall: { name: "file-write", args: { path: target, content: "x" } } },
        { text: "FINAL ANSWER: done." },
      ] as never);
    const write = await runOnce(rebuiltW, "file-write");
    expect(existsSync(target)).toBe(false);
    expect(write.text).toContain("read-only root");
  }, 30000);

  it("config source and Agent Spec carry the roots; the schema refuses a bad access", async () => {
    const ws = mkDir("ws-src");
    const extra = mkDir("extra-src");
    const config = scripted("file-read", { path: "x" }, ws, [{ path: extra, access: "read-write" }]).toConfig();

    const source = agentConfigToSource(config);
    expect(source).toContain("additionalRoots");
    expect(source).toContain(JSON.stringify(extra));
    expect(source).toContain('"read-write"');

    const imported = await Effect.runPromise(agentConfigFromAgentSpec(agentConfigToAgentSpec(config)));
    expect(imported.config.tools?.additionalRoots).toEqual([{ path: extra, access: "read-write" }]);

    const decode = Schema.decodeUnknownEither(AgentConfigSchema);
    expect(Either.isLeft(decode({ ...config, tools: { additionalRoots: [{ path: extra, access: "write" }] } }))).toBe(true);
    expect(Either.isLeft(decode({ ...config, tools: { additionalRoots: [{ path: "" }] } }))).toBe(true);
  });
});
