import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  DEFAULT_MAX_ITERATIONS,
  maxIterationsOf,
} from "../../src/kernel/state/max-iterations.js";

const SRC = join(import.meta.dir, "../../src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}

/** Sites that read `meta.maxIterations ??` with a deliberately different default. */
const ALLOWED: ReadonlyArray<{ file: string; fragment: string }> = [
  { file: "kernel/capabilities/decide/arbitrator.ts", fragment: "maxIterations ?? 0" },
  { file: "kernel/capabilities/reason/evaluate-think-termination.ts", fragment: "maxIterations ?? 0" },
  { file: "kernel/loop/iterate-early-stop-seam.ts", fragment: "maxIterations ?? state.iteration" },
  { file: "kernel/loop/runner-helpers/pace-terminal.ts", fragment: "maxIterations ?? null" },
  { file: "kernel/capabilities/act/guard.ts", fragment: "runMaxIterations ?? state.meta?.maxIterations ?? input.maxIterations" },
];

describe("maxIterationsOf", () => {
  it("defaults to 10", () => {
    expect(DEFAULT_MAX_ITERATIONS).toBe(10);
    expect(maxIterationsOf({})).toBe(10);
    expect(maxIterationsOf(undefined)).toBe(10);
  });
  it("returns the configured value, including 0", () => {
    expect(maxIterationsOf({ maxIterations: 4 })).toBe(4);
    expect(maxIterationsOf({ maxIterations: 0 })).toBe(0);
  });
  it("honours an explicit fallback", () => {
    expect(maxIterationsOf({}, 0)).toBe(0);
    expect(maxIterationsOf({ maxIterations: 7 }, 0)).toBe(7);
  });
});

describe("no raw meta.maxIterations default outside the accessor", () => {
  it("every `meta.maxIterations ??` read is the helper or an allowlisted site", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const rel = relative(SRC, file);
      if (rel === "kernel/state/max-iterations.ts") continue;
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (!/meta\??\.maxIterations\s*\?\?/.test(line)) return;
          if (ALLOWED.some((a) => a.file === rel && line.includes(a.fragment))) return;
          offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(offenders).toEqual([]);
  });
});
