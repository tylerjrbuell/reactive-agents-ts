import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { readRunTraceFile, readRunTreeTraces, traceDirs } from "../services/run-trace-file.js";

describe("readRunTraceFile", () => {
  test("returns the tracer JSONL verbatim; rejects traversal and unknown ids", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-trace-"));
    try {
      writeFileSync(join(dir, "RUN1.jsonl"), '{"kind":"run-started"}\n');
      writeFileSync(join(dir, "secret.jsonl"), "x");
      expect(readRunTraceFile("RUN1", [dir])).toBe('{"kind":"run-started"}\n');
      expect(readRunTraceFile("missing", [dir])).toBeUndefined();
      expect(readRunTraceFile("../secret", [join(dir, "sub")])).toBeUndefined();
      expect(readRunTraceFile("a/b", [dir])).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readRunTreeTraces", () => {
  const withDir = (fn: (dir: string) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-tree-"));
    try {
      fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("unparseable root first line is no-trace, not a throw", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "root1.jsonl"), "not json\n{}\n");
      expect(readRunTreeTraces("root1", [dir])).toEqual([]);
    });
  });

  test("child whose first line exceeds 8 KiB is still attributed to its root", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "root2.jsonl"), `${JSON.stringify({ timestamp: 1, rootRunId: "root2" })}\n`);
      const big = JSON.stringify({ timestamp: 2, rootRunId: "root2", pad: "x".repeat(20_000) });
      writeFileSync(join(dir, "child2.jsonl"), `${big}\n{"a":1}\n`);
      expect(readRunTreeTraces("root2", [dir]).map((t) => t.runId)).toEqual(["root2", "child2"]);
    });
  });
});

describe("traceDirs", () => {
  const withCleanEnv = (fn: () => void): void => {
    const prevCortex = process.env.CORTEX_TRACE_DIR;
    const prevRaTrace = process.env.REACTIVE_AGENTS_TRACE_DIR;
    const prevRaHome = process.env.REACTIVE_AGENTS_HOME;
    delete process.env.CORTEX_TRACE_DIR;
    delete process.env.REACTIVE_AGENTS_TRACE_DIR;
    delete process.env.REACTIVE_AGENTS_HOME;
    try {
      fn();
    } finally {
      if (prevCortex === undefined) delete process.env.CORTEX_TRACE_DIR;
      else process.env.CORTEX_TRACE_DIR = prevCortex;
      if (prevRaTrace === undefined) delete process.env.REACTIVE_AGENTS_TRACE_DIR;
      else process.env.REACTIVE_AGENTS_TRACE_DIR = prevRaTrace;
      if (prevRaHome === undefined) delete process.env.REACTIVE_AGENTS_HOME;
      else process.env.REACTIVE_AGENTS_HOME = prevRaHome;
    }
  };

  test("scopes strictly to <dataDir>/traces when an explicit dataDir is passed", () => {
    withCleanEnv(() => {
      const customDir = mkdtempSync(join(tmpdir(), "cortex-data-"));
      try {
        const scoped = traceDirs(customDir);
        expect(scoped).toEqual([join(resolve(customDir), "traces")]);
        expect(scoped).not.toContain(join(homedir(), ".reactive-agents", "traces"));
        expect(scoped).not.toContain(resolve(".reactive-agents", "traces"));

        const hostDefault = traceDirs();
        expect(hostDefault).toContain(join(homedir(), ".reactive-agents", "traces"));
        expect(hostDefault).toContain(resolve(".reactive-agents", "traces"));
      } finally {
        rmSync(customDir, { recursive: true, force: true });
      }
    });
  });

  test("honours CORTEX_TRACE_DIR before <dataDir>/traces when both are set", () => {
    withCleanEnv(() => {
      const overrideDir = mkdtempSync(join(tmpdir(), "cortex-trace-env-"));
      const customDir = mkdtempSync(join(tmpdir(), "cortex-data-"));
      process.env.CORTEX_TRACE_DIR = overrideDir;
      try {
        expect(traceDirs(customDir)).toEqual([resolve(overrideDir), join(resolve(customDir), "traces")]);
      } finally {
        rmSync(overrideDir, { recursive: true, force: true });
        rmSync(customDir, { recursive: true, force: true });
      }
    });
  });

  test("honours REACTIVE_AGENTS_TRACE_DIR and REACTIVE_AGENTS_HOME/traces in priority order, deduplicates, and keeps explicit dataDir isolated", () => {
    withCleanEnv(() => {
      const cortexDir = mkdtempSync(join(tmpdir(), "cortex-trace-c-"));
      const raTraceDir = mkdtempSync(join(tmpdir(), "cortex-trace-ra-"));
      const raHomeDir = mkdtempSync(join(tmpdir(), "cortex-home-ra-"));
      const customDir = mkdtempSync(join(tmpdir(), "cortex-data-"));
      try {
        process.env.REACTIVE_AGENTS_TRACE_DIR = raTraceDir;
        process.env.REACTIVE_AGENTS_HOME = raHomeDir;
        const defaultDirs = traceDirs();
        expect(defaultDirs.slice(0, 2)).toEqual([
          resolve(raTraceDir),
          join(resolve(raHomeDir), "traces"),
        ]);

        // Explicit dataDir stays isolated from REACTIVE_AGENTS_HOME and REACTIVE_AGENTS_TRACE_DIR
        expect(traceDirs(customDir)).toEqual([join(resolve(customDir), "traces")]);

        process.env.CORTEX_TRACE_DIR = cortexDir;
        expect(traceDirs().slice(0, 3)).toEqual([
          resolve(cortexDir),
          resolve(raTraceDir),
          join(resolve(raHomeDir), "traces"),
        ]);

        // Deduplicates when CORTEX_TRACE_DIR === REACTIVE_AGENTS_TRACE_DIR === <raHome>/traces
        process.env.CORTEX_TRACE_DIR = join(raHomeDir, "traces");
        process.env.REACTIVE_AGENTS_TRACE_DIR = join(raHomeDir, "traces");
        const deduped = traceDirs();
        expect(deduped.filter((d) => d === join(resolve(raHomeDir), "traces"))).toHaveLength(1);
        expect(deduped[0]).toBe(join(resolve(raHomeDir), "traces"));
      } finally {
        rmSync(cortexDir, { recursive: true, force: true });
        rmSync(raTraceDir, { recursive: true, force: true });
        rmSync(raHomeDir, { recursive: true, force: true });
        rmSync(customDir, { recursive: true, force: true });
      }
    });
  });
});
