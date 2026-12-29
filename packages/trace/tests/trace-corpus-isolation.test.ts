// Run: bun test packages/trace/tests/trace-corpus-isolation.test.ts
// Pins: tests never write to the real ~/.reactive-agents/traces corpus.
import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { TraceRecorderService, TraceRecorderServiceLive } from "../src/recorder.js";
import { defaultTraceDir, effectiveTraceDir, resolveTraceDir, testTraceDir } from "../src/paths.js";
import type { TraceEvent } from "../src/events.js";

describe("trace corpus isolation", () => {
  it("under a test runner the canonical resolver away from the real dir", () => {
    expect(resolveTraceDir()).not.toBe(defaultTraceDir());
  });

  it("a recorder built with the hard-coded default dir writes to the override, not the real corpus", async () => {
    const runId = `01TESTISO${Date.now().toString(36).toUpperCase()}${process.pid}`;
    // boundary: minimal run-started fixture (empty config)
    const ev = { kind: "run-started", runId, rootRunId: runId, depth: 0, timestamp: 1, iter: -1, seq: 1, task: "t", model: "test-model", provider: "test", config: {} } as unknown as TraceEvent;
    await Effect.runPromise(
      Effect.gen(function* () {
        const r = yield* TraceRecorderService;
        yield* r.emit(ev);
        yield* r.flush(runId);
      }).pipe(Effect.provide(TraceRecorderServiceLive({ dir: defaultTraceDir() }))),
    );
    expect(readdirSync(resolveTraceDir())).toContain(`${runId}.jsonl`);
    expect(existsSync(`${defaultTraceDir()}/${runId}.jsonl`)).toBe(false);
  });
});

describe("trace path resolution precedence", () => {
  it("REACTIVE_AGENTS_TRACE_DIR takes precedence over REACTIVE_AGENTS_HOME, NODE_ENV=test, and HOME", () => {
    const env: NodeJS.ProcessEnv = {
      REACTIVE_AGENTS_TRACE_DIR: "/explicit/traces",
      REACTIVE_AGENTS_HOME: "/isolated/home",
      NODE_ENV: "test",
      HOME: "/users/alice",
    };
    expect(resolveTraceDir(env)).toBe("/explicit/traces");
  });

  it("REACTIVE_AGENTS_HOME isolates traces even under NODE_ENV=test and overrides HOME", () => {
    const env: NodeJS.ProcessEnv = {
      REACTIVE_AGENTS_HOME: "/isolated/home",
      NODE_ENV: "test",
      HOME: "/users/alice",
    };
    expect(resolveTraceDir(env)).toBe(join("/isolated/home", "traces"));
    expect(defaultTraceDir(env)).toBe(join("/isolated/home", "traces"));
  });

  it("NODE_ENV=test routes to testTraceDir() when no explicit trace or home override is set", () => {
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      HOME: "/users/alice",
    };
    expect(resolveTraceDir(env)).toBe(testTraceDir());
    expect(defaultTraceDir(env)).toBe(join("/users/alice", ".reactive-agents", "traces"));
  });

  it("HOME fallback resolves dynamically without hitting os.homedir()", () => {
    const env: NodeJS.ProcessEnv = {
      HOME: "/users/alice",
    };
    expect(resolveTraceDir(env)).toBe(join("/users/alice", ".reactive-agents", "traces"));
    expect(defaultTraceDir(env)).toBe(join("/users/alice", ".reactive-agents", "traces"));
  });

  it("falls back to os.homedir() via resolveReactiveAgentsHome when env is empty", () => {
    const expected = join(homedir(), ".reactive-agents", "traces");
    expect(resolveTraceDir({})).toBe(expected);
    expect(defaultTraceDir({})).toBe(expected);
  });

  it("ignores empty or whitespace-only env values and trims valid overrides", () => {
    expect(
      resolveTraceDir({
        REACTIVE_AGENTS_TRACE_DIR: "   ",
        REACTIVE_AGENTS_HOME: "  /trimmed/home  ",
        NODE_ENV: "test",
      }),
    ).toBe(join("/trimmed/home", "traces"));

    expect(
      resolveTraceDir({
        REACTIVE_AGENTS_TRACE_DIR: "",
        REACTIVE_AGENTS_HOME: "   ",
        NODE_ENV: "test",
        HOME: "/users/alice",
      }),
    ).toBe(testTraceDir());

    expect(
      resolveTraceDir({
        REACTIVE_AGENTS_TRACE_DIR: "  /trimmed/traces  ",
      }),
    ).toBe("/trimmed/traces");

    expect(
      resolveTraceDir({
        REACTIVE_AGENTS_TRACE_DIR: "",
        REACTIVE_AGENTS_HOME: "",
        HOME: "   ",
        USERPROFILE: "/users/win-alice",
      }),
    ).toBe(join("/users/win-alice", ".reactive-agents", "traces"));
  });

  it("effectiveTraceDir redirects both defaultTraceDir(env) and un-overridden home defaults, but preserves explicit dirs", () => {
    const envWithHomeOverride: NodeJS.ProcessEnv = {
      REACTIVE_AGENTS_HOME: "/isolated/home",
      HOME: "/users/alice",
    };
    const envWithTraceOverride: NodeJS.ProcessEnv = {
      REACTIVE_AGENTS_TRACE_DIR: "/explicit/traces",
      REACTIVE_AGENTS_HOME: "/isolated/home",
      HOME: "/users/alice",
    };
    const envWithTestRunner: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      HOME: "/users/alice",
    };

    const aliceHomeDefault = join("/users/alice", ".reactive-agents", "traces");
    const hostHomeDefault = join(homedir(), ".reactive-agents", "traces");

    // Redirects un-overridden HOME default and host default when REACTIVE_AGENTS_HOME is active
    expect(effectiveTraceDir(aliceHomeDefault, envWithHomeOverride)).toBe(join("/isolated/home", "traces"));
    expect(effectiveTraceDir(hostHomeDefault, envWithHomeOverride)).toBe(join("/isolated/home", "traces"));
    expect(effectiveTraceDir(defaultTraceDir(envWithHomeOverride), envWithHomeOverride)).toBe(
      join("/isolated/home", "traces"),
    );

    // Redirects defaultTraceDir(env), un-overridden HOME default, and host default when REACTIVE_AGENTS_TRACE_DIR is active
    expect(effectiveTraceDir(defaultTraceDir(envWithTraceOverride), envWithTraceOverride)).toBe("/explicit/traces");
    expect(effectiveTraceDir(aliceHomeDefault, envWithTraceOverride)).toBe("/explicit/traces");
    expect(effectiveTraceDir(hostHomeDefault, envWithTraceOverride)).toBe("/explicit/traces");

    // Redirects defaultTraceDir(env) and host default under NODE_ENV=test
    expect(effectiveTraceDir(defaultTraceDir(envWithTestRunner), envWithTestRunner)).toBe(testTraceDir());
    expect(effectiveTraceDir(hostHomeDefault, envWithTestRunner)).toBe(testTraceDir());

    // Never redirects explicit non-default directories
    expect(effectiveTraceDir("/custom/explicit/dir", envWithHomeOverride)).toBe("/custom/explicit/dir");
    expect(effectiveTraceDir("/custom/explicit/dir", envWithTraceOverride)).toBe("/custom/explicit/dir");
    expect(effectiveTraceDir("/custom/explicit/dir", envWithTestRunner)).toBe("/custom/explicit/dir");
  });
});
