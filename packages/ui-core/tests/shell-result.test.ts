import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clipToolResultText, finishTurnTrace, foldTurnTrace, initialTurnTrace, parseShellResultText, type ShellResultParts } from "../src/index.js";

interface ShellResultCase {
  readonly name: string;
  readonly text: string;
  readonly parsed: ShellResultParts;
}

// The contract with core's `renderShellResult`: core tests the renderer against the same file.
const FIXTURE = join(import.meta.dir, "../../core/tests/fixtures/shell-result-cases.json");
const { cases } = JSON.parse(readFileSync(FIXTURE, "utf8")) as { readonly cases: readonly ShellResultCase[] };

describe("parseShellResultText against core's shell-result-cases.json", () => {
  test("the fixture has cases", () => {
    expect(cases.length).toBeGreaterThan(0);
  });
  for (const c of cases) {
    test(c.name, () => {
      expect(parseShellResultText(c.text)).toEqual(c.parsed);
    });
  }
});

describe("clipToolResultText", () => {
  const failed = (stdout: string, stderr: string): string => `${stdout}\n\n[stderr]\n${stderr}\n\n[note]\nTimed out.\n\n[exit code 2]`;

  test("a result within the cap, and any other tool's result, are cut as before", () => {
    expect(clipToolResultText("shell-execute", "short", 10)).toBe("short");
    expect(clipToolResultText("file-read", failed("x".repeat(500), "boom"), 200)).toBe("x".repeat(200));
    expect(clipToolResultText("shell-execute", "x".repeat(500), 200)).toBe("x".repeat(200));
  });

  test("a long stdout is cut inside stdout: stderr, note and exit code stay", () => {
    const clipped = clipToolResultText("shell-execute", failed("x".repeat(5_000), "boom"), 1_000);
    expect(clipped.length).toBeLessThanOrEqual(1_000);
    const parts = parseShellResultText(clipped);
    expect(parts).toMatchObject({ exitCode: 2, stderr: "boom", note: "Timed out." });
    expect(parts.stdout).toMatch(/^x+\n… \(\d+ characters cut\)$/);
  });

  test("a long stderr is cut inside stderr and leaves stdout its half", () => {
    const clipped = clipToolResultText("srv/shell-execute", failed("o".repeat(300), "e".repeat(5_000)), 1_000);
    expect(clipped.length).toBeLessThanOrEqual(1_000);
    const parts = parseShellResultText(clipped);
    expect(parts).toMatchObject({ exitCode: 2, stdout: "o".repeat(300), note: "Timed out." });
    expect(parts.stderr).toMatch(/^e+\n… \(\d+ characters cut\)$/);
  });

  test("both long, stderr only, and stdout only with a non-zero exit", () => {
    const both = clipToolResultText("shell-execute", failed("o".repeat(5_000), "e".repeat(5_000)), 1_000);
    expect(both.length).toBeLessThanOrEqual(1_000);
    expect(parseShellResultText(both).stdout.length).toBeGreaterThan(300);
    expect(parseShellResultText(both).stderr?.length).toBeGreaterThan(300);

    const errOnly = parseShellResultText(clipToolResultText("shell-execute", `[stderr]\n${"e".repeat(5_000)}\n\n[exit code 1]`, 1_000));
    expect(errOnly).toMatchObject({ exitCode: 1, stdout: "" });
    expect(errOnly.stderr).toStartWith("eee");

    const outOnly = parseShellResultText(clipToolResultText("shell-execute", `${"o".repeat(5_000)}\n\n[exit code 1]`, 1_000));
    expect(outOnly).toMatchObject({ exitCode: 1, stderr: null });
  });

  test("a cap too small for the markers cuts at the end", () => {
    expect(clipToolResultText("shell-execute", failed("x".repeat(500), "boom"), 20)).toBe("x".repeat(20));
  });

  test("finishTurnTrace keeps the exit code and stderr of a long shell result", () => {
    const s = foldTurnTrace(initialTurnTrace(), {
      _tag: "ToolCallCompleted",
      toolName: "shell-execute",
      callId: "c1",
      durationMs: 1,
      success: true,
      result: failed("x".repeat(5_000), "boom"),
    });
    const call = finishTurnTrace(s, { resultCap: 1_000 })?.toolCalls[0];
    expect(call?.resultTruncated).toBe(true);
    expect(parseShellResultText(call?.result ?? "")).toMatchObject({ exitCode: 2, stderr: "boom" });
  });

  test("finishTurnTrace keeps the exit code and stderr of a long failed shell call on error", () => {
    const s = foldTurnTrace(initialTurnTrace(), {
      _tag: "ToolCallCompleted",
      toolName: "shell-execute",
      callId: "c1",
      durationMs: 1,
      success: false,
      error: failed("x".repeat(5_000), "boom"),
    });
    const call = finishTurnTrace(s, { resultCap: 1_000 })?.toolCalls[0];
    expect(call?.status).toBe("failed");
    expect(call?.resultTruncated).toBe(true);
    expect(parseShellResultText(call?.error ?? "")).toMatchObject({ exitCode: 2, stderr: "boom" });
  });
});
