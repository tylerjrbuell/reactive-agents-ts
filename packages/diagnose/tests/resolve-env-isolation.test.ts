// Issue #614: env-isolation regression tests for trace directory resolution.
// Proves REACTIVE_AGENTS_HOME redirects candidateTraceDirs() and resolveTracePath()
// away from the real ~/.reactive-agents/traces dynamically at call time, while
// preserving REACTIVE_AGENTS_TRACE_DIR override precedence.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { candidateTraceDirs, resolveTracePath } from "../src/index.js";

describe("trace resolution env isolation (#614)", () => {
  let priorTraceDir: string | undefined;
  let priorHome: string | undefined;
  const tmpDirs: string[] = [];

  beforeEach(() => {
    priorTraceDir = process.env.REACTIVE_AGENTS_TRACE_DIR;
    priorHome = process.env.REACTIVE_AGENTS_HOME;
    delete process.env.REACTIVE_AGENTS_TRACE_DIR;
  });

  afterEach(() => {
    if (priorTraceDir === undefined) delete process.env.REACTIVE_AGENTS_TRACE_DIR;
    else process.env.REACTIVE_AGENTS_TRACE_DIR = priorTraceDir;
    if (priorHome === undefined) delete process.env.REACTIVE_AGENTS_HOME;
    else process.env.REACTIVE_AGENTS_HOME = priorHome;
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redirects candidateTraceDirs() away from real ~/.reactive-agents when REACTIVE_AGENTS_HOME is set", () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "ra-home-iso-"));
    tmpDirs.push(isolatedHome);
    process.env.REACTIVE_AGENTS_HOME = isolatedHome;

    const dirs = candidateTraceDirs("/some/project/cwd");
    const realHomeTraces = join(homedir(), ".reactive-agents", "traces");

    expect(dirs[0]).toBe(join(isolatedHome, "traces"));
    expect(dirs).toEqual([
      join(isolatedHome, "traces"),
      join("/some/project/cwd", ".reactive-agents", "traces"),
    ]);
    expect(dirs).not.toContain(realHomeTraces);
  });

  it("reads REACTIVE_AGENTS_HOME dynamically on every call (not cached at module load)", () => {
    const homeA = mkdtempSync(join(tmpdir(), "ra-home-a-"));
    const homeB = mkdtempSync(join(tmpdir(), "ra-home-b-"));
    tmpDirs.push(homeA, homeB);

    process.env.REACTIVE_AGENTS_HOME = homeA;
    expect(candidateTraceDirs("/cwd")[0]).toBe(join(homeA, "traces"));

    process.env.REACTIVE_AGENTS_HOME = homeB;
    expect(candidateTraceDirs("/cwd")[0]).toBe(join(homeB, "traces"));
  });

  it("preserves REACTIVE_AGENTS_TRACE_DIR precedence over REACTIVE_AGENTS_HOME", () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "ra-home-prec-"));
    const explicitTraceDir = mkdtempSync(join(tmpdir(), "ra-trace-dir-"));
    tmpDirs.push(isolatedHome, explicitTraceDir);

    process.env.REACTIVE_AGENTS_HOME = isolatedHome;
    process.env.REACTIVE_AGENTS_TRACE_DIR = explicitTraceDir;

    expect(candidateTraceDirs("/cwd")).toEqual([explicitTraceDir]);
  });

  it("resolveTracePath locates a bare runId inside REACTIVE_AGENTS_HOME/traces", async () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "ra-home-resolve-"));
    tmpDirs.push(isolatedHome);
    const tracesDir = join(isolatedHome, "traces");
    mkdirSync(tracesDir, { recursive: true });
    const traceFile = join(tracesDir, "iso-run-614.jsonl");
    writeFileSync(
      traceFile,
      JSON.stringify({
        runId: "iso-run-614",
        timestamp: 1,
        iter: -1,
        seq: 0,
        kind: "run-started",
        task: "iso",
        model: "m",
        provider: "p",
        config: {},
      }) + "\n",
    );

    process.env.REACTIVE_AGENTS_HOME = isolatedHome;
    const resolved = await resolveTracePath("iso-run-614");
    expect(resolved).toBe(traceFile);
  });
});
