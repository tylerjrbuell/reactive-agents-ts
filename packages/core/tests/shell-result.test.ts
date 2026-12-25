// Run: bun test packages/core/tests/shell-result.test.ts --timeout 15000
//
// The fixture is the contract between the renderer (core) and the parser of
// its text (ui-core), which do not import each other. This file pins the
// renderer half and checks that the parsed half is consistent with it.
import { describe, expect, it } from "bun:test";
import { renderShellResult, type ShellResult } from "../src/index.js";
import fixture from "./fixtures/shell-result-cases.json";

interface ParsedShellText {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string | null;
  readonly note: string | null;
}

interface ShellResultCase {
  readonly name: string;
  readonly result: ShellResult;
  readonly text: string;
  readonly parsed: ParsedShellText;
  readonly ambiguous?: boolean;
}

const cases: readonly ShellResultCase[] = fixture.cases;

/** The result a parsed view describes. */
const resultOf = (parsed: ParsedShellText): ShellResult => ({
  output: parsed.stdout,
  stderr: parsed.stderr ?? "",
  exitCode: parsed.exitCode ?? 0,
  truncated: false,
  ...(parsed.note !== null ? { note: parsed.note } : {}),
});

/** What a reader of the result itself, not its text, would show. */
const viewOf = (result: ShellResult): Omit<ParsedShellText, "exitCode"> => ({
  stdout: result.fullOutput ?? result.output,
  stderr: (result.fullStderr ?? result.stderr) || null,
  note: result.note ?? null,
});

describe("renderShellResult", () => {
  for (const c of cases) {
    it(`renders: ${c.name}`, () => {
      expect(renderShellResult(c.result)).toBe(c.text);
    });
  }

  it("treats whitespace-only stdout and stderr as no output", () => {
    expect(renderShellResult({ output: "\n", stderr: " \n", exitCode: 0, truncated: false })).toBe(
      "(no output)\n\n[exit code 0]",
    );
  });
});

describe("shell-result fixture: the parsed views", () => {
  for (const c of cases) {
    it(`parsed view renders back to the text: ${c.name}`, () => {
      expect(renderShellResult(resultOf(c.parsed))).toBe(c.text);
    });

    it(`parsed view ${c.ambiguous ? "differs from" : "matches"} the result: ${c.name}`, () => {
      const { exitCode, ...sections } = c.parsed;
      const same = Bun.deepEquals(sections, viewOf(c.result)) && (exitCode ?? 0) === c.result.exitCode;
      expect(same).toBe(c.ambiguous !== true);
    });
  }
});
